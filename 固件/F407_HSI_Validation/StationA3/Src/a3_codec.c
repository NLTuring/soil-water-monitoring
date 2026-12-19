/* Authenticated A3 frames. This extension does not alter the S1/G2 contracts. */
#include "a3_codec.h"
#include "a2_air.h"
#include "monocypher.h"
#include <string.h>
#ifdef A3_FIXTURE
static const uint8_t a3_key[32]={0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,
  16,17,18,19,20,21,22,23,24,25,26,27,28,29,30,31};
#else
#include "station_key.h"
#endif
static const char digits[]="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
void A3_Put16(uint8_t *b,uint16_t x) { b[0]=(uint8_t)x; b[1]=(uint8_t)(x>>8); }
void A3_Put32(uint8_t *b,uint32_t x) { A3_Put16(b,(uint16_t)x); A3_Put16(b+2,(uint16_t)(x>>16)); }
static uint16_t get16(const uint8_t *b) { return (uint16_t)(b[0]+256U*b[1]); }
uint32_t A3_Get32(const uint8_t *b) {return get16(b)|((uint32_t)get16(b+2)<<16);}
void A3_Pack(uint8_t b[20],const A3Config *c)
{
    unsigned i;
    A3_Put32(b,c->version); A3_Put16(b+4,c->sample_s); A3_Put16(b+6,c->upload_min);
    A3_Put16(b+8,c->dark_s); b[10]=c->brightness; b[11]=c->count;
    for(i=0;i<4;i++) A3_Put16(b+12+2*i,i<c->count ? c->minute[i] : 0);
}
void A3_Unpack(A3Config *c,const uint8_t b[20])
{
    unsigned i;
    c->version=A3_Get32(b); c->sample_s=get16(b+4); c->upload_min=get16(b+6);
    c->dark_s=get16(b+8); c->brightness=b[10]; c->count=b[11];
    for(i=0;i<4;i++) c->minute[i]=get16(b+12+2*i);
}
int A3_Encode(const uint8_t salt[16],uint32_t seq,const uint8_t *plain,unsigned len,char out[321])
{
    uint8_t nonce[24],raw[236];
    unsigned bits=0,i,pos=3;
    uint32_t val=0;
    const char *id=A2Air_Device();
    if(!seq || len>200 || !len) return 0;
    memcpy(raw,salt,16); A3_Put32(raw+16,seq);
    memcpy(nonce,salt,16); memcpy(nonce+16,"UP03",4); A3_Put32(nonce+20,seq);
    crypto_aead_lock(raw+20,raw+20+len,a3_key,nonce,(const uint8_t*)id,strlen(id),plain,len);
    memcpy(out,"A3.",3);
    for(i=0;i<len+36U;i++){
        val=(val<<8)|raw[i]; bits+=8;
        while(bits>=6) { bits-=6; out[pos++]=digits[(val>>bits)&63]; }
    }
    if(bits) out[pos++]=digits[(val<<(6-bits))&63];
    out[pos]=0;
    return 1;
}
int A3_Decode(const uint8_t salt[16],const char *text,uint32_t *seq,uint8_t out[25])
{
    uint8_t raw[45], nonce[24];
    unsigned bits=0,n=0;
    uint32_t val=0;
    const char *p,*id=A2Air_Device();
    if(strncmp(text,"A3.",3) || strlen(text)>63) return 0;
    text+=3;
    while(*text){
        p=strchr(digits,*text++);
        if(!p) return 0;
        val=(val<<6)|(unsigned)(p-digits); bits+=6;
        if(bits>=8){ bits-=8; raw[n++]=(uint8_t)(val>>bits); }
    }
    if(n<=20 || bits>=6 || (val&((1U<<bits)-1)) || !A3_Get32(raw)) return 0;
    memcpy(nonce,salt,16); memcpy(nonce+16,"DN03",4); memcpy(nonce+20,raw,4);
    if(crypto_aead_unlock(out,raw+n-16,a3_key,nonce,(const uint8_t*)id,strlen(id),raw+4,n-20)) return 0;
    *seq=A3_Get32(raw);
    return (int)n-20;
}

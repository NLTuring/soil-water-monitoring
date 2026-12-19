#include "c3_image.h"
#include <string.h>
static void le32(uint8_t *p,uint32_t v) { p[0]=(uint8_t)v; p[1]=(uint8_t)(v>>8); p[2]=(uint8_t)(v>>16); p[3]=(uint8_t)(v>>24); }
void bmp_header(uint8_t *p) {
    memset(p,0,BMP_HEAD); p[0]='B'; p[1]='M'; le32(p+2,BMP_BYTES); le32(p+10,BMP_HEAD);
    le32(p+14,40); le32(p+18,CAM_W); le32(p+22,CAM_H); p[26]=1; p[28]=24; le32(p+34,BMP_ROW*CAM_H);
}
/* ST STM32469I_EVAL snapshot example consumes the 0x4300=0x6F buffer as native
 * little-endian RGB565. This is a starting interpretation, not optical proof. */
void bmp_row(uint8_t *dst,const uint8_t *raw,unsigned file_row) {
    unsigned x; const uint8_t *p=raw+(CAM_H-1U-file_row)*CAM_W*2U;
    for(x=0;x<CAM_W;x++,p+=2) {
        unsigned v=p[0]|(p[1]<<8), b=v&31U, g=(v>>5)&63U, r=(v>>11)&31U;
        *dst++=(uint8_t)((b<<3)|(b>>2)); *dst++=(uint8_t)((g<<2)|(g>>4)); *dst++=(uint8_t)((r<<3)|(r>>2));
    }
}
void frame_stats(const uint8_t *raw, FrameStats *s) {
    uint32_t sum[4]={0,0,0,0}; unsigned i,c,n=CAM_W*CAM_H;
    for(c=0;c<4;c++) { s->min[c]=255U; s->max[c]=0U; }
    for(i=0;i<n;i++,raw+=2) {
        unsigned v=raw[0]|(raw[1]<<8), b=v&31U, g=(v>>5)&63U, r=(v>>11)&31U, ch[4];
        ch[0]=(r<<3)|(r>>2); ch[1]=(g<<2)|(g>>4); ch[2]=(b<<3)|(b>>2);
        ch[3]=(77U*ch[0]+150U*ch[1]+29U*ch[2]+128U)>>8;
        for(c=0;c<4;c++) {
            sum[c]+=ch[c];
            if(ch[c]<s->min[c]) s->min[c]=(uint8_t)ch[c];
            if(ch[c]>s->max[c]) s->max[c]=(uint8_t)ch[c];
        }
    }
    for(c=0;c<4;c++) s->mean[c]=(uint8_t)((sum[c]+n/2U)/n);
}

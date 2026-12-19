#ifndef A3_CODEC_H
#define A3_CODEC_H
#include "a3_app.h"
void A3_Put32(uint8_t *b,uint32_t x);
void A3_Put16(uint8_t *b,uint16_t x);
uint32_t A3_Get32(const uint8_t *b);
void A3_Pack(uint8_t b[20],const A3Config *c);
void A3_Unpack(A3Config *c,const uint8_t b[20]);
int A3_Encode(const uint8_t salt[16],uint32_t seq,const uint8_t *plain,unsigned len,char out[321]);
int A3_Decode(const uint8_t salt[16],const char *text,uint32_t *seq,uint8_t out[25]);
#endif

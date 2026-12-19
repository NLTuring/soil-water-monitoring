#ifndef R2_HISTORY7_H
#define R2_HISTORY7_H
#include <stdint.h>
#define H7_SITE 16U
#define H7_EPOCH 16U
#define H7_DIGEST 32U
typedef struct {
 uint8_t site[H7_SITE],epoch[H7_EPOCH],volume[H7_EPOCH];
 uint32_t command_high,permit_high,authority_page,generation;
 uint8_t predecessor[H7_DIGEST],digest[H7_DIGEST];
} H7Context;
typedef struct { H7Context context; uint32_t slot,seal; } H7Page;
typedef int (*H7ReadRecord)(uint32_t generation,const H7Context *expected,uint8_t digest[H7_DIGEST],void *ctx);
typedef int (*H7Yield)(uint32_t completed,uint32_t budget,void *ctx);
/* One bounded slice; returns 1 complete, 0 yield, negative stop/reject. */
int H7_VerifySlice(H7Context *cursor,const H7Context *trusted,uint32_t target,uint32_t budget,
                   H7ReadRecord read_record,H7Yield yield,void *ctx);
/* Synthetic page seal only. It is NOT SHA-256 or an A3S3 production checksum. */
uint32_t H7_ModelSeal(const H7Page *page);
#endif

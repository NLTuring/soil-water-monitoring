#ifndef R2_STORE_H
#define R2_STORE_H
#include "control_v1.h"

/* Single main-loop writer, one synthetic station only. These callbacks
 * represent an independent trusted store outside the RAM FAT image.
 * read must return exactly 1 and all fields, or 0 on any uncertainty.
 * A provisioned all-zero anchor means explicit fresh enrollment only.
 * cas returns 1 ONLY after a durable full-value conditional replacement.
 * No default trust, callbacks may not re-enter the state owner. */
typedef struct {
    uint32_t generation, high, highest_n;
    uint8_t epoch[16], digest[32];
} R2Anchor;
void R2_SetAnchor(int (*read)(R2Anchor *out),
                  int (*cas)(const R2Anchor *old,const R2Anchor *next));
int R2_Create(const A3State *state,const V1Journal *journal);
int R2_Check(void);
void R2_Sha256(const void *data,unsigned bytes,uint8_t out[32]);

#endif

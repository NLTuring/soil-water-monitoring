#ifndef A3_FLASH_ANCHOR_H
#define A3_FLASH_ANCHOR_H
#include "store.h"

#define R2_FLASH_ANCHOR_WORDS 17U

/* Single writer. A fully erased slot is all ones. No erase or automatic
 * provisioning. program() must return 1 after the word is durable. */
typedef struct {
    const volatile uint32_t *words;
    unsigned slots;
    int (*program)(void *ctx,unsigned offset,uint32_t value);
    void *ctx;
} R2FlashAnchor;

int R2Flash_Read(const R2FlashAnchor *media,R2Anchor *out);
int R2Flash_Cas(const R2FlashAnchor *media,const R2Anchor *old,const R2Anchor *next);
#if defined(A3_FLASH_BOARD) && A3_FLASH_BOARD == 1
#if defined(A3_BKP_BOARD) || defined(LAB) || (defined(A3_FIXTURE) && !defined(R2_FLASH_HOST_TEST))
#error Conflicting anchor or LAB build
#endif
int R2Flash_Attach(void);
#endif
#endif

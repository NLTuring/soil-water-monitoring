#include "flash_anchor.h"
#if defined(A3_FLASH_BOARD) && A3_FLASH_BOARD == 1
#include <stddef.h>

#define SECTOR7 0x08060000U
#define SECTOR_WORDS (0x20000U/4U)
#define SLOTS (SECTOR_WORDS/R2_FLASH_ANCHOR_WORDS)
#define LIMIT_WORDS (SLOTS*R2_FLASH_ANCHOR_WORDS)

#ifndef R2_FLASH_HOST_TEST
#if !defined(STM32F407xx) || !defined(USE_HAL_DRIVER)
#error Requires STM32F407VE HAL
#endif
#include "stm32f4xx_hal.h"
extern unsigned char Load$$LR$$LR_APP$$Limit[];
#define APP_END ((uintptr_t)Load$$LR$$LR_APP$$Limit)
#define SIZE_KB (*(volatile const uint16_t *)FLASHSIZE_BASE)
#define DATA7 ((volatile const uint32_t *)SECTOR7)
#elif !defined(_MSC_VER) || defined(__arm__)
#error Host simulation only
#endif

static int failed;

/* Main loop only, exclusive Flash owner, VDD >= 2.7 V for x32. */
static int ready(void)
{
    return !failed && SIZE_KB==512U && APP_END<=SECTOR7 &&
        (FLASH->CR & FLASH_CR_LOCK) && !(FLASH->SR & FLASH_SR_BSY);
}

static int program(void *ctx,unsigned offset,uint32_t value)
{
    uint32_t cache;
    int ok;
    (void)ctx;
    if (!ready() || offset>=LIMIT_WORDS ||
        DATA7[offset]!=UINT32_MAX || value==UINT32_MAX) return 0;
    ok=HAL_FLASH_Unlock()==HAL_OK &&
        HAL_FLASH_Program(FLASH_TYPEPROGRAM_WORD,SECTOR7+offset*4U,value)==HAL_OK;
    if (HAL_FLASH_Lock()!=HAL_OK) ok=0;
    /* The preceding erased-word scan can leave stale ART data lines. */
    cache=FLASH->ACR & FLASH_ACR_DCEN;
    __DSB();
    __HAL_FLASH_DATA_CACHE_DISABLE();
    __HAL_FLASH_DATA_CACHE_RESET();
    if (cache) __HAL_FLASH_DATA_CACHE_ENABLE();
    __DSB();
    return ok && ready() && DATA7[offset]==value;
}

static const R2FlashAnchor board={DATA7,SLOTS,program,NULL};

static int read_board(R2Anchor *out)
{
    unsigned i;
    /* A completely erased sector is the only acceptable initial state. It
     * enables the separately gated first-use bootstrap, never a repair path. */
    if (!ready()) return 0;
    for (i=0;i<SECTOR_WORDS;++i) if (DATA7[i]!=UINT32_MAX) break;
    if (i==SECTOR_WORDS) { *out=(R2Anchor){0}; return 1; }
    if (!R2Flash_Read(&board,out)) return 0;
    for (i=LIMIT_WORDS;i<SECTOR_WORDS;++i) if (DATA7[i]!=UINT32_MAX) return 0;
    /* Refuse control before the FAT owner starts another transaction. */
    return DATA7[LIMIT_WORDS-1U]==UINT32_MAX && out->generation!=UINT32_MAX;
}

static int cas_board(const R2Anchor *old,const R2Anchor *next)
{
    R2Anchor tip;
    if (read_board(&tip) && R2Flash_Cas(&board,old,next)) return 1;
    failed=1;
    return 0;
}

int R2Flash_Attach(void)
{
    R2Anchor tip;
    R2_SetAnchor(NULL,NULL);
    if (!read_board(&tip)) return 0;
    R2_SetAnchor(read_board,cas_board);
    return 1;
}
#endif

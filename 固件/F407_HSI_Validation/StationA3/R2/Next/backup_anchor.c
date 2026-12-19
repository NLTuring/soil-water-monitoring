#include "backup_anchor.h"
#include <string.h>
#ifdef A3_BKP_BOARD
#include "stm32f4xx_hal.h"
#endif

#define ANCHOR_MAGIC 0x31424B41U
#define WORDS 15U

typedef char AnchorSize[sizeof(R2Anchor)==WORDS*sizeof(uint32_t) ? 1 : -1];

static uint32_t checksum(const uint32_t body[WORDS])
{
    uint32_t crc=0xffffffffU;
    unsigned i,b;
    for (i=0;i<WORDS;++i) {
        crc^=body[i];
        for (b=0;b<32U;++b) crc=(crc>>1)^((crc&1U)?0xedb88320U:0U);
    }
    return ~crc;
}

int R2Backup_Read(const volatile uint32_t *media,R2Anchor *out)
{
    uint32_t body[WORDS], crc;
    unsigned i;
    if (!media || !out || media[0]!=ANCHOR_MAGIC) return 0;
    for (i=0;i<WORDS;++i) body[i]=media[i+1U];
    crc=media[WORDS+1U];
    if (!body[0] || crc!=checksum(body) || media[0]!=ANCHOR_MAGIC) return 0;
    memcpy(out,body,sizeof(body));
    return 1;
}

static void barrier(void)
{
#ifdef A3_BKP_BOARD
    __DSB();
#endif
}

int R2Backup_Cas(volatile uint32_t *media,const R2Anchor *old,const R2Anchor *next)
{
    R2Anchor actual;
    uint32_t body[WORDS];
    unsigned i;
    if (!old || !next || !R2Backup_Read(media,&actual) || memcmp(&actual,old,sizeof actual) ||
        old->generation==UINT32_MAX || next->generation!=old->generation+1U ||
        next->high<old->high || next->highest_n<old->highest_n ||
        memcmp(old->epoch,next->epoch,sizeof actual.epoch)) return 0;
    memcpy(body,next,sizeof body);
    /* Do not keep an older valid slot that recovery could accept after a torn write. */
    media[0]=0;
    barrier();
    if (media[0]) return 0;
    for (i=0;i<WORDS;++i) media[i+1U]=body[i];
    media[WORDS+1U]=checksum(body);
    barrier();
    for (i=0;i<WORDS;++i) if (media[i+1U]!=body[i]) return 0;
    if (media[WORDS+1U]!=checksum(body)) return 0;
    media[0]=ANCHOR_MAGIC;
    barrier();
    return R2Backup_Read(media,&actual) && !memcmp(&actual,next,sizeof actual);
}

#ifdef A3_BKP_BOARD
#define MEDIA ((volatile uint32_t *)BKPSRAM_BASE)

static int ready(void)
{
    return (PWR->CSR & (PWR_CSR_BRE|PWR_CSR_BRR))==(PWR_CSR_BRE|PWR_CSR_BRR);
}

static int read_board(R2Anchor *out)
{
    return ready() && R2Backup_Read(MEDIA,out);
}

static int cas_board(const R2Anchor *old,const R2Anchor *next)
{
    uint32_t saved=PWR->CR & PWR_CR_DBP;
    int ok;
    PWR->CR |= PWR_CR_DBP;
    barrier();
    ok=(PWR->CR & PWR_CR_DBP) && ready() && R2Backup_Cas(MEDIA,old,next) && ready();
    if (!saved) PWR->CR &= ~PWR_CR_DBP;
    return ok;
}

int R2Backup_Attach(void)
{
    uint32_t saved;
    unsigned i;
    R2Anchor a;
    R2_SetAnchor(NULL,NULL);
    __HAL_RCC_PWR_CLK_ENABLE();
    saved=PWR->CR & PWR_CR_DBP;
    PWR->CR |= PWR_CR_DBP;
    barrier();
    if (!(PWR->CR & PWR_CR_DBP)) return 0;
    __HAL_RCC_BKPSRAM_CLK_ENABLE();
    PWR->CSR |= PWR_CSR_BRE;
    for (i=0;i<100000U && !ready();++i) {}
    if (!saved) PWR->CR &= ~PWR_CR_DBP;
    if (!read_board(&a)) return 0;
    R2_SetAnchor(read_board,cas_board);
    return 1;
}
#endif

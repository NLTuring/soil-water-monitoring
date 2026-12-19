#include "flash_anchor.h"
#include <limits.h>
#include <string.h>

#define BODY_WORDS 15U
#define SEAL_WORD 15U
#define COMMIT_WORD 16U
#define COMMIT 0x31414c46U

typedef char FlashAnchorSize[sizeof(R2Anchor)==BODY_WORDS*sizeof(uint32_t) ? 1 : -1];

static uint32_t seal(const uint32_t *body)
{
    uint32_t crc=0xffffffffU;
    unsigned i,b;
    for (i=0;i<BODY_WORDS;++i) {
        crc^=body[i];
        for (b=0;b<32U;++b) crc=(crc>>1)^((crc&1U)?0xedb88320U:0U);
    }
    return ~crc;
}

static int advances(const R2Anchor *old,const R2Anchor *next)
{
    return old->generation!=UINT32_MAX && next->generation==old->generation+1U &&
        next->high>=old->high && next->highest_n>=old->highest_n &&
        !memcmp(old->epoch,next->epoch,sizeof old->epoch);
}

static int scan(const R2FlashAnchor *media,R2Anchor *out,unsigned *used)
{
    unsigned s,i,count=0;
    R2Anchor prev={0},next;
    if (!media || !media->words || !out || !used || !media->slots ||
        media->slots>UINT_MAX/R2_FLASH_ANCHOR_WORDS) return 0;
    for (s=0;s<media->slots;++s) {
        const volatile uint32_t *record=media->words+s*R2_FLASH_ANCHOR_WORDS;
        uint32_t body[BODY_WORDS];
        if (record[COMMIT_WORD]==UINT32_MAX) {
            for (i=0;i<COMMIT_WORD;++i) if (record[i]!=UINT32_MAX) return 0;
            continue;
        }
        /* A gap or a torn record is not an invitation to roll back. */
        if (s!=count || record[COMMIT_WORD]!=COMMIT) return 0;
        for (i=0;i<BODY_WORDS;++i) body[i]=record[i];
        if (record[SEAL_WORD]!=seal(body)) return 0;
        memcpy(&next,body,sizeof next);
        if (!next.generation || (count && !advances(&prev,&next))) return 0;
        prev=next;
        ++count;
    }
    if (!count) {
#if !defined(A3_R2_ENROLLMENT) || A3_R2_ENROLLMENT != 1
        return 0;
#else
        *out=(R2Anchor){0};
        *used=0;
        return 1; /* only a completely erased append log maps to fresh */
#endif
    }
    *out=prev;
    *used=count;
    return 1;
}

int R2Flash_Read(const R2FlashAnchor *media,R2Anchor *out)
{
    unsigned used;
    return scan(media,out,&used);
}

int R2Flash_Cas(const R2FlashAnchor *media,const R2Anchor *old,const R2Anchor *next)
{
    R2Anchor current;
    uint32_t body[BODY_WORDS],crc;
    unsigned used,offset,i;
    int fresh;
    if (!media || !media->program || !old || !next || !scan(media,&current,&used) ||
        used==media->slots || memcmp(old,&current,sizeof current) ||
        old->generation==UINT32_MAX || next->generation!=old->generation+1U ||
        next->high<old->high || next->highest_n<old->highest_n) return 0;
    fresh=used==0U;
    if ((fresh && (old->generation || old->high || old->highest_n ||
                   next->generation!=1U || next->high || next->highest_n ||
                   !memcmp(next->epoch,(uint8_t[16]){0},16))) ||
        (!fresh && (!advances(old,next) || memcmp(old->epoch,next->epoch,16)))) return 0;
    offset=used*R2_FLASH_ANCHOR_WORDS;
    memcpy(body,next,sizeof body);
    crc=seal(body);
    for (i=0;i<BODY_WORDS;++i) {
        if ((body[i]!=UINT32_MAX && media->program(media->ctx,offset+i,body[i])!=1) ||
            media->words[offset+i]!=body[i]) return 0;
    }
    if ((crc!=UINT32_MAX && media->program(media->ctx,offset+SEAL_WORD,crc)!=1) ||
        media->words[offset+SEAL_WORD]!=crc) return 0;
    if (media->program(media->ctx,offset+COMMIT_WORD,COMMIT)!=1) return 0;
    return scan(media,&current,&used) && !memcmp(next,&current,sizeof current);
}

/* MSVC host only. Compile this translation unit alone with the R2 includes. */
#include <assert.h>
#include <stdio.h>
#include <string.h>
#define A3_FLASH_BOARD 1
#define A3_R2_ENROLLMENT 1
#define R2_FLASH_HOST_TEST 1
#include "../flash_anchor.c"
static uint32_t data7[32768],size_kb=512,app_end=0x08060000U;
static struct { unsigned CR,SR,ACR; } regs={1,0,1};
#define DATA7 data7
#define APP_END app_end
#define SIZE_KB size_kb
#define FLASH (&regs)
#define FLASH_CR_LOCK 1U
#define FLASH_SR_BSY 1U
#define FLASH_ACR_DCEN 1U
#define HAL_OK 0
#define FLASH_TYPEPROGRAM_WORD 2U
#define __DSB() ((void)0)
#define __HAL_FLASH_DATA_CACHE_DISABLE() (regs.ACR=0)
#define __HAL_FLASH_DATA_CACHE_RESET() assert(!regs.ACR)
#define __HAL_FLASH_DATA_CACHE_ENABLE() (regs.ACR=1)
static unsigned writes,cut;
static int HAL_FLASH_Unlock(void) { regs.CR=0; return 0; }
static int HAL_FLASH_Lock(void) { regs.CR=1; return 0; }
static int HAL_FLASH_Program(unsigned type,uint32_t addr,uint32_t value)
{
    unsigned i=(addr-0x08060000U)/4U;
    assert(!regs.CR && type==2 && !(addr%4) && i<32768 && data7[i]==UINT32_MAX);
    if (++writes==cut) return 1;
    data7[i]=value;
    return 0;
}
static int (*rd)(R2Anchor *);
static int (*cas)(const R2Anchor *,const R2Anchor *);
void R2_SetAnchor(int (*r)(R2Anchor *),int (*w)(const R2Anchor *,const R2Anchor *))
{ rd=r; cas=w; }
#include "../flash_anchor_f407.c"
int main(void)
{
    R2Anchor a={0},b={0},got;
    unsigned i;
    memset(data7,255,sizeof data7);
    assert(R2Flash_Attach() && rd(&got) && !got.generation && !writes);
    memset(b.epoch,0x31,sizeof b.epoch); b.generation=1; b.digest[0]=0x5a;
    writes=0; assert(cas(&a,&b) && writes==17 && regs.CR && regs.ACR);
    assert(R2Flash_Attach() && rd(&got) && !memcmp(&got,&b,sizeof b));
    memset(data7,255,sizeof data7); failed=0; writes=0; cut=0;
    a.generation=1; b=a; b.generation=2; b.high=1; b.highest_n=1; b.digest[0]=0xa5;
    memcpy(data7,&a,sizeof a);
    data7[15]=seal(data7); data7[16]=COMMIT;
    app_end++; assert(!R2Flash_Attach()); app_end--;
    size_kb=1024; assert(!R2Flash_Attach()); size_kb=512;
    data7[32767]=0; assert(!R2Flash_Attach()); data7[32767]=UINT32_MAX;
    assert(!program(NULL,0,1) && !program(NULL,LIMIT_WORDS,1) && !writes);
    for (i=1;i<=18;++i) {
        memset(data7+17,255,sizeof data7-68);
        writes=failed=0; cut=i;
        assert(R2Flash_Attach() && rd(&got) && got.generation==1 && !writes);
        assert(cas(&a,&b)==(i==18) && regs.CR && regs.ACR);
        if (i<=17) assert(!rd(&got));
        failed=0;
        if (i>1 && i<=17) assert(!R2Flash_Attach() && !rd && !cas);
    }
    assert(R2Flash_Attach() && rd(&got) && got.generation==2);
    assert(!cas(&a,&b) && writes==17);
    puts("PASS F407 attach, bounds, 17 cuts, relock, restart, stale CAS");
    return 0;
}

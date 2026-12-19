/* Station A3. Board timing, SCCB and DMA polarity follow J2. Only the
 * main loop uses FatFs. No ISR, card remount, UART or SD DMA ownership. */
#include "a3_camera.h"
#include "ff.h"
#include "tf_logic.h"
#include "../../../F407_Camera_J2_Validation/Src/ov5640_profile.h"
#include "../../../F407_Camera_J2_Validation/Src/jpeg_find.h"
#include <string.h>
#include <stdio.h>

#define DIR_NAME "0:/W3PHOTO"
#define COUNT(a) (sizeof(a) / sizeof((a)[0]))
#define GUARDS 8U
#define MAGIC 0xC31DA5E7U
#define WORDS (108U * 256U - 2U * GUARDS)
#define FRAME_BYTES (WORDS * 4U)
#define CHUNK 1024U
#define U(v) ((unsigned long)(v))

typedef struct {
    volatile uint32_t pre[GUARDS];
    uint32_t words[WORDS];
    volatile uint32_t post[GUARDS];
} CaptureFrame;
#ifndef A3_CAM_HOST
#include "stm32f4xx.h"
static CaptureFrame frame __attribute__((section("CAM_DMA"),aligned(4),zero_init));
#else
static CaptureFrame frame;
#endif
#define RAW ((uint8_t *)frame.words)

static int due(uint32_t now, uint32_t end) { return now - end < 0x80000000U; }
#ifndef A3_CAM_HOST
/* APB1 = 36 MHz, XCLK = HSI/1. HAL tick advances during polling.
 * Keep the index-write STOP required by the board's OV5640. */
#define ADDR 0x78U
#define SCCB_ERR (I2C_SR1_AF | I2C_SR1_BERR | I2C_SR1_ARLO | I2C_SR1_OVR | I2C_SR1_TIMEOUT)
#define STRM DMA2_Stream1
#define DMA_ERR (DMA_LISR_TEIF1 | DMA_LISR_DMEIF1 | DMA_LISR_FEIF1)
#define DMA_FLAGS (DMA_ERR | DMA_LISR_HTIF1 | DMA_LISR_TCIF1)
#define DC_ERR (DCMI_RISR_ERR_RIS | DCMI_RISR_OVR_RIS)
#define SNAP (DCMI_CR_ENABLE | DCMI_CR_CM | DCMI_CR_JPEG | DCMI_CR_PCKPOL | DCMI_CR_VSPOL | DCMI_CR_HSPOL)

static void af(GPIO_TypeDef *g, unsigned p, unsigned fn)
{
    unsigned n = (p % 8U) * 4U;
    g->AFR[p / 8U] = (g->AFR[p / 8U] & ~(15UL << n)) | (fn << n);
    g->PUPDR &= ~(3UL << (p * 2U));
    g->OSPEEDR |= 3UL << (p * 2U);
    g->MODER = (g->MODER & ~(3UL << (2U*p))) | (2UL << (2U*p));
}

static void reset_pin(int release)
{
    GPIOE->BSRR = release ? 1UL << 7 : 1UL << 23;
}

static void sccb_reset(void)
{
    RCC->APB1RSTR |= RCC_APB1RSTR_I2C1RST;
    RCC->APB1RSTR &= ~RCC_APB1RSTR_I2C1RST;
    I2C1->CR2 = 36;
    I2C1->CCR = 180;
    I2C1->TRISE = 37;
    I2C1->OAR1 = 1U << 14;
    I2C1->CR1 = I2C_CR1_PE;
}

static void bus_init(void)
{
    static const uint8_t pe[] = {0,1,4,5,6};
    unsigned i;
    RCC->AHB1ENR |= RCC_AHB1ENR_GPIOAEN | RCC_AHB1ENR_GPIOBEN |
        RCC_AHB1ENR_GPIOCEN | RCC_AHB1ENR_GPIOEEN | RCC_AHB1ENR_DMA2EN;
    RCC->AHB2ENR |= RCC_AHB2ENR_DCMIEN;
    RCC->APB1ENR |= RCC_APB1ENR_I2C1EN;
    (void)RCC->APB1ENR;
    reset_pin(0);
    GPIOE->MODER = (GPIOE->MODER & ~(3UL << 14)) | (1UL << 14);
    GPIOB->OTYPER |= (1U << 8) | (1U << 9);
    af(GPIOB,8,4); af(GPIOB,9,4);
    RCC->CFGR &= ~(RCC_CFGR_MCO1 | RCC_CFGR_MCO1PRE);
    af(GPIOA,8,0);
    af(GPIOA,4,13); af(GPIOA,6,13); af(GPIOB,7,13);
    af(GPIOC,6,13); af(GPIOC,7,13); af(GPIOB,6,13);
    for (i=0; i<COUNT(pe); ++i) af(GPIOE,pe[i],13);
    sccb_reset();
}

static int until(uint32_t bit)
{
    uint32_t start = HAL_GetTick();
    for (;;) {
        uint32_t status = I2C1->SR1;
        if (status & SCCB_ERR) return 0;
        if (bit ? (status & bit) : !(I2C1->SR2 & I2C_SR2_BUSY)) return 1;
        if (HAL_GetTick() - start >= 5U) return 0;
    }
}

/* ACK=0 throughout. Wait for BTF before STOP on each write. */
static int sccb(uint16_t reg, uint8_t *v, int read)
{
    if (!until(0)) goto bad;
    I2C1->CR1 |= I2C_CR1_START;
    if (!until(I2C_SR1_SB)) goto bad;
    I2C1->DR = ADDR;
    if (!until(I2C_SR1_ADDR)) goto bad;
    (void)I2C1->SR2;
    I2C1->DR = reg >> 8;
    if (!until(I2C_SR1_TXE)) goto bad;
    I2C1->DR = reg & 255;
    if (!read) {
        if (!until(I2C_SR1_TXE)) goto bad;
        I2C1->DR = *v;
    }
    if (!until(I2C_SR1_BTF)) goto bad;
    I2C1->CR1 |= I2C_CR1_STOP;
    if (!until(0)) goto bad;
    if (!read) return 1;
    I2C1->CR1 |= I2C_CR1_START;
    if (!until(I2C_SR1_SB)) goto bad;
    I2C1->DR = ADDR | 1U;
    if (!until(I2C_SR1_ADDR)) goto bad;
    (void)I2C1->SR2;
    I2C1->CR1 |= I2C_CR1_STOP;
    if (!until(I2C_SR1_RXNE)) goto bad;
    *v = (uint8_t)I2C1->DR;
    if (until(0)) return 1;
bad:
    if (I2C1->SR2 & I2C_SR2_MSL) I2C1->CR1 |= I2C_CR1_STOP;
    sccb_reset();
    return 0;
}

static int dma_start(void)
{
    unsigned i;
    if ((uint32_t)&frame < 0x20000000U || (uint32_t)(&frame+1) > 0x20020000U ||
        ((uint32_t)RAW & 3U) || (STRM->CR & DMA_SxCR_EN)) return 0;
    for (i=0;i<GUARDS;++i) {
        frame.pre[i] = MAGIC ^ i;
        frame.post[i] = ~(MAGIC ^ i);
    }
    memset(RAW,0,FRAME_BYTES);
    RCC->AHB2RSTR |= RCC_AHB2RSTR_DCMIRST;
    RCC->AHB2RSTR &= ~RCC_AHB2RSTR_DCMIRST;
    DCMI->IER = 0;
    DCMI->ICR = 31;
    DCMI->CR = SNAP;
    DMA2->LIFCR = DMA_FLAGS;
    STRM->FCR = 0;
    STRM->PAR = (uint32_t)&DCMI->DR;
    STRM->M0AR = (uint32_t)RAW;
    STRM->NDTR = WORDS;
    STRM->CR = DMA_SxCR_CHSEL_0 | DMA_SxCR_PL | DMA_SxCR_MSIZE_1 | DMA_SxCR_PSIZE_1 | DMA_SxCR_MINC;
    __DMB();
    STRM->CR |= DMA_SxCR_EN;
    DCMI->CR |= DCMI_CR_CAPTURE;
    return 1;
}

static int dma_stop(void)
{
    uint32_t t;
    DCMI->CR = 0;
    STRM->CR &= ~DMA_SxCR_EN;
    t = HAL_GetTick();
    while (STRM->CR & DMA_SxCR_EN) if (HAL_GetTick()-t>=10U) return 0;
    __DSB();
    return 1;
}

static int dma_idle(void) { return !(STRM->CR & DMA_SxCR_EN); }

/* Zero = pending, 1 = captured, -2 = overflow, -1 = hardware failure.
 * As in J2, test TCIF before stopping. Clearing EN can itself set TCIF. */
static int dma_poll(int timeout, uint32_t *bytes)
{
    uint32_t dc = DCMI->RISR, dm = DMA2->LISR & DMA_FLAGS;
    uint32_t done = (dc & DCMI_RISR_FRAME_RIS) && !(DCMI->CR & DCMI_CR_CAPTURE);
    uint32_t i, left;
    if (!done && !timeout && !(dc & DC_ERR) && !(dm & (DMA_ERR | DMA_LISR_TCIF1))) return 0;
    if (done) {
        uint32_t t=HAL_GetTick();
        while ((DCMI->SR & DCMI_SR_FNE) && HAL_GetTick()-t < 5U) {}
    }
    dc |= DCMI->RISR;
    dm |= DMA2->LISR & DMA_FLAGS;
    if (!dma_stop()) return -1;
    left = STRM->NDTR;
    for (i=0;i<GUARDS;i++)
        if (frame.pre[i] != (MAGIC ^ i) || frame.post[i] != ~(MAGIC ^ i)) return -1;
    if (left > WORDS || ((dm | DMA2->LISR) & DMA_ERR)) return -1;
    if (!left || (dm & DMA_LISR_TCIF1)) return -2;
    if (!done || (dc & DC_ERR)) return -1;
    *bytes = (WORDS-left)*4U;
    return 1;
}
#else
/* Hardware boundary only. The host tests run the same scheduler, SCCB
 * programming sequence, JPEG parser, CRC, FatFs and card recovery code. */
#include "camera_hw.h"
#endif

static int wr(uint16_t reg, uint8_t value) { return sccb(reg,&value,0); }
static int check_reg(uint16_t reg, uint8_t value)
{
    uint8_t v;
    return sccb(reg,&v,1) && v == value;
}
static int change_bits(uint16_t reg, uint8_t clear, uint8_t set)
{
    uint8_t v;
    return sccb(reg,&v,1) && wr(reg,(uint8_t)((v & ~clear) | set));
}

static const RegVal clocks[] = {
    {0x3036,0x40},{0x3037,0x12},{0x3035,0x81},{0x3034,0x18},{0x3108,0x01},{0x3103,0x03}
};
static const uint8_t quality[] = {0x06,0x08,0x0c,0x10,0x18};
static const RegVal checks[] = {
    {0x3008,0x02},{0x3821,0x20},{0x3820,0x06},{0x3808,5},{0x3809,0},
    {0x380a,3},{0x380b,0xc0},{0x4713,3},{0x4740,0x22},{0x503d,0}
};

/* jpeg_locate checks marker lengths, entropy stuffing and EOI.
 * Also require one 8-bit baseline frame with the expected dimensions. */
static int baseline(const uint8_t *p, uint32_t n)
{
    uint32_t i=2;
    while (i+4U <= n && p[i]==255U) {
        uint32_t len;
        if (p[i+1]==255U) { ++i; continue; }
        len = ((uint32_t)p[i+2]<<8) | p[i+3];
        if (len < 2U || len > n - i - 2U) return 0;
        if (p[i+1]==0xc0) return len==17 && p[i+4]==8 && p[i+5]==3 && p[i+6]==0xc0 &&
            p[i+7]==5 && p[i+8]==0 && p[i+9]==3;
        if (p[i+1]==0xda) return 0;
        i+=len+2U;
    }
    return 0;
}

/* A new JPEG file reserves a chronological id. Its immutable capture intent
 * (group,slot,attempt) is synced and re-read BEFORE any image bytes. Only
 * after full JPEG readback do we publish the chronological .IDX. If power
 * fails between these steps, retry validates the original and finishes the
 * index instead of taking a second picture. Torn files are left untouched. */
enum Step { IDLE, FIND, WAKE, ID, SOFT_RESET, PROFILE, CONFIG, SETTLE, SNAPSHOT, STANDBY,
            HASH, RESERVE, WRITE, REOPEN, VERIFY, PUBLISH };
static struct {
    enum Step step;
    const char *status;
    int mounted, result, opened, reused, active;
    uint32_t delay, cursor, hash, start, newest;
    unsigned attempt, quality, profile;
    A3Photo shot;
    FIL file;
} cam;

static void name_for(char *path, uint32_t id, const char *ext)
{
    snprintf(path,32, DIR_NAME "/%08lX.%s",U(id),ext);
}

void A3Cam_Path(const A3Photo *p, char *path)
{
    name_for(path,p->id,"JPG");
}

static void intent_path(char *path)
{
    snprintf(path,32, DIR_NAME "/%08lX.%lu%02u",U(cam.shot.group),U(cam.shot.slot),cam.attempt);
}

static void put32(uint8_t *p, uint32_t v)
{
    p[0]=(uint8_t)v; p[1]=(uint8_t)(v>>8); p[2]=(uint8_t)(v>>16); p[3]=(uint8_t)(v>>24);
}
static uint32_t get32(const uint8_t *p)
{
    return p[0] | ((uint32_t)p[1]<<8) | ((uint32_t)p[2]<<16) | ((uint32_t)p[3]<<24);
}
static uint32_t crc(const uint8_t *p, unsigned n)
{
    return TF_Crc32Update(0xffffffffU,p,n) ^ 0xffffffffU;
}

static int same(const A3Photo *a, const A3Photo *b)
{
    return a->id==b->id && a->group==b->group && a->slot==b->slot &&
        a->utc==b->utc && a->bytes==b->bytes && a->crc==b->crc;
}

/* +1 metadata ok, 0 missing, -1 I/O, -2 present but incomplete. */
static int inspect(const char *name, A3Photo *p)
{
    FIL f;
    uint8_t b[32];
    UINT got;
    FRESULT fr = f_open(&f,name,FA_READ);
    int size_ok;
    if (fr==FR_NO_FILE) return 0;
    if (fr!=FR_OK) return -1;
    size_ok = f_size(&f)==sizeof(b);
    fr=f_read(&f,b,sizeof(b),&got);
    if (f_close(&f)!=FR_OK || fr!=FR_OK) return -1;
    if (!size_ok || got!=sizeof(b) || memcmp(b,"W3P1",4) || crc(b,28)!=get32(b+28)) return -2;
    p->group=get32(b+4); p->slot=get32(b+8); p->utc=get32(b+12);
    p->bytes=get32(b+16); p->crc=get32(b+20); p->id=get32(b+24);
    return p->group && p->slot<4U && p->bytes && p->bytes<=FRAME_BYTES && p->id ? 1 : -2;
}

static int create_meta(const char *name, const A3Photo *p)
{
    FIL f;
    A3Photo readback;
    uint8_t b[32];
    UINT written;
    int ok;
    memcpy(b,"W3P1",4);
    put32(b+4,p->group); put32(b+8,p->slot); put32(b+12,p->utc);
    put32(b+16,p->bytes); put32(b+20,p->crc); put32(b+24,p->id);
    put32(b+28,crc(b,28));
    if (f_open(&f,name,FA_WRITE|FA_CREATE_NEW)!=FR_OK) return 0;
    ok = f_write(&f,b,sizeof(b),&written)==FR_OK && written==sizeof(b) &&
        f_size(&f)==sizeof(b) && f_sync(&f)==FR_OK;
    return f_close(&f)==FR_OK && ok && inspect(name,&readback)==1 && same(p,&readback);
}

/* .I00 ... .I98 are reserved for repair after a torn .IDX. */
static int index_file(A3Photo *p, int publish)
{
    char path[32], ext[5];
    A3Photo prior;
    int state;
    unsigned i;
    for (i=0;i<100U;++i) {
        if (!i) memcpy(ext,"IDX",4);
        else snprintf(ext,sizeof(ext),"I%02u",i-1);
        name_for(path,p->id,ext);
        state=inspect(path,&prior);
        if (state==-2) continue;
        if (state<0) return -1;
        if (!state) return publish ? (create_meta(path,p) ? 1 : -1) : 0;
        if (prior.id != p->id || (publish && !same(p,&prior))) return -1;
        *p=prior;
        return 1;
    }
    return -1;
}

static uint32_t photo_id(const char *name)
{
    uint32_t n=0;
    unsigned i;
    if (strlen(name)!=12 || (strcmp(name+8,".JPG") && strcmp(name+8,".IDX"))) return 0;
    for (i=0;i<8;i++) {
        char c=name[i];
        if (c>='0' && c<='9') n=(n<<4)+(c-'0');
        else if (c>='A' && c<='F') n=(n<<4)+(c-'A'+10);
        else return 0;
    }
    return n;
}

/* The next free number need not be contiguous after a manual archive. */
static int newest_at_most(uint32_t limit, uint32_t *id)
{
    DIR dir;
    FILINFO fi;
    FRESULT fr;
    *id=0;
    fr=f_opendir(&dir,DIR_NAME);
    if (fr==FR_NO_PATH) return 1;
    if (fr!=FR_OK) return 0;
    for (;;) {
        uint32_t n;
        fr=f_readdir(&dir,&fi);
        if (fr!=FR_OK || !fi.fname[0]) break;
        if (fi.fattrib & AM_DIR) continue;
        n=photo_id(fi.fname);
        if (n<=limit && n>*id) *id=n;
    }
    return f_closedir(&dir)==FR_OK && fr==FR_OK;
}

int A3Cam_Next(uint32_t after, A3Photo *out)
{
    DIR dir;
    FILINFO fi;
    FRESULT fr;
    A3Photo p;
    char path[32];
    int state;
    if (!cam.mounted || !out) return 0;
    while (after<0xffffffffU) {
        p.id=0;
        if (f_opendir(&dir,DIR_NAME)!=FR_OK) return 0;
        for (;;) {
            uint32_t n;
            fr=f_readdir(&dir,&fi);
            if (fr!=FR_OK || !fi.fname[0]) break;
            if (fi.fattrib & AM_DIR) continue;
            n=photo_id(fi.fname);
            if (n>after && (!p.id || n<p.id)) p.id=n;
            if (p.id==after+1U) break;
        }
        if (f_closedir(&dir)!=FR_OK || fr!=FR_OK || !p.id) return 0;
        state=index_file(&p,0);
        if (state<0) return 0;
        if (state) {
            A3Cam_Path(&p,path);
            if (f_stat(path,&fi)==FR_OK && !(fi.fattrib & AM_DIR) && fi.fsize==p.bytes) {
                *out=p;
                return 1;
            }
        }
        after=p.id;
    }
    return 0;
}

int A3Cam_History(unsigned back, A3Photo *out)
{
    A3Photo p;
    FILINFO fi;
    char path[32];
    int state;
    if (!cam.mounted || !out || !newest_at_most(0xffffffffU,&p.id)) return 0;
    while (p.id) {
        state = index_file(&p,0);
        if (state<0) return 0;
        if (state) {
            A3Cam_Path(&p,path);
            if (f_stat(path,&fi)==FR_OK && !(fi.fattrib & AM_DIR) && fi.fsize==p.bytes) {
                if (!back) { *out=p; return 1; }
                --back;
            }
            --p.id;
        } else if (!newest_at_most(p.id-1,&p.id)) return 0;
    }
    return 0;
}

int A3Cam_Read(const A3Photo *p,uint32_t offset,void *buf,unsigned count)
{
    FIL f;
    UINT got;
    char path[32];
    int ok;
    if (!cam.mounted || !p || !buf || !p->id || !count || offset>p->bytes ||
        count>p->bytes-offset || p->bytes>FRAME_BYTES) return 0;
    A3Cam_Path(p,path);
    if (f_open(&f,path,FA_READ)!=FR_OK) return 0;
    ok=f_size(&f)==p->bytes && f_lseek(&f,offset)==FR_OK && f_tell(&f)==offset &&
        f_read(&f,buf,count,&got)==FR_OK && got==count;
    return f_close(&f)==FR_OK && ok;
}

static void finish(int result, const char *status)
{
    if (cam.opened) {
        if (cam.mounted) (void)f_close(&cam.file);
        cam.opened=0;
    }
    if (cam.active) {
        if (cam.step==SNAPSHOT) (void)dma_stop();
        reset_pin(0);
        cam.active=0;
    }
    cam.status=status;
    cam.step=IDLE;
    cam.result=result;
}

int A3Cam_Busy(void) { return cam.step!=IDLE; }
const char *A3Cam_State(void) { return cam.status ? cam.status : "OFF"; }
int A3Cam_Result(void)
{
    int result=cam.result;
    cam.result=0;
    return result;
}

void *A3Cam_Work(unsigned *bytes)
{
    int ok=!A3Cam_Busy() && dma_idle();
    if (bytes) *bytes=ok ? FRAME_BYTES : 0;
    return ok ? RAW : NULL;
}

void A3Cam_Init(void)
{
    memset(&cam,0,sizeof(cam));
    bus_init();
    cam.status="RESET";
}

int A3Cam_Start(uint32_t group, unsigned slot, uint32_t utc)
{
    if (!cam.mounted || cam.result || A3Cam_Busy() || !group || slot>3U) return 0;
    cam.shot.group=group;
    cam.shot.slot=slot;
    cam.shot.utc=utc;
    cam.attempt=0;
    cam.quality=0;
    cam.reused=0;
    cam.status="CHECK";
    cam.step=FIND;
    return 1;
}

static void next_attempt(void)
{
    if (++cam.attempt>=100U) { finish(-1,"MANY FAIL"); return; }
    cam.step=FIND;
}

static void verify_start(void)
{
    cam.step=VERIFY;
    cam.status="VERIFY";
    cam.cursor=0;
    cam.hash=0xffffffffU;
}

static void find_or_start(uint32_t now)
{
    char path[32];
    A3Photo prior;
    FRESULT fr;
    int state;
    if (!cam.attempt) {
        fr=f_mkdir(DIR_NAME);
        if (fr!=FR_OK && fr!=FR_EXIST) { finish(-1,"TF DIR"); return; }
    }
    intent_path(path);
    state=inspect(path,&prior);
    if (state==-1) { finish(-1,"TF CHECK"); return; }
    if (state==-2) { next_attempt(); return; }
    if (state) {
        if (prior.group!=cam.shot.group || prior.slot!=cam.shot.slot) { finish(-1,"KEY ERR"); return; }
        A3Cam_Path(&prior,path);
        fr=f_open(&cam.file,path,FA_READ);
        if (fr==FR_NO_FILE) { next_attempt(); return; }
        if (fr!=FR_OK) { finish(-1,"TF OPEN"); return; }
        if (f_size(&cam.file)!=prior.bytes) {
            if (f_close(&cam.file)!=FR_OK) { finish(-1,"TF CLOSE"); return; }
            next_attempt();
            return;
        }
        cam.opened=1;
        cam.reused=1;
        cam.shot=prior;
        verify_start();
        return;
    }
#ifdef A3_R2_SITE
    /* A reset after a durable shutter intent permits verification, not capture. */
    if (recover_only) { finish(-1,"INTERRUPTED"); return; }
#endif
    cam.reused=0;
    cam.active=1;
    reset_pin(0);
    sccb_reset();
    cam.delay=now+20U;
    cam.step=WAKE;
    cam.status="WAKE";
}

static int configure_step(void)
{
    unsigned i;
    for (i=0;i<6U;i++) {
        const RegVal *pair;
        if (cam.profile<COUNT(st_common)) pair=&st_common[cam.profile];
        else if (cam.profile<COUNT(st_common)+COUNT(st_sxga_jpeg))
            pair=&st_sxga_jpeg[cam.profile-COUNT(st_common)];
        else return 1;
        if (!wr(pair->reg,pair->value)) return -1;
        ++cam.profile;
    }
    return 0;
}

static int stream_on(void)
{
    return change_bits(0x3821,0,0x20) && change_bits(0x3002,0x1c,0) &&
        change_bits(0x3006,0,0x28) && change_bits(0x3820,0,0x06) &&
        change_bits(0x3821,0x06,0) && wr(0x4407,quality[cam.quality]) &&
        wr(0x503d,0) && wr(0x3008,2);
}

static void finish_frame(uint32_t now)
{
    uint32_t bytes=0;
    int result=dma_poll(due(now,cam.delay),&bytes);
    if (!result) return;
    if (result==-2) {
        if (++cam.quality>=COUNT(quality)) { finish(-1,"TOO LARGE"); return; }
        if (!wr(0x4407,quality[cam.quality])) { finish(-1,"QS ERR"); return; }
        cam.status="RETRY QS";
        cam.step=SETTLE;
        cam.delay=now+1000U;
        return;
    }
    if (result<0) { finish(-1,"DMA ERR"); return; }
    if (!wr(0x3008,0x42)) { finish(-1,"SLEEP ERR"); return; }
    cam.step=STANDBY;
    cam.delay=now+20;
    if (jpeg_locate(RAW,bytes,&cam.start,&cam.shot.bytes)!=JPEG_OK ||
        !baseline(RAW+cam.start,cam.shot.bytes)) finish(-1,"JPEG ERR");
}

static void reserve(void)
{
    char path[32];
    if (!cam.newest && !newest_at_most(0xffffffffU,&cam.newest)) { finish(-1,"TF LIST"); return; }
    if (cam.newest==0xffffffffU) { finish(-1,"ID FULL"); return; }
    cam.shot.id=++cam.newest;
    A3Cam_Path(&cam.shot,path);
    if (f_open(&cam.file,path,FA_WRITE|FA_CREATE_NEW)!=FR_OK) { finish(-1,"TF NEW"); return; }
    cam.opened=1;
    intent_path(path);
    if (!create_meta(path,&cam.shot)) { finish(-1,"TF META"); return; }
    cam.step=WRITE;
    cam.cursor=0;
    cam.status="SAVE";
}

static void write_step(unsigned n)
{
    UINT wrote;
    int ok;
    if (f_write(&cam.file,RAW+cam.start+cam.cursor,n,&wrote)!=FR_OK || wrote!=n) {
        finish(-1,"TF WRITE");
        return;
    }
    cam.cursor+=n;
    if (cam.cursor!=cam.shot.bytes) return;
    ok=f_size(&cam.file)==cam.shot.bytes && f_tell(&cam.file)==cam.shot.bytes && f_sync(&cam.file)==FR_OK;
    if (f_close(&cam.file)!=FR_OK) ok=0;
    cam.opened=0;
    if (!ok) { finish(-1,"TF SYNC"); return; }
    cam.step=REOPEN;
}

static void verify_step(unsigned n)
{
    uint8_t buf[CHUNK];
    UINT got;
    if (f_read(&cam.file,buf,n,&got)!=FR_OK || got!=n) { finish(-1,"TF READ"); return; }
    cam.hash=TF_Crc32Update(cam.hash,buf,n);
    cam.cursor+=n;
    if (cam.cursor!=cam.shot.bytes) return;
    cam.opened=0;
    if (f_close(&cam.file)!=FR_OK) { finish(-1,"TF CLOSE"); return; }
    if ((cam.hash ^ 0xffffffffU)!=cam.shot.crc) {
        if (cam.reused) next_attempt();
        else finish(-1,"CRC ERR");
        return;
    }
    cam.step=PUBLISH;
}

void A3Cam_Poll(uint32_t now,int mounted,int can_io)
{
    unsigned i;
    int rc;
    char path[32];
    uint32_t n;
    cam.mounted=mounted;
    if (!mounted) {
        cam.newest=0;
        if (A3Cam_Busy()) finish(-1,"NO TF");
        return;
    }
    if (cam.step==IDLE) return;
    if (cam.step==SNAPSHOT) { finish_frame(now); return; }
    if (cam.step>=HASH && !can_io) return;
    n=cam.shot.bytes-cam.cursor;
    if (n>CHUNK) n=CHUNK;
    switch (cam.step) {
    case FIND:
        if (can_io) find_or_start(now);
        break;
    case WAKE:
        if (!due(now,cam.delay)) break;
        reset_pin(1);
        cam.step=ID;
        cam.delay=now+30U;
        break;
    case ID:
        if (!due(now,cam.delay)) break;
        if (!check_reg(0x300a,0x56) || !check_reg(0x300b,0x40)) { finish(-1,"NO OV5640"); break; }
        if (!wr(0x3103,0x11) || !wr(0x3008,0x82)) { finish(-1,"SCCB ERR"); break; }
        cam.step=SOFT_RESET;
        cam.delay=now+10U;
        break;
    case SOFT_RESET:
        if (!due(now,cam.delay)) break;
        cam.step=PROFILE;
        cam.profile=0;
        if (!wr(0x3008,0x42)) { finish(-1,"SCCB ERR"); break; }
        for (i=0;i<COUNT(clocks);i++)
            if (!wr(clocks[i].reg,clocks[i].value)) { finish(-1,"PLL ERR"); return; }
        cam.delay=now+10U;
        break;
    case PROFILE:
        if (!due(now,cam.delay)) break;
        rc=configure_step();
        if (rc<0) finish(-1,"SCCB ERR");
        else if (rc>0) cam.step=CONFIG;
        break;
    case CONFIG:
        if (!stream_on()) { finish(-1,"CFG ERR"); break; }
        cam.delay=now+3000U;
        cam.status="AE/AWB";
        cam.step=SETTLE;
        break;
    case SETTLE:
        if (!due(now,cam.delay)) break;
        for (i=0;i<COUNT(checks);i++)
            if (!check_reg(checks[i].reg,checks[i].value)) { finish(-1,"CFG ERR"); return; }
        if (!check_reg(0x4407,quality[cam.quality])) { finish(-1,"QS ERR"); break; }
        if (!dma_start()) { finish(-1,"DMA BUSY"); break; }
        cam.status="FRAME";
        cam.delay=now+1500U;
        cam.step=SNAPSHOT;
        break;
    case STANDBY:
        if (!due(now,cam.delay)) break;
        if (!check_reg(0x3008,0x42)) { finish(-1,"SLEEP ERR"); break; }
        cam.active=0;
        cam.cursor=0;
        cam.hash=0xffffffffU;
        cam.step=HASH;
        cam.status="CRC";
        break;
    case HASH:
        cam.hash=TF_Crc32Update(cam.hash,RAW+cam.start+cam.cursor,n);
        cam.cursor+=n;
        if (cam.cursor==cam.shot.bytes) { cam.shot.crc=cam.hash ^ 0xffffffffU; cam.step=RESERVE; }
        break;
    case RESERVE:
        reserve();
        break;
    case WRITE:
        write_step(n);
        break;
    case REOPEN:
        A3Cam_Path(&cam.shot,path);
        if (f_open(&cam.file,path,FA_READ)!=FR_OK) { finish(-1,"TF OPEN"); break; }
        cam.opened=1;
        if (f_size(&cam.file)!=cam.shot.bytes) { finish(-1,"LENGTH"); break; }
        verify_start();
        break;
    case VERIFY:
        verify_step(n);
        break;
    case PUBLISH:
        if (index_file(&cam.shot,1)!=1) finish(-1,"TF INDEX");
        else finish(1,cam.reused ? "REUSED" : "SAVED");
        break;
    default:
        finish(-1,"CAM ERR");
        break;
    }
}

/* OV5640 Camera Board (A), C4/C5: real-scene single snapshot per 'c' command
 * and read-only TF re-verification per 'v'. Clock, pins, UART, camera timing,
 * DCMI/DMA, guards, SDIO and FatFs rules are unchanged from C3. */
#include "stm32f4xx.h"

#pragma import(__use_no_semihosting)
void _sys_exit(int code) { (void)code; for (;;) __WFI(); }
void _ttywrch(int ch) { (void)ch; }

#define ADDR7 0x3CU
#define I2C_ERRORS (I2C_SR1_AF | I2C_SR1_BERR | I2C_SR1_ARLO | I2C_SR1_OVR | I2C_SR1_TIMEOUT)
static uint32_t cycles_ms = 16000U;
static int expired(uint32_t start, uint32_t ms) {
    return (uint32_t)(DWT->CYCCNT - start) >= cycles_ms * ms;
}
static void delay_ms(uint32_t ms) {
    uint32_t t = DWT->CYCCNT; while (!expired(t, ms)) {}
}
static void pin_mode(GPIO_TypeDef *port, unsigned pin, unsigned mode) {
    unsigned n = 2U * pin;
    port->MODER = (port->MODER & ~(3UL << n)) | (mode << n);
}
static void pin_af(GPIO_TypeDef *port, unsigned pin, unsigned af) {
    unsigned n = (pin & 7U) * 4U;
    port->AFR[pin / 8] = (port->AFR[pin / 8] & ~(15UL << n)) | (af << n);
    port->OSPEEDR |= 3UL << (2U * pin); pin_mode(port, pin, 2);
}
static int pll144(void) {
    uint32_t t;
    RCC->APB1ENR |= RCC_APB1ENR_PWREN; (void)RCC->APB1ENR;
    PWR->CR |= PWR_CR_VOS;
    FLASH->ACR = FLASH_ACR_LATENCY_5WS | FLASH_ACR_ICEN | FLASH_ACR_DCEN | FLASH_ACR_PRFTEN;
    if ((FLASH->ACR & FLASH_ACR_LATENCY) != FLASH_ACR_LATENCY_5WS) return 0;
    RCC->PLLCFGR = 10U | (180U << 6) | (8U << 24); /* source HSI, P=2 */
    RCC->CR |= RCC_CR_PLLON; t = DWT->CYCCNT;
    while (!(RCC->CR & RCC_CR_PLLRDY)) if (expired(t, 100)) return 0;
    RCC->CFGR = RCC_CFGR_PPRE1_DIV4 | RCC_CFGR_PPRE2_DIV2 | RCC_CFGR_SW_PLL;
    t = DWT->CYCCNT;
    while ((RCC->CFGR & RCC_CFGR_SWS) != RCC_CFGR_SWS_PLL) if (expired(t, 100)) return 0;
    SystemCoreClock = 144000000U; cycles_ms = 144000U; return 1;
}
static void uart_init(uint32_t pclk) {
    pin_af(GPIOA, 0, 8); pin_af(GPIOA, 1, 8);
    RCC->APB1ENR |= RCC_APB1ENR_UART4EN; (void)RCC->APB1ENR;
    UART4->BRR = (pclk + 57600U) / 115200U;
    UART4->CR1 = USART_CR1_UE | USART_CR1_TE | USART_CR1_RE;
}
static void out(const char *p) {
    while (*p) {
        uint32_t t = DWT->CYCCNT;
        while (!(UART4->SR & USART_SR_TXE)) if (expired(t, 5)) return;
        UART4->DR = (uint8_t)*p++;
    }
}
static void hex(unsigned v, unsigned digits) {
    static const char lut[] = "0123456789ABCDEF"; char buf[9]; unsigned i = digits;
    buf[digits] = 0; while (i) { buf[--i] = lut[v & 15U]; v >>= 4; } out(buf);
}
static void number(unsigned v) {
    char buf[11]; unsigned i = 10; buf[10] = 0;
    do { buf[--i] = (char)('0' + v % 10); v /= 10; } while (v && i); out(buf+i);
}
static void i2c_init(void) {
    RCC->APB1RSTR |= RCC_APB1RSTR_I2C1RST; RCC->APB1RSTR &= ~RCC_APB1RSTR_I2C1RST;
    I2C1->CR2 = 36; I2C1->CCR = 180; I2C1->TRISE = 37; /* APB1=36 MHz, SM=100 kHz */
    I2C1->OAR1 = 1U << 14; I2C1->CR1 = I2C_CR1_PE; /* ACK/POS clear: single-byte read */
}
typedef struct { const char *stage, *error; uint16_t sr; uint8_t byte; } Result;
static int wait_i2c(Result *r, const char *stage, uint32_t flag) {
    /* flag=0 means wait for BUSY to clear. Never read SR2 while awaiting ADDR. */
    uint32_t t = DWT->CYCCNT; r->stage = stage;
    for (;;) {
        r->sr = (uint16_t)I2C1->SR1;
        if (r->sr & I2C_ERRORS) {
            r->error = (r->sr & I2C_SR1_AF) ? "NACK" : (r->sr & I2C_SR1_BERR) ? "BERR" :
                       (r->sr & I2C_SR1_ARLO) ? "ARLO" : (r->sr & I2C_SR1_OVR) ? "OVR" : "TIMEOUT";
            return 0;
        }
        if (flag ? (r->sr & flag) : !(I2C1->SR2 & I2C_SR2_BUSY)) return 1;
        if (expired(t, 20)) { r->error = "TIMEOUT"; return 0; }
    }
}
static Result read_reg(uint16_t reg) {
    Result r = {0};
    if (!wait_i2c(&r,"idle",0)) goto fail;
    I2C1->CR1 |= I2C_CR1_START; if (!wait_i2c(&r,"startW",I2C_SR1_SB)) goto fail;
    I2C1->DR = ADDR7 << 1; if (!wait_i2c(&r,"addrW",I2C_SR1_ADDR)) goto fail;
    (void)I2C1->SR2; I2C1->DR = reg >> 8;
    if (!wait_i2c(&r,"regH",I2C_SR1_TXE)) goto fail;
    I2C1->DR = reg & 0xFF; if (!wait_i2c(&r,"regL",I2C_SR1_BTF)) goto fail;
    /* SCCB index-write and data-read are separate cycles. */
    I2C1->CR1 |= I2C_CR1_STOP; if (!wait_i2c(&r,"stopW",0)) goto fail;
    I2C1->CR1 |= I2C_CR1_START; if (!wait_i2c(&r,"startR",I2C_SR1_SB)) goto fail;
    I2C1->DR = (ADDR7 << 1) | 1U; if (!wait_i2c(&r,"addrR",I2C_SR1_ADDR)) goto fail;
    /* RM0090 single-byte receive: ACK=0 before ADDR clear, STOP before RXNE. */
    (void)I2C1->SR2; I2C1->CR1 |= I2C_CR1_STOP;
    if (!wait_i2c(&r,"dataR",I2C_SR1_RXNE)) goto fail;
    r.byte = (uint8_t)I2C1->DR; if (!wait_i2c(&r,"stopR",0)) goto fail;
    return r;
fail:
    if (I2C1->SR2 & I2C_SR2_MSL) I2C1->CR1 |= I2C_CR1_STOP;
    delay_ms(1); i2c_init(); return r; /* no hidden transaction retry */
}
static void report_reg(const char *label, Result r) {
    out(label); if (!r.error) { out("0x"); hex(r.byte,2); }
    else { out("--/"); out(r.stage); out("/"); out(r.error); out("/SR1=0x"); hex(r.sr,4); }
}
static int test10(void) {
    unsigned n, ok=0, bad_id=0, bus=0;
    for (n=1; n<=10; ++n) {
        Result hi=read_reg(0x300A), lo=read_reg(0x300B);
        out("[ID] n="); number(n); out(" addr7=0x3C"); report_reg(" 300A=",hi); report_reg(" 300B=",lo);
        if (hi.error || lo.error) { bus += (hi.error != 0) + (lo.error != 0); out(" BUS_ERROR"); }
        else if (hi.byte != 0x56 || lo.byte != 0x40) { ++bad_id; out(" MISMATCH"); }
        else { ++ok; out(" ID=0x5640 OK"); }
        out("\r\n"); delay_ms(50);
    }
    out("[ID_GATE] "); out(ok==10 ? "PASS" : "FAIL"); out(" ok="); number(ok);
    out("/10 reg_errors="); number(bus); out(" mismatch="); number(bad_id); out("\r\n");
    return ok == 10;
}

#include "ov5640_profile.h"
#define COUNT(a) (sizeof(a)/sizeof((a)[0]))
static int write_reg(uint16_t reg, uint8_t value) {
    Result r = {0};
    if (!wait_i2c(&r,"idle",0)) goto fail;
    I2C1->CR1 |= I2C_CR1_START; if (!wait_i2c(&r,"startW",I2C_SR1_SB)) goto fail;
    I2C1->DR = ADDR7 << 1; if (!wait_i2c(&r,"addrW",I2C_SR1_ADDR)) goto fail;
    (void)I2C1->SR2; I2C1->DR = reg >> 8;
    if (!wait_i2c(&r,"regH",I2C_SR1_TXE)) goto fail;
    I2C1->DR = reg & 255; if (!wait_i2c(&r,"regL",I2C_SR1_TXE)) goto fail;
    I2C1->DR = value; if (!wait_i2c(&r,"dataW",I2C_SR1_BTF)) goto fail;
    I2C1->CR1 |= I2C_CR1_STOP; if (!wait_i2c(&r,"stopW",0)) goto fail;
    return 1;
fail:
    if (I2C1->SR2 & I2C_SR2_MSL) I2C1->CR1 |= I2C_CR1_STOP;
    delay_ms(1); i2c_init(); out("[WRITE] FAIL reg="); hex(reg,4); out(" value="); hex(value,2);
    report_reg(" status=",r); out("\r\n"); return 0;
}
static int apply(const RegVal *a, unsigned n) {
    unsigned i; for (i=0;i<n;i++) if (!write_reg(a[i].reg,a[i].value)) return 0;
    return 1;
}
/* OV5640 product specification v2.01 sections 2.5, 4.3, 7.1/2, 7.17/18.
 * At 16 MHz: prediv 2 (8 MHz), multiplier 64 -> VCO 512 MHz (<800).
 * Sysdiv 8, root /2, 8-bit /2; keep ST's SCLK root /2. Manual DVP divider
 * 4 (0x460c[1],0x3824[4:0]); assess actual pin rate, not a PLL prediction. */
static const RegVal clocks[]={{0x3036,0x40},{0x3037,0x12},{0x3035,0x81},{0x3034,0x18},{0x3108,0x01},{0x3103,0x03}};
static const RegVal checks[]={
    {0x3008,0x02},{0x3103,0x03},{0x3017,0x7f},{0x3018,0xf0},{0x300e,0x58},
    {0x3034,0x18},{0x3035,0x81},{0x3036,0x40},{0x3037,0x12},{0x3108,0x01},
    {0x460c,0x23},{0x3824,0x04},{0x4740,0x22},{0x3808,0},{0x3809,160},
    {0x380a,0},{0x380b,120},{0x380c,7},{0x380d,0x68},{0x380e,3},{0x380f,0xd8},
    {0x4300,0x6f},{0x501f,1},{0x503d,0x00}
};
/* C4 masked readbacks (OV5640 spec v2.01 tables 7-5, 7-8, 7-18, 0x503D row).
 * Neither ST table writes 0x3503/0x3406/0x4741/0x503D; 0x5001=0xA3 keeps AWB. */
typedef struct { uint16_t reg; uint8_t mask, value; const char *what; } RegBits;
static const RegBits auto_checks[]={
    {0x3503,0x03,0x00,"AEC_AGC_auto"},{0x3406,0x01,0x00,"AWB_gain_auto"},
    {0x5001,0x01,0x01,"AWB_enable"},{0x4741,0x04,0x00,"DVP_pattern_off"}
};
static int configure(uint32_t *stream_on) {
    unsigned i; int good=1;
    if (!write_reg(0x3103,0x11) || !write_reg(0x3008,0x82)) return 0;
    delay_ms(10); /* separate soft reset from standby; corroborated by Atmel OV5640 sequence */
    if (!write_reg(0x3008,0x42) || !apply(clocks,COUNT(clocks))) return 0;
    delay_ms(10);
    if (!apply(st_common,COUNT(st_common)) || !apply(st_qqvga,COUNT(st_qqvga))) return 0;
    /* C4: 0x503D=0x00 clears bit7 (pre-ISP colour bar enable). Written after
     * both tables; no later write touches 0x503D or 0x4741. */
    if (!write_reg(0x503d,0x00) || !write_reg(0x3008,0x02)) return 0;
    *stream_on=HAL_GetTick();
    delay_ms(300);
    for (i=0;i<COUNT(checks);i++) {
        Result r=read_reg(checks[i].reg); int ok=!r.error && r.byte==checks[i].value;
        out("[RB] reg="); hex(checks[i].reg,4); out(" expect="); hex(checks[i].value,2);
        report_reg(" actual=",r); out(ok?" OK\r\n":" FAIL\r\n"); good &= ok;
        if (r.error) return 0;
    }
    for (i=0;i<COUNT(auto_checks);i++) {
        Result r=read_reg(auto_checks[i].reg); int ok=!r.error && (r.byte&auto_checks[i].mask)==auto_checks[i].value;
        out("[RB] reg="); hex(auto_checks[i].reg,4); out(" mask="); hex(auto_checks[i].mask,2);
        out(" expect="); hex(auto_checks[i].value,2); report_reg(" actual=",r);
        out(" "); out(auto_checks[i].what); out(ok?" OK\r\n":" FAIL\r\n"); good &= ok;
        if (r.error) return 0;
    }
    {   /* Orientation is reported only. ST table writes 3820=00, 3821=06. */
        Result a=read_reg(0x3820), b=read_reg(0x3821);
        out("[ORIENT] not written by C4; table 3820=00 3821=06"); report_reg(" read 3820=",a); report_reg(" 3821=",b);
        out(" (3820[2:1] vflip, 3821[2:1] mirror); judge on PC\r\n");
        if (a.error || b.error) return 0;
    }
    return good;
}


#include "c3_image.h"
#include "tf_disk.h"
#include "tf_logic.h"
#include "ff.h"
#include <string.h>

void SysTick_Handler(void) { HAL_IncTick(); }
#define GUARDS 8U
#define GUARD_MAGIC 0xC31DA5E7U
static struct { volatile uint32_t pre[GUARDS]; uint32_t words[FRAME_WORDS]; volatile uint32_t post[GUARDS]; } frame;
#define RAW ((const uint8_t *)frame.words)
#define S DMA2_Stream1
#define DMERR (DMA_LISR_TEIF1 | DMA_LISR_DMEIF1 | DMA_LISR_FEIF1)
#define DMFLAGS (DMERR | DMA_LISR_HTIF1 | DMA_LISR_TCIF1)
#define DCERR (DCMI_RISR_ERR_RIS | DCMI_RISR_OVR_RIS)
#define SNAP (DCMI_CR_ENABLE | DCMI_CR_CM | DCMI_CR_PCKPOL | DCMI_CR_VSPOL | DCMI_CR_HSPOL)
static void camera_bus(void) {
    static const uint8_t epins[]={0,1,4,5,6}; unsigned i;
    RCC->AHB1ENR |= RCC_AHB1ENR_DMA2EN | RCC_AHB1ENR_GPIOCEN;
    RCC->AHB2ENR |= RCC_AHB2ENR_DCMIEN; (void)RCC->AHB2ENR;
    pin_af(GPIOA,4,13); pin_af(GPIOA,6,13); pin_af(GPIOB,7,13);
    pin_af(GPIOC,6,13); pin_af(GPIOC,7,13); pin_af(GPIOB,6,13);
    for(i=0;i<COUNT(epins);i++) pin_af(GPIOE,epins[i],13);
}
static int snapshot(unsigned n, uint32_t *raw_crc) {
    uint32_t i, t, dc=0, dm=0, left, sr, ms, cr; int timeout=0, guards=1, stopped, ok;
    if ((uint32_t)&frame < 0x20000000U || (uint32_t)(&frame+1)>0x20020000U || ((uint32_t)frame.words&3U) || (S->CR&DMA_SxCR_EN)) {
        out("[CAP] FAIL setup: SRAM range/alignment or DMA busy\r\n"); return 0;
    }
    for(i=0;i<GUARDS;i++) { frame.pre[i]=GUARD_MAGIC^i; frame.post[i]=~(GUARD_MAGIC^i); }
    RCC->AHB2RSTR|=RCC_AHB2RSTR_DCMIRST; RCC->AHB2RSTR&=~RCC_AHB2RSTR_DCMIRST;
    /* 4740=22, measured narrow high VSYNC / narrow low HREF data window.
     * RM0090 HSPOL/VSPOL specify the BLANK levels: both high. Same as ST
     * STM32469I_EVAL OV5640 BSP, PCLK rising. No TIM3/EXTI from C2. */
    DCMI->IER=0; DCMI->ICR=31U; DCMI->CR=SNAP;
    DMA2->LIFCR=DMFLAGS; S->FCR=0; /* direct mode, single transfers */
    S->PAR=(uint32_t)&DCMI->DR; S->M0AR=(uint32_t)frame.words; S->NDTR=FRAME_WORDS;
    S->CR=DMA_SxCR_CHSEL_0 | DMA_SxCR_PL | DMA_SxCR_MSIZE_1 | DMA_SxCR_PSIZE_1 | DMA_SxCR_MINC;
    __DMB(); S->CR |= DMA_SxCR_EN; DCMI->CR |= DCMI_CR_CAPTURE; t=HAL_GetTick();
    for (;;) {
        dc|=DCMI->RISR; dm|=DMA2->LISR&DMFLAGS;
        if ((dc&DCERR)||(dm&DMERR)) break;
        if ((dc&DCMI_RISR_FRAME_RIS)&&(dm&DMA_LISR_TCIF1)&&!(DCMI->CR&DCMI_CR_CAPTURE)&&!(S->CR&DMA_SxCR_EN)) break;
        if (HAL_GetTick()-t>=1500U) { timeout=1; break; }
    }
    ms=HAL_GetTick()-t; sr=DCMI->SR; cr=DCMI->CR; left=S->NDTR; dc|=DCMI->RISR; dm|=DMA2->LISR&DMFLAGS;
    DCMI->CR=0; S->CR&=~DMA_SxCR_EN; t=HAL_GetTick(); while((S->CR&DMA_SxCR_EN) && HAL_GetTick()-t<10U) {} stopped=!(S->CR&DMA_SxCR_EN);
    __DSB(); for(i=0;i<GUARDS;i++) if(frame.pre[i]!=(GUARD_MAGIC^i)||frame.post[i]!=~(GUARD_MAGIC^i)) guards=0;
    ok=!timeout && stopped && guards && !(cr&DCMI_CR_CAPTURE) && !left && !(sr&DCMI_SR_FNE) && !(dc&DCERR) && !(dm&DMERR) && (dc&DCMI_RISR_FRAME_RIS) && (dm&DMA_LISR_TCIF1);
    out("[CAP] n="); number(n); out(" 160x120 bytes="); number((FRAME_WORDS-left)*4U); out(" ndtr="); number(left); out(" frame="); number(!!(dc&DCMI_RISR_FRAME_RIS)); out(" tc="); number(!!(dm&DMA_LISR_TCIF1)); out(" dc=0x"); hex(dc,2); out(" dm=0x"); hex(dm,4); out(" fifo_nonempty="); number(!!(sr&DCMI_SR_FNE)); out(" capture="); number(!!(cr&DCMI_CR_CAPTURE)); out(" dma_stopped="); number(stopped); out(" guards="); out(guards?"OK":"BAD"); out(" ms="); number(ms); out(" timeout="); number(timeout);
    if(ok) { *raw_crc=~TF_Crc32Update(~0U,RAW,FRAME_BYTES); out(" raw_crc="); hex(*raw_crc,8); }
    out(ok?" OK\r\n":" FAIL\r\n"); return ok;
}
static FATFS fs;
static FIL file;
static unsigned next_name;
/* C3 save flow unchanged: FA_CREATE_NEW name search, write, length, sync,
 * close, reopen, full read-back CRC, EOF, close. C4 only returns the name and
 * file CRC to the caller for the per-shot summary. */
static int save_frame(unsigned n, char *name, uint32_t *file_crc) {
    uint8_t buf[BMP_ROW]; UINT got; uint32_t expected=~0U, actual=~0U, total=0, start=HAL_GetTick();
    unsigned row,j,num,len; int opened=0,ok=0; FRESULT fr=FR_OK, cf=FR_OK; const char *stage="name";
    memcpy(name,"CAM00000.BMP",13);
    TF_Deadline(20000U); /* enforced inside disk I/O too, including FatFs FAT walks */
    for(;;) {
        if(next_name>=100000U || HAL_GetTick()-start>=20000U) goto done;
        num=next_name++; for(j=8;j>3;) { name[--j]=(char)('0'+num%10U); num/=10U; }
        fr=f_open(&file,name,FA_WRITE|FA_CREATE_NEW); if(fr!=FR_EXIST) break;
    }
    if(fr!=FR_OK) goto done; opened=1;
    for(row=0;row<=CAM_H;row++) {
        stage="write"; if(!row) { bmp_header(buf); len=BMP_HEAD; } else { bmp_row(buf,RAW,row-1); len=BMP_ROW; }
        expected=TF_Crc32Update(expected,buf,len); fr=f_write(&file,buf,len,&got); if(fr!=FR_OK || got!=len) goto done;
    }
    stage="length-written"; if(f_size(&file)!=BMP_BYTES || f_tell(&file)!=BMP_BYTES) goto done;
    stage="sync"; fr=f_sync(&file); if(fr!=FR_OK) goto done;
    stage="close-written"; fr=f_close(&file); opened=0; if(fr!=FR_OK) goto done;
    stage="reopen"; fr=f_open(&file,name,FA_READ); if(fr!=FR_OK) goto done; opened=1;
    stage="length-read"; if(f_size(&file)!=BMP_BYTES) goto done;
    stage="read"; while(total<BMP_BYTES) { len=BMP_BYTES-total; if(len>sizeof(buf)) len=sizeof(buf);
        fr=f_read(&file,buf,len,&got); if(fr!=FR_OK || got!=len) goto done; actual=TF_Crc32Update(actual,buf,got); total+=got;
    }
    stage="eof"; fr=f_read(&file,buf,1,&got); if(fr!=FR_OK || got || !f_eof(&file)) goto done;
    stage="crc"; if(actual!=expected) goto done;
    stage="close-read"; fr=f_close(&file); opened=0; if(fr!=FR_OK) goto done;
    stage="deadline"; if(HAL_GetTick()-start>=20000U) goto done; ok=1; stage="verified";
done:
    if(opened) cf=f_close(&file);
    *file_crc=~actual;
    out("[BMP] n="); number(n); out(" file="); out(name); out(" read_bytes="); number(total); out(" expected_crc="); hex(~expected,8); out(" read_crc="); hex(~actual,8); out(" stage="); out(stage); out(" FR="); number(fr); out(" cleanup_FR="); number(cf); out(" io_errors="); number(g_tf_io_errors); out(" hal=0x"); hex(g_tf_last_hal_error,8); out(ok?" OK\r\n":" FAIL\r\n"); return ok;
}

#define MAX_SHOTS 30U
#define SETTLE_MS 3000U
#define VERIFY_MAX 200U
static unsigned shots;
static uint32_t stream_on;
static void stat3(const char *label, const FrameStats *s, unsigned c) {
    out(label); number(s->mean[c]); out("/"); number(s->min[c]); out("/"); number(s->max[c]);
}
static int sd_mount(void) {
    FRESULT fr;
    TF_Deadline(5000U);
    if (!TF_DiskInit(1U,7U,0U)) { out("[SD] FAIL init hal=0x"); hex(g_tf_last_hal_error,8); out(" io_errors="); number(g_tf_io_errors); out("\r\n"); return 0; }
    fr=f_mount(&fs,"",1); out("[MOUNT] SDIO 1-bit 4MHz FR="); number(fr); out("\r\n");
    return fr==FR_OK;
}
/* 'c': exactly one frame and one new BMP. Any failure stops this shot. */
static void shoot(void) {
    static const uint16_t ae_regs[]={0x3500,0x3501,0x3502,0x350a,0x350b};
    char name[13]="------------"; uint32_t raw_crc=0, file_crc=0, since; unsigned n,i; uint8_t ae[5];
    int ok=0, captured=0; FRESULT um=FR_OK; const char *stage; FrameStats st;
    if (shots>=MAX_SHOTS) { out("[LIMIT] 30/30 shots used this power-up; no capture; power-cycle for more; v still available\r\n"); return; }
    n=++shots; since=HAL_GetTick()-stream_on;
    out("[SHOT] n="); number(n); out("/30 start since_stream_ms="); number(since); out("\r\n");
    TF_SetWriteLock(1U);
    stage="sd-mount"; if (!sd_mount()) goto end;
    stage="ae-read";
    for (i=0;i<COUNT(ae_regs);i++) {
        Result r=read_reg(ae_regs[i]);
        if (r.error) { out("[AE] n="); number(n); out(" reg="); hex(ae_regs[i],4); report_reg(" status=",r); out(" FAIL\r\n"); goto end; }
        ae[i]=r.byte;
    }
    /* Read-only diagnostics, table 7-5: exposure 3500[3:0]..3502 (1/16 line), gain 350A[1:0]:350B (0x10=1x). */
    out("[AE] n="); number(n); out(" exposure=0x"); hex(((ae[0]&15U)<<16)|(ae[1]<<8)|ae[2],5);
    out(" gain=0x"); hex(((ae[3]&3U)<<8)|ae[4],3); out(" read-only diagnostic\r\n");
    stage="capture"; if (!snapshot(n,&raw_crc)) goto end; captured=1;
    frame_stats(RAW,&st);
    out("[STAT] n="); number(n); out(" mean/min/max"); stat3(" R=",&st,0); stat3(" G=",&st,1); stat3(" B=",&st,2); stat3(" Y=",&st,3);
    out(" diagnostic_only\r\n");
    stage="save"; TF_SetWriteLock(0U); ok=save_frame(n,name,&file_crc); TF_SetWriteLock(1U);
    if (ok) stage="verified";
end:
    TF_SetWriteLock(1U);
    um=f_mount(0,"",0); /* always release the work area, also after a failed mount */
    if (um!=FR_OK) { ok=0; stage="unmount"; }
    out("[SHOT] n="); number(n); out("/30 file="); out(name); out(" raw_crc="); if (captured) hex(raw_crc,8); else out("--------");
    out(" file_crc="); if (ok) hex(file_crc,8); else out("--------");
    out(" stage="); out(stage); out(" unmount_FR="); number(um); out(" io_errors="); number(g_tf_io_errors);
    out(" hal=0x"); hex(g_tf_last_hal_error,8); out(" write_refused="); number(g_tf_write_refused);
    out(ok?" RESULT=OK\r\n":" RESULT=FAIL\r\n");
}
static int is_cam_bmp(const char *s) {
    size_t len=strlen(s);
    return len>=7U && !strncmp(s,"CAM",3) && !strcmp(s+len-4U,".BMP");
}
/* Returns 1 content OK, 0 content BAD (length/header), -1 FatFs/disk error.
 * Full-file CRC only for the expected length; other lengths read just the
 * header so an unrelated large CAM*.BMP cannot exhaust the deadline. */
static int verify_file(unsigned k, const char *name) {
    uint8_t buf[BMP_ROW], want[BMP_HEAD]; UINT got, len; uint32_t crc=~0U, total=0, size=0, limit, start=HAL_GetTick();
    int opened=0, hdr=0, res=-1, full=0; FRESULT fr=FR_OK, cf=FR_OK; const char *stage="open";
    TF_Deadline(10000U); bmp_header(want);
    fr=f_open(&file,name,FA_READ); if (fr!=FR_OK) goto done; opened=1;
    size=f_size(&file); limit=(size==BMP_BYTES) ? size : (size<BMP_HEAD ? size : BMP_HEAD);
    stage="read"; while (total<limit) { len=limit-total; if (len>sizeof(buf)) len=sizeof(buf);
        fr=f_read(&file,buf,len,&got); if (fr!=FR_OK || got!=len) goto done;
        if (!total && len>=BMP_HEAD) hdr=!memcmp(buf,want,BMP_HEAD);
        crc=TF_Crc32Update(crc,buf,got); total+=got;
    }
    if (size==BMP_BYTES) { stage="eof"; fr=f_read(&file,buf,1,&got); if (fr!=FR_OK || got || !f_eof(&file)) goto done; full=1; }
    stage="close"; fr=f_close(&file); opened=0; if (fr!=FR_OK) goto done;
    res=(full && hdr) ? 1 : 0; stage=res ? "verified" : "content";
done:
    if (opened) cf=f_close(&file);
    out("[VFILE] k="); number(k); out(" file="); out(name); out(" size="); number(size); out(" read_bytes="); number(total);
    out(" length="); out(size==BMP_BYTES?"OK":"BAD"); out(" header="); out(hdr?"OK":"BAD");
    out(" file_crc="); if (full) hex(~crc,8); else out("--------"); out(" ms="); number(HAL_GetTick()-start);
    out(" stage="); out(stage); out(" FR="); number(fr); out(" cleanup_FR="); number(cf);
    out(" io_errors="); number(g_tf_io_errors); out(" hal=0x"); hex(g_tf_last_hal_error,8);
    out(res>0?" OK\r\n":res==0?" BAD\r\n":" FAIL\r\n");
    return res;
}
/* 'v': read-only. Write lock stays set; no create, write, delete or format. */
static void verify_all(void) {
    DIR dir; FILINFO info; FRESULT fr=FR_OK, cf=FR_OK, um=FR_OK; unsigned seen=0, good=0, bad=0;
    int dir_open=0, failed=0, truncated=0, r; const char *stage="sd-mount"; uint32_t refused0=g_tf_write_refused;
    TF_SetWriteLock(1U);
    out("[VERIFY] start read-only: write_lock=ON pattern=CAM*.BMP expect_bytes=57654; no create/write/delete/format\r\n");
    if (!sd_mount()) { failed=1; goto end; }
    stage="opendir"; TF_Deadline(5000U); fr=f_opendir(&dir,""); if (fr!=FR_OK) { failed=1; goto end; } dir_open=1;
    for (;;) {
        stage="readdir"; TF_Deadline(5000U); fr=f_readdir(&dir,&info);
        if (fr!=FR_OK) { failed=1; break; }
        if (!info.fname[0]) break;
        if ((info.fattrib&AM_DIR) || !is_cam_bmp(info.fname)) continue;
        if (seen>=VERIFY_MAX) { truncated=1; break; }
        r=verify_file(++seen,info.fname);
        if (r<0) { failed=1; stage="file"; break; }
        if (r) ++good; else ++bad;
    }
    if (!failed) stage="listed";
end:
    if (dir_open) cf=f_closedir(&dir);
    um=f_mount(0,"",0);
    if (cf!=FR_OK || um!=FR_OK) failed=1;
    out("[VERIFY] RESULT="); out(failed?"FAIL":!seen?"NONE":(bad||truncated)?"BAD":"OK");
    out(" files="); number(seen); out(" ok="); number(good); out(" bad="); number(bad); out(" truncated="); number(truncated);
    out(" stage="); out(stage); out(" FR="); number(fr); out(" closedir_FR="); number(cf); out(" unmount_FR="); number(um);
    out(" io_errors="); number(g_tf_io_errors); out(" hal=0x"); hex(g_tf_last_hal_error,8);
    out(" write_refused="); number(g_tf_write_refused-refused0); out("\r\n");
}
#define RXERR (USART_SR_ORE | USART_SR_FE | USART_SR_NE | USART_SR_PE)
static unsigned flush_rx(void) {
    unsigned n=0; while (UART4->SR & (USART_SR_RXNE|RXERR)) { (void)UART4->DR; ++n; } return n;
}
static void ready(void) {
    out("[READY] c=one snapshot+new BMP ("); number(shots); out("/30 used); v=read-only verify CAM*.BMP\r\n");
}
int main(void) {
    CoreDebug->DEMCR |= CoreDebug_DEMCR_TRCENA_Msk; DWT->CYCCNT=0; DWT->CTRL |= DWT_CTRL_CYCCNTENA_Msk;
    RCC->AHB1ENR |= RCC_AHB1ENR_GPIOAEN | RCC_AHB1ENR_GPIOBEN | RCC_AHB1ENR_GPIOEEN; (void)RCC->AHB1ENR;
    pin_mode(GPIOB,6,0); pin_mode(GPIOB,7,0); GPIOB->PUPDR &= ~(15UL << 12);
    GPIOE->BSRR = 1UL << (7+16); pin_mode(GPIOE,7,1); /* assert RESET before clock startup */
    if (!pll144()) {
        uart_init((RCC->CFGR & RCC_CFGR_PPRE1) ? 4000000U : 16000000U);
        out("[BOOT] F407_Camera_C4_Validation C4\r\n[C4] FAIL clock setup; RESET held low\r\n");
        for (;;) __WFI();
    }
    uart_init(36000000U);
    RCC->CFGR &= ~(RCC_CFGR_MCO1 | RCC_CFGR_MCO1PRE); pin_af(GPIOA,8,0); /* HSI/1 */
    GPIOB->OTYPER |= (1U<<8) | (1U<<9); pin_af(GPIOB,8,4); pin_af(GPIOB,9,4);
    RCC->APB1ENR |= RCC_APB1ENR_I2C1EN; (void)RCC->APB1ENR; i2c_init();
    delay_ms(20); GPIOE->BSRR = 1U << 7; delay_ms(30);
    out("\r\n[BOOT] F407_Camera_C4_Validation C4 real scene, test pattern off; v=C5 read-only verify\r\n");
    out("[CLOCK] HSI PLL SYS=144MHz APB1=36MHz; PA8 MCO1=HSI/1 16MHz nominal\r\n");
    out("[C4] UART4 PA0/TX PA1/RX 115200 8N1; PB8/PB9 I2C1 100kHz addr7=0x3C; PE7 RESET released\r\n");
    if(SysTick_Config(SystemCoreClock/1000U)) { out("[C4] FAIL SysTick\r\n"); goto halt; }
    if(!test10()) { out("[C4] FAIL ID_GATE\r\n"); goto halt; }
    if(!configure(&stream_on)) { out("[C4] FAIL CONFIG\r\n"); GPIOE->BSRR=1U<<(7+16); goto halt; }
    camera_bus(); out("[CONFIG_OK] 160x120 RGB565 test pattern OFF; AEC/AGC/AWB auto; PCLK rising; VBLANK=high HBLANK=high\r\n");
    out("[DMA] SRAM addr=0x"); hex((uint32_t)frame.words,8); out(" words=9600 DMA2 S1 CH1 normal snapshot\r\n");
    /* Sensor streams continuously from 0x3008=0x02; AE/AWB settle before the first shot. */
    while (HAL_GetTick()-stream_on < SETTLE_MS) {}
    out("[SETTLE] stream_on_to_ready_ms="); number(HAL_GetTick()-stream_on); out(" min=3000; sensor streaming, AE/AWB free-running\r\n");
    (void)flush_rx(); /* discard pre-prompt commands */
    ready();
    for(;;) {
        uint32_t sr=UART4->SR; uint8_t ch; unsigned dropped;
        if (!(sr&(USART_SR_RXNE|RXERR))) continue;
        ch=(uint8_t)UART4->DR;
        if (sr&RXERR) continue;
        if (ch=='c') shoot();
        else if (ch=='v') verify_all();
        else { if (ch!='\r' && ch!='\n' && ch!=' ') { out("[CMD] ignored 0x"); hex(ch,2); out("; use c or v\r\n"); } continue; }
        dropped=flush_rx(); /* never queue a second shot from bytes sent during an operation */
        if (dropped) { out("[CMD] discarded "); number(dropped); out(" byte(s) received during operation\r\n"); }
        ready();
    }
halt:
    for(;;) __WFI();
}

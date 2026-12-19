/* OV5640 Camera Board (A), C2: register and signal validation only. */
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
    static const char lut[] = "0123456789ABCDEF"; char buf[5]; unsigned i = digits;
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
    {0x4300,0x6f},{0x501f,1},{0x503d,0x80}
};
static int configure(void) {
    unsigned i; int good=1;
    if (!write_reg(0x3103,0x11) || !write_reg(0x3008,0x82)) return 0;
    delay_ms(10); /* separate soft reset from standby; corroborated by Atmel OV5640 sequence */
    if (!write_reg(0x3008,0x42) || !apply(clocks,COUNT(clocks))) return 0;
    delay_ms(10);
    if (!apply(st_common,COUNT(st_common)) || !apply(st_qqvga,COUNT(st_qqvga))) return 0;
    /* All eight bits documented: enable, static opaque color, standard bars, no B/W. */
    if (!write_reg(0x503d,0x80) || !write_reg(0x3008,0x02)) return 0;
    delay_ms(300);
    for (i=0;i<COUNT(checks);i++) {
        Result r=read_reg(checks[i].reg); int ok=!r.error && r.byte==checks[i].value;
        out("[RB] reg="); hex(checks[i].reg,4); out(" expect="); hex(checks[i].value,2);
        report_reg(" actual=",r); out(ok?" OK\r\n":" FAIL\r\n"); good &= ok;
        if (r.error) break;
    }
    return good;
}

/* EXTI is not a frame grabber. Count HREF rising edges in full intervals
 * between VSYNC falling (assertion) edges only. Do not count partial frames. */
#define HLINE (1U<<4)
#define VLINE (1U<<7)
static volatile uint32_t lines, vs, base_lines, prev_vs, lmin, lmax, tmin, tmax, storm;
void EXTI4_IRQHandler(void) {
    if (EXTI->PR & HLINE) { EXTI->PR=HLINE; if (++lines >= 100000U) { EXTI->IMR &= ~HLINE; storm=1; } }
    __DSB();
}
void EXTI9_5_IRQHandler(void) {
    if (EXTI->PR & VLINE) {
        uint32_t now=DWT->CYCCNT, n=lines, d=n-base_lines, dt=now-prev_vs; EXTI->PR=VLINE;
        if (vs) { if (d<lmin) lmin=d; if (d>lmax) lmax=d; if (dt<tmin) tmin=dt; if (dt>tmax) tmax=dt; }
        base_lines=n; prev_vs=now;
        if (++vs>=1000U) { EXTI->IMR &= ~VLINE; storm=1; }
    }
    __DSB();
}
static void monitor_init(void) {
    RCC->APB1ENR |= RCC_APB1ENR_TIM3EN; RCC->APB2ENR |= RCC_APB2ENR_SYSCFGEN; (void)RCC->APB2ENR;
    pin_af(GPIOA,6,2); /* PA6 = AF2 TIM3_CH1, TI1FP1, not driven by MCU */
    TIM3->PSC=0; TIM3->ARR=65535; TIM3->CCMR1=TIM_CCMR1_CC1S_0; TIM3->CCER=TIM_CCER_CC1E;
    TIM3->SMCR=(5U<<4)|7U; /* RM0090: TS=TI1FP1, SMS=external clock mode 1 */
    TIM3->EGR=TIM_EGR_UG; TIM3->SR=0;
    pin_mode(GPIOA,4,0); pin_mode(GPIOB,7,0); /* HREF high / VSYNC low: 4740=22 */
    SYSCFG->EXTICR[1]=(SYSCFG->EXTICR[1]&~0xf00fUL)|(1UL<<12);
    EXTI->RTSR=(EXTI->RTSR & ~VLINE)|HLINE; EXTI->FTSR=(EXTI->FTSR & ~HLINE)|VLINE;
    NVIC_SetPriority(EXTI4_IRQn,3); NVIC_SetPriority(EXTI9_5_IRQn,3);
    NVIC_EnableIRQ(EXTI4_IRQn); NVIC_EnableIRQ(EXTI9_5_IRQn);
}
static int window(unsigned idx) {
    uint32_t start,last,now,edges=0,old=0,maxgap=0,hz,elapsed,period_lo,period_hi; int ok;
    __disable_irq(); lines=vs=base_lines=prev_vs=lmax=tmax=storm=0; lmin=tmin=0xffffffffU;
    EXTI->PR=HLINE|VLINE; NVIC_ClearPendingIRQ(EXTI4_IRQn); NVIC_ClearPendingIRQ(EXTI9_5_IRQn);
    TIM3->CNT=0; start=last=DWT->CYCCNT; TIM3->CR1=TIM_CR1_CEN; EXTI->IMR|=HLINE|VLINE; __enable_irq();
    do { uint32_t c=(uint16_t)TIM3->CNT, gap; now=DWT->CYCCNT; gap=now-last;
        if (gap>maxgap) maxgap=gap;
        edges+=(uint16_t)(c-old); old=c; last=now;
    } while ((elapsed=now-start)<2000U*cycles_ms);
    __disable_irq(); EXTI->IMR &= ~(HLINE|VLINE); TIM3->CR1=0; __enable_irq();
    hz=(uint32_t)(((uint64_t)edges*SystemCoreClock)/elapsed);
    period_lo=vs>1?tmin/(cycles_ms/1000):0; period_hi=vs>1?tmax/(cycles_ms/1000):0;
    /* With TIM3 clock 72 MHz, at most 36 MHz external edges can be resolved.
     * Refuse modulo-16-bit counts if any foreground gap approached a wrap. */
    ok=!storm && maxgap<cycles_ms && hz>=500000U && hz<=10000000U && vs>=3 &&
       lmin==120 && lmax==120 && period_lo && period_hi-period_lo<=period_lo/10;
    out("[SYNC] n="); number(idx); out(" ms="); number(elapsed/cycles_ms); out(" pclk_edges="); number(edges);
    out(" avg_Hz="); number(hz); out(" href_rise="); number(lines); out(" vsync_fall="); number(vs);
    out(" full_intervals="); number(vs?vs-1:0); out(" lines_min/max="); number(vs>1?lmin:0); out("/"); number(lmax);
    out(" period_us_min/max="); number(period_lo); out("/"); number(period_hi);
    out(" max_poll_gap_us="); number(maxgap/(cycles_ms/1000)); out(" irq_limit="); number(storm);
    out(ok?" OK\r\n":" CHECK\r\n"); return ok;
}
int main(void) {
    CoreDebug->DEMCR |= CoreDebug_DEMCR_TRCENA_Msk; DWT->CYCCNT=0; DWT->CTRL |= DWT_CTRL_CYCCNTENA_Msk;
    RCC->AHB1ENR |= RCC_AHB1ENR_GPIOAEN | RCC_AHB1ENR_GPIOBEN | RCC_AHB1ENR_GPIOEEN; (void)RCC->AHB1ENR;
    pin_mode(GPIOB,6,0); pin_mode(GPIOB,7,0); GPIOB->PUPDR &= ~(15UL << 12);
    GPIOE->BSRR = 1UL << (7+16); pin_mode(GPIOE,7,1); /* assert RESET before clock startup */
    if (!pll144()) {
        uart_init((RCC->CFGR & RCC_CFGR_PPRE1) ? 4000000U : 16000000U);
        out("[BOOT] F407_Camera_C2_Validation C2\r\n[C2] FAIL clock setup; RESET held low\r\n");
        for (;;) __WFI();
    }
    uart_init(36000000U);
    RCC->CFGR &= ~(RCC_CFGR_MCO1 | RCC_CFGR_MCO1PRE); pin_af(GPIOA,8,0); /* HSI/1 */
    GPIOB->OTYPER |= (1U<<8) | (1U<<9); pin_af(GPIOB,8,4); pin_af(GPIOB,9,4);
    RCC->APB1ENR |= RCC_APB1ENR_I2C1EN; (void)RCC->APB1ENR; i2c_init();
    delay_ms(20); GPIOE->BSRR = 1U << 7; delay_ms(30);
    out("\r\n[BOOT] F407_Camera_C2_Validation C2\r\n");
    out("[CLOCK] HSI PLL SYS=144MHz APB1=36MHz; PA8 MCO1=HSI/1 16MHz nominal\r\n");
    out("[C2] UART4 PA0/TX PA1/RX 115200 8N1; PB8/PB9 I2C1 100kHz addr7=0x3C; PE7 RESET released\r\n");
    out("[C2] DVP 160x120 RGB565 internal 8 bars; PB6 input; USART1/DCMI/DMA/TF off; no image\r\n");
    if (!test10()) { out("[C2] FAIL ID_GATE; no sensor register configuration\r\n"); goto halt; }
    if (!configure()) { out("[C2] FAIL CONFIG; RESET held low; no further writes\r\n"); GPIOE->BSRR=1U<<(7+16); goto halt; }
    out("[C2] CONFIG_OK; PA6 TIM3 PCLK rising; PA4 HREF rising; PB7 VSYNC falling; 3 x 2000ms\r\n");
    monitor_init();
    { unsigned i,good=0; for(i=1;i<=3;i++) good+=window(i);
      out(good==3?"[C2] MCU_ACTIVITY_OK":"[C2] CHECK_SYNC"); out(" windows_ok="); number(good);
      out("/3 scope_needed; output left running; no image captured\r\n"); }
halt:
    for (;;) __WFI(); /* terminal idle, not an unbounded hardware transaction */
}

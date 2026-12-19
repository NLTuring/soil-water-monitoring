/* OV5640 Camera Board (A), C1: control interface only. */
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
    char buf[3]; unsigned i = 2; buf[2] = 0;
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
static void test10(void) {
    unsigned n, ok=0, bad_id=0, bus=0;
    for (n=1; n<=10; ++n) {
        Result hi=read_reg(0x300A), lo=read_reg(0x300B);
        out("[ID] n="); number(n); out(" addr7=0x3C"); report_reg(" 300A=",hi); report_reg(" 300B=",lo);
        if (hi.error || lo.error) { bus += (hi.error != 0) + (lo.error != 0); out(" BUS_ERROR"); }
        else if (hi.byte != 0x56 || lo.byte != 0x40) { ++bad_id; out(" MISMATCH"); }
        else { ++ok; out(" ID=0x5640 OK"); }
        out("\r\n"); delay_ms(50);
    }
    out("[C1] "); out(ok==10 ? "PASS" : "FAIL"); out(" ok="); number(ok);
    out("/10 reg_errors="); number(bus); out(" mismatch="); number(bad_id); out("\r\n");
}
int main(void) {
    CoreDebug->DEMCR |= CoreDebug_DEMCR_TRCENA_Msk; DWT->CYCCNT=0; DWT->CTRL |= DWT_CTRL_CYCCNTENA_Msk;
    RCC->AHB1ENR |= RCC_AHB1ENR_GPIOAEN | RCC_AHB1ENR_GPIOBEN | RCC_AHB1ENR_GPIOEEN; (void)RCC->AHB1ENR;
    pin_mode(GPIOB,6,0); pin_mode(GPIOB,7,0); GPIOB->PUPDR &= ~(15UL << 12);
    GPIOE->BSRR = 1UL << (7+16); pin_mode(GPIOE,7,1); /* assert RESET before clock startup */
    if (!pll144()) {
        uart_init((RCC->CFGR & RCC_CFGR_PPRE1) ? 4000000U : 16000000U);
        out("[BOOT] F407_Camera_Validation C1\r\n[C1] FAIL clock setup; RESET held low\r\n");
        for (;;) __WFI();
    }
    uart_init(36000000U);
    RCC->CFGR &= ~(RCC_CFGR_MCO1 | RCC_CFGR_MCO1PRE); pin_af(GPIOA,8,0); /* HSI/1 */
    GPIOB->OTYPER |= (1U<<8) | (1U<<9); pin_af(GPIOB,8,4); pin_af(GPIOB,9,4);
    RCC->APB1ENR |= RCC_APB1ENR_I2C1EN; (void)RCC->APB1ENR; i2c_init();
    delay_ms(20); GPIOE->BSRR = 1U << 7; delay_ms(30);
    out("\r\n[BOOT] F407_Camera_Validation C1\r\n");
    out("[CLOCK] HSI PLL M10 N180 P2 Q8 SYS=144MHz APB1=36MHz APB2=72MHz; PA8 MCO1=HSI/1 16MHz nominal\r\n");
    out("[C1] UART4 PA0/TX PA1/RX 115200 8N1; I2C1 PB8/SCL PB9/SDA 100kHz addr7=0x3C W=0x78 R=0x79\r\n");
    out("[C1] PE7 RESET released; PB6/PB7 input; DCMI/DMA/TF off; auto 10 pairs; i=repeat\r\n");
    test10();
    for (;;) { if (UART4->SR & (USART_SR_RXNE | USART_SR_ORE)) { if ((uint8_t)UART4->DR == 'i') test10(); } }
}

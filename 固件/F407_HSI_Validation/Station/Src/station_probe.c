/* CN4, USART2 PA2/PA3, PD4 DE. Read-only Modbus RTU, address 1, 4800 8N1.
 * Uses the verified P2 turnaround timing. The caller owns the sample period. */
#include "station_probe.h"
#include "stm32f4xx_hal.h"

#define TX_MS 100U
#define RX_MS 500U
#define GAP_MS 12U
#define UART_BASE (USART_CR1_UE | USART_CR1_TE)
#define RX_ERRORS (USART_SR_ORE | USART_SR_FE | USART_SR_NE | USART_SR_PE)

static const uint8_t query[] = {1, 3, 0, 0, 0, 4, 0x44, 0x09};
static volatile enum { SP_IDLE, SP_SETUP, SP_TX, SP_RX, SP_FAILED } phase;
static volatile uint8_t reply[13];
static volatile unsigned sent, used;
static volatile uint16_t fault;
static volatile uint32_t tx_start, rx_start, last_byte;

/* The main loop may have sampled now just before the IRQ timestamp. */
static int elapsed(uint32_t now, uint32_t start, uint32_t delay)
{
    uint32_t age = now - start;
    return age < 0x80000000UL && age >= delay;
}

static uint16_t reg16(unsigned i)
{
    return (uint16_t)(((uint16_t)reply[i] << 8) | reply[i + 1U]);
}

static uint16_t decode(ProbeReading *out)
{
    unsigned i, b, n = used;
    uint16_t crc = 0xFFFFU, raw;
    if (n == 0U) return SP_TIMEOUT;
    if (n != sizeof(reply) && n != 5U) return SP_LENGTH;
    for (i = 0; i < n - 2U; ++i) {
        crc ^= reply[i];
        for (b = 0; b < 8U; ++b)
            crc = (uint16_t)((crc >> 1) ^ ((crc & 1U) ? 0xA001U : 0U));
    }
    if (reply[n - 2U] != (uint8_t)crc || reply[n - 1U] != (uint8_t)(crc >> 8))
        return SP_CRC;
    if (reply[0] != query[0]) return SP_HEADER;
    if (n == 5U) return reply[1] == 0x83U ? SP_EXCEPTION : SP_LENGTH;
    if (reply[1] != query[1] || reply[2] != 8U) return SP_HEADER;
    raw = reg16(5U);
    out->temp_x10 = (int16_t)((raw & 0x8000U) ? (int32_t)raw - 65536L : (int32_t)raw);
    out->water_x10 = reg16(3U);
    out->ec = reg16(7U);
    out->ph_x10 = reg16(9U);
    return SP_OK;
}

static void fail_irq(uint16_t error)
{
    USART2->CR1 = UART_BASE;
    fault = error;
    phase = SP_FAILED;
}

void USART2_IRQHandler(void)
{
    uint32_t sr = USART2->SR;
    if (phase == SP_TX) {
        if (HAL_GetTick() - tx_start >= TX_MS) {
            fail_irq(SP_TX_TIMEOUT);
            HAL_GPIO_WritePin(GPIOD, GPIO_PIN_4, GPIO_PIN_RESET);
        } else if (sent < sizeof(query) && (sr & USART_SR_TXE)) {
            USART2->DR = query[sent++];
            if (sent == sizeof(query)) USART2->CR1 = UART_BASE | USART_CR1_TCIE;
        } else if (sent == sizeof(query) && (sr & USART_SR_TC)) {
            /* TC follows the last stop bit. Arm RX before releasing the bus. */
            (void)USART2->DR;
            rx_start = HAL_GetTick();
            phase = SP_RX;
            USART2->CR1 = UART_BASE | USART_CR1_RE | USART_CR1_RXNEIE;
            HAL_GPIO_WritePin(GPIOD, GPIO_PIN_4, GPIO_PIN_RESET);
        }
    } else if (phase == SP_RX && (sr & (USART_SR_RXNE | RX_ERRORS))) {
        uint8_t byte = (uint8_t)USART2->DR;
        uint32_t now = HAL_GetTick();
        if (sr & RX_ERRORS) fail_irq(SP_UART);
        else if (now - rx_start >= RX_MS) fail_irq(SP_TIMEOUT);
        else if (used >= sizeof(reply)) fail_irq(SP_LENGTH);
        else if (used && now - last_byte >= GAP_MS) fail_irq(SP_FRAME_GAP);
        else {
            reply[used++] = byte;
            last_byte = now;
        }
    }
}

void StationProbe_Init(void)
{
    GPIO_InitTypeDef pin = {0};
    __HAL_RCC_GPIOA_CLK_ENABLE();
    __HAL_RCC_GPIOD_CLK_ENABLE();
    __HAL_RCC_USART2_CLK_ENABLE();
    HAL_GPIO_WritePin(GPIOD, GPIO_PIN_4, GPIO_PIN_RESET);
    pin.Pin = GPIO_PIN_4;
    pin.Mode = GPIO_MODE_OUTPUT_PP;
    HAL_GPIO_Init(GPIOD, &pin);
    pin.Pin = GPIO_PIN_2 | GPIO_PIN_3;
    pin.Mode = GPIO_MODE_AF_PP;
    pin.Pull = GPIO_PULLUP;
    pin.Speed = GPIO_SPEED_FREQ_VERY_HIGH;
    pin.Alternate = GPIO_AF7_USART2;
    HAL_GPIO_Init(GPIOA, &pin);
    phase = SP_IDLE;
    USART2->CR1 = 0U;
    USART2->CR2 = 0U;
    USART2->CR3 = 0U;
    USART2->BRR = (HAL_RCC_GetPCLK1Freq() + 2400U) / 4800U;
    USART2->CR1 = UART_BASE;
    HAL_NVIC_SetPriority(USART2_IRQn, 5U, 0U);
    HAL_NVIC_EnableIRQ(USART2_IRQn);
}

int StationProbe_Start(uint32_t now_ms)
{
    if (phase != SP_IDLE) return 0;
    used = sent = 0U;
    fault = SP_OK;
    HAL_GPIO_WritePin(GPIOD, GPIO_PIN_4, GPIO_PIN_SET);
    tx_start = now_ms;
    phase = SP_SETUP;
    return 1;
}

int StationProbe_Poll(uint32_t now_ms, ProbeReading *out)
{
    uint32_t mask;
    if (!out || phase == SP_IDLE) return 0;
    if (phase == SP_SETUP) {
        if (elapsed(now_ms, tx_start, 2U)) {
            tx_start = now_ms;
            phase = SP_TX;
            USART2->CR1 = UART_BASE | USART_CR1_TXEIE;
        }
        return 0;
    }
    /* Freeze the IRQ state across the deadline check and receiver shutdown.
     * A reply can arrive while the application is busy with another peripheral. */
    mask = __get_PRIMASK();
    __disable_irq();
    if ((phase == SP_TX && !elapsed(now_ms, tx_start, TX_MS)) ||
        (phase == SP_RX && !elapsed(now_ms, rx_start, RX_MS) &&
         (!used || !elapsed(now_ms, last_byte, GAP_MS)))) {
        __set_PRIMASK(mask);
        return 0;
    }
    USART2->CR1 = UART_BASE;
    if (phase == SP_TX) fault = SP_TX_TIMEOUT;
    phase = SP_IDLE;
    __set_PRIMASK(mask);
    HAL_GPIO_WritePin(GPIOD, GPIO_PIN_4, GPIO_PIN_RESET);
    out->temp_x10 = 0;
    out->water_x10 = out->ec = out->ph_x10 = 0U;
    out->error = fault ? fault : decode(out);
    return 1;
}

const char *StationProbe_Error(uint16_t error)
{
    static const char *const names[] = {
        "OK", "TIMEOUT", "CRC", "LENGTH", "HEADER", "UART", "FRAME_GAP", "TX_TIMEOUT", "EXCEPTION"
    };
    return error < sizeof(names) / sizeof(names[0]) ? names[error] : "UNKNOWN";
}

/* CN4: R5/R8 soil probe, 4800 8N1. USART2 owns the half-duplex bus.
 * No USART1 logger: PB6/PB7 belong to the camera in this test. */
#include "probe.h"
#include "stm32f4xx_hal.h"

#define PERIOD_MS      2000U
#define TIMEOUT_MS      500U
#define FRAME_GAP_MS     12U
#define UART_BASE      (USART_CR1_UE | USART_CR1_TE)
#define RX_ERRORS      (USART_SR_ORE | USART_SR_FE | USART_SR_NE | USART_SR_PE)

/* Address 1, read holding registers 0..3, CRC low byte first. */
static const uint8_t request[] = {0x01, 0x03, 0x00, 0x00, 0x00, 0x04, 0x44, 0x09};
static volatile uint8_t reply[13];
static volatile unsigned sent, received;
static volatile uint32_t rx_start, last_byte;
static volatile enum { IDLE, SETUP, SENDING, RECEIVING, FAILED } phase;
static uint32_t next_request, tx_start;
volatile ProbeReading g_probe;

/* Same Modbus RTU CRC and register order as R8 rs485_probe_test.c. */
static int valid_reply(void)
{
    unsigned i, bit;
    uint16_t crc = 0xFFFFU;
    if (received != sizeof(reply) || reply[0] != 1U ||
        reply[1] != 3U || reply[2] != 8U) return 0;
    for (i = 0; i < sizeof(reply) - 2U; ++i) {
        crc ^= reply[i];
        for (bit = 0; bit < 8U; ++bit) {
            crc = (crc & 1U) ? (uint16_t)((crc >> 1) ^ 0xA001U) : (uint16_t)(crc >> 1);
        }
    }
    return reply[11] == (uint8_t)crc && reply[12] == (uint8_t)(crc >> 8);
}

static uint16_t reg_value(unsigned offset)
{
    return (uint16_t)((reply[offset] << 8) | reply[offset + 1U]);
}

void USART2_IRQHandler(void)
{
    uint32_t sr = USART2->SR;
    if (phase == SENDING) {
        if (sent < sizeof(request) && (sr & USART_SR_TXE)) {
            USART2->DR = request[sent++];
            if (sent == sizeof(request)) USART2->CR1 = UART_BASE | USART_CR1_TCIE;
        } else if (sent == sizeof(request) && (sr & USART_SR_TC)) {
            /* TC includes the final stop bit. Arm RX before releasing DE. */
            (void)USART2->DR;
            rx_start = HAL_GetTick();
            phase = RECEIVING;
            USART2->CR1 = UART_BASE | USART_CR1_RE | USART_CR1_RXNEIE;
            HAL_GPIO_WritePin(GPIOD, GPIO_PIN_4, GPIO_PIN_RESET);
        }
    } else if (phase == RECEIVING && (sr & (USART_SR_RXNE | RX_ERRORS))) {
        uint8_t byte = (uint8_t)USART2->DR; /* SR then DR clears RX errors. */
        uint32_t now = HAL_GetTick();
        if ((sr & RX_ERRORS) || received >= sizeof(reply) ||
            now - rx_start >= TIMEOUT_MS ||
            (received && now - last_byte >= FRAME_GAP_MS)) {
            USART2->CR1 = UART_BASE;
            phase = FAILED;
        } else {
            reply[received++] = byte;
            last_byte = now;
        }
    }
}

void Probe_Init(void)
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
    USART2->BRR = (HAL_RCC_GetPCLK1Freq() + 2400U) / 4800U;
    USART2->CR1 = UART_BASE;
    HAL_NVIC_SetPriority(USART2_IRQn, 5U, 0U);
    HAL_NVIC_EnableIRQ(USART2_IRQn);
    next_request = HAL_GetTick() + 3000U;
}

void Probe_Poll(void)
{
    uint32_t now = HAL_GetTick();
    if (phase == IDLE) {
        if ((int32_t)(now - next_request) < 0) return;
        next_request = now + PERIOD_MS;
        sent = received = 0U;
        HAL_GPIO_WritePin(GPIOD, GPIO_PIN_4, GPIO_PIN_SET);
        tx_start = now;
        phase = SETUP;
        return;
    }
    if (phase == SETUP) {
        if (now - tx_start < 2U) return; /* At least 1 ms of DE setup. */
        tx_start = now;
        phase = SENDING;
        USART2->CR1 = UART_BASE | USART_CR1_TXEIE;
        return;
    }
    if (phase == SENDING && now - tx_start < 100U) return;
    if (phase == RECEIVING) {
        /* Read the tick after the IRQ timestamps to avoid a false timeout. */
        unsigned count = received;
        uint32_t last = last_byte;
        now = HAL_GetTick();
        if (now - rx_start < TIMEOUT_MS &&
            (!count || now - last < FRAME_GAP_MS || count != received)) return;
    }
    /* Stop further RX before inspecting the frame. Late, partial, exception
     * and damaged replies leave the last reading visible but invalid. */
    USART2->CR1 = UART_BASE;
    HAL_GPIO_WritePin(GPIOD, GPIO_PIN_4, GPIO_PIN_RESET);
    g_probe.valid = 0;
    if (phase == RECEIVING && valid_reply()) {
        g_probe.water_x10 = reg_value(3U);
        g_probe.temperature_x10 = (int16_t)reg_value(5U);
        g_probe.ec_uScm = reg_value(7U);
        g_probe.ph_x10 = reg_value(9U);
        g_probe.sampled_ms = last_byte;
        g_probe.good++;
        g_probe.valid = 1;
    } else {
        g_probe.failed++;
    }
    phase = IDLE;
}

int Probe_Ready(void)
{
    /* Keep measuring through TX/RX while the previous sample is fresh. */
    return g_probe.valid && phase != FAILED &&
           HAL_GetTick() - g_probe.sampled_ms < PERIOD_MS + 1000U;
}

uint32_t Probe_Count(void)
{
    return g_probe.good;
}

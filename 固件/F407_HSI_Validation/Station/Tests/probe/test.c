/* From Tests/probe with MSVC developer environment:
 * cl /std:c11 /W4 /WX /TC /I. /I../../Inc ../../Src/station_probe.c test.c
 */
#include "station_probe.h"
#include "stm32f4xx_hal.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>

FakeUsart uart;
uint32_t tick, mask_state, enabled_clocks;
static int de, pins_ready, irq_ready;
static ProbeReading sample;

void HAL_GPIO_Init(int port, GPIO_InitTypeDef *pin)
{
    assert(enabled_clocks == 7U);
    if (port == GPIOD) {
        assert(pin->Pin == GPIO_PIN_4 && pin->Mode == GPIO_MODE_OUTPUT_PP);
        pins_ready |= 1;
    } else {
        assert(port == GPIOA && pin->Pin == (GPIO_PIN_2 | GPIO_PIN_3));
        assert(pin->Mode == GPIO_MODE_AF_PP && pin->Alternate == GPIO_AF7_USART2);
        pins_ready |= 2;
    }
}
void HAL_GPIO_WritePin(int port, int pin, int state)
{
    assert(port == GPIOD && pin == GPIO_PIN_4);
    de = state;
}
void HAL_NVIC_SetPriority(int irq, unsigned priority, unsigned sub_priority)
{
    assert(irq == USART2_IRQn && priority == 5U && !sub_priority);
    irq_ready |= 1;
}
void HAL_NVIC_EnableIRQ(int irq)
{
    assert(irq == USART2_IRQn);
    irq_ready |= 2;
}

static void setup(void)
{
    assert(StationProbe_Start(tick) == 1 && de);
    assert(StationProbe_Start(tick) == 0);
    assert(!StationProbe_Poll(++tick, &sample) && !(uart.CR1 & USART_CR1_TXEIE));
    assert(!StationProbe_Poll(++tick, &sample) && (uart.CR1 & USART_CR1_TXEIE));
}

static void send_request(void)
{
    static const uint8_t request[] = {1, 3, 0, 0, 0, 4, 0x44, 0x09};
    unsigned i;
    setup();
    uart.SR = USART_SR_TXE;
    for (i = 0; i < sizeof(request); ++i) {
        assert(uart.CR1 & USART_CR1_TXEIE);
        USART2_IRQHandler();
        assert(de && uart.DR == request[i]);
        tick += 2U;
    }
    assert((uart.CR1 & USART_CR1_TCIE) && !(uart.CR1 & USART_CR1_TXEIE));
    uart.SR |= USART_SR_TC;
    USART2_IRQHandler();
    assert(!de && (uart.CR1 & USART_CR1_RXNEIE));
    assert(!StationProbe_Poll(tick - 1U, &sample));
}

static void feed(const uint8_t *data, unsigned n)
{
    uart.SR = USART_SR_RXNE;
    while (n--) {
        assert(!mask_state && (uart.CR1 & USART_CR1_RXNEIE));
        tick += 2U;
        uart.DR = *data++;
        USART2_IRQHandler();
    }
}

static void complete(uint16_t error)
{
    sample.temp_x10 = -1;
    sample.water_x10 = sample.ec = sample.ph_x10 = 1;
    assert(!StationProbe_Start(tick));
    assert(StationProbe_Poll(tick, &sample) == 1 && sample.error == error);
    assert(!de && uart.CR1 == (USART_CR1_UE | USART_CR1_TE));
    assert(!StationProbe_Poll(tick, &sample));
    if (error) assert(!sample.temp_x10 && !sample.water_x10 && !sample.ec && !sample.ph_x10);
}

static void frame(const uint8_t *data, unsigned n, uint16_t error)
{
    send_request();
    feed(data, n);
    assert(!StationProbe_Poll(tick - 1U, &sample));
    assert(!StationProbe_Poll(tick + 11U, &sample));
    tick += 12U;
    complete(error);
}

int main(void)
{
    uint8_t valid[] = {1,3,8,1,0x73,0xff,0x85,3,0xe9,0,0x47,0x5e,0x8f};
    const uint8_t wrong_id[] = {2,3,8,1,0x73,0xff,0x85,3,0xe9,0,0x47,0x51,0xcb};
    const uint8_t exception[] = {1,0x83,2,0xc0,0xf1};
    const uint8_t dry[] = {1,3,8,0,0,1,2,0,0,0,0x46,0x6c,0x34};
    StationProbe_Init();
    assert(!de && pins_ready == 3 && irq_ready == 3 && uart.BRR == 7500U);
    assert(!StationProbe_Poll(tick, &sample));
    tick = UINT32_MAX - 31U;
    frame(valid, sizeof valid, SP_OK);
    assert(sample.temp_x10 == -123 && sample.water_x10 == 371);
    assert(sample.ec == 1001 && sample.ph_x10 == 71);
    valid[8] ^= 1U;
    frame(valid, sizeof valid, SP_CRC);
    valid[8] ^= 1U;
    frame(wrong_id, sizeof wrong_id, SP_HEADER);
    frame(exception, sizeof exception, SP_EXCEPTION);
    frame(valid, 10U, SP_LENGTH);
    send_request();
    feed(valid, sizeof valid);
    feed(valid, 1U);
    complete(SP_LENGTH);
    send_request();
    feed(valid, 1U);
    tick += 10U;
    feed(valid + 1, 1U);
    complete(SP_FRAME_GAP);
    send_request();
    uart.SR = USART_SR_RXNE | USART_SR_ORE;
    USART2_IRQHandler();
    complete(SP_UART);
    send_request();
    tick += 498U;
    feed(valid, 1U);
    complete(SP_TIMEOUT);
    send_request();
    assert(!StationProbe_Poll(tick + 499U, &sample));
    tick += 500U;
    mask_state = 1U;
    complete(SP_TIMEOUT);
    assert(mask_state);
    mask_state = 0U;
    setup();
    tick += 100U;
    complete(SP_TX_TIMEOUT);
    setup();
    tick += 101U;
    uart.SR = USART_SR_TXE;
    USART2_IRQHandler();
    assert(!de);
    complete(SP_TX_TIMEOUT);
    frame(dry, sizeof dry, SP_OK);
    assert(!sample.water_x10 && !sample.ec && sample.temp_x10 == 258 && sample.ph_x10 == 70);
    assert(!strcmp(StationProbe_Error(SP_OK), "OK"));
    assert(!strcmp(StationProbe_Error(65535U), "UNKNOWN"));
    puts("PASS: USART2 setup, read request, turnaround, decoding, errors, timeouts, rollover and recovery");
    return 0;
}

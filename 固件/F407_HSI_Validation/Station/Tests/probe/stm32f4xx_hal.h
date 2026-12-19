/* Host stand-ins for the GPIO and USART2 registers exercised by test.c. */
#ifndef STATION_PROBE_FAKE_HAL_H
#define STATION_PROBE_FAKE_HAL_H
#include <stdint.h>

typedef struct { uint32_t Pin, Mode, Pull, Speed, Alternate; } GPIO_InitTypeDef;
typedef struct { uint32_t SR, DR, BRR, CR1, CR2, CR3; } FakeUsart;
extern FakeUsart uart;
#define USART2 (&uart)

enum {
    GPIOA = 1, GPIOD = 4, GPIO_PIN_2 = 4, GPIO_PIN_3 = 8, GPIO_PIN_4 = 16,
    GPIO_PIN_RESET = 0, GPIO_PIN_SET = 1, GPIO_MODE_OUTPUT_PP = 1,
    GPIO_MODE_AF_PP = 2, GPIO_PULLUP = 1, GPIO_SPEED_FREQ_VERY_HIGH = 3,
    GPIO_AF7_USART2 = 7, USART2_IRQn = 38,
    USART_SR_RXNE = 32, USART_SR_PE = 1, USART_SR_FE = 2, USART_SR_NE = 4,
    USART_SR_ORE = 8, USART_SR_TXE = 128, USART_SR_TC = 64,
    USART_CR1_TE = 8, USART_CR1_UE = 8192, USART_CR1_RE = 4,
    USART_CR1_TCIE = 64, USART_CR1_TXEIE = 128, USART_CR1_RXNEIE = 32
};
extern uint32_t tick, mask_state, enabled_clocks;
#define __HAL_RCC_GPIOA_CLK_ENABLE() (enabled_clocks |= 1U)
#define __HAL_RCC_GPIOD_CLK_ENABLE() (enabled_clocks |= 2U)
#define __HAL_RCC_USART2_CLK_ENABLE() (enabled_clocks |= 4U)
#define HAL_RCC_GetPCLK1Freq() 36000000U
#define HAL_GetTick() (tick)
#define __get_PRIMASK() (mask_state)
#define __disable_irq() (mask_state = 1U)
#define __set_PRIMASK(value) (mask_state = (value))
void HAL_GPIO_Init(int port, GPIO_InitTypeDef *pin);
void HAL_GPIO_WritePin(int port, int pin, int state);
void HAL_NVIC_SetPriority(int irq, unsigned priority, unsigned sub_priority);
void HAL_NVIC_EnableIRQ(int irq);
void USART2_IRQHandler(void);
#endif

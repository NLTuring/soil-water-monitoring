#ifndef TF_BOARD_H
#define TF_BOARD_H
#include "stm32f4xx_hal.h"
/* Concentrated board mapping. EDA confirmation is recorded in README. */
#define TF_DATA_PORT GPIOC
#define TF_DATA0_PIN GPIO_PIN_8
#define TF_DATA1_PIN GPIO_PIN_9
#define TF_DATA2_PIN GPIO_PIN_10
#define TF_DATA3_PIN GPIO_PIN_11
#define TF_CLOCK_PORT GPIOC
#define TF_CLOCK_PIN GPIO_PIN_12
#define TF_COMMAND_PORT GPIOD
#define TF_COMMAND_PIN GPIO_PIN_2
#define TF_SDIO_AF GPIO_AF12_SDIO
/* T2: bus width and SDIO_CK divider are chosen per run by the m command (main.c). */
#define TF_IO_TIMEOUT_MS 2000U
#define TF_READY_TIMEOUT_MS 2000U
#define TF_UART_PORT GPIOB
#define TF_UART_PINS (GPIO_PIN_6 | GPIO_PIN_7)
#define TF_UART_AF GPIO_AF7_USART1
#endif

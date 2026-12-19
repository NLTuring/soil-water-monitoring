/* Debug USART1, soil-probe USART2 and Air780EG UART4 configuration. */
#ifndef __USART_H
#define __USART_H

#ifdef __cplusplus
extern "C" {
#endif

#include "main.h"

extern UART_HandleTypeDef huart1;
extern UART_HandleTypeDef huart2;
extern UART_HandleTypeDef huart4;
extern volatile uint32_t g_rs485_uart_init_status;
extern volatile uint32_t g_air_uart_init_status;
void MX_USART1_UART_Init(void);
void MX_USART2_UART_Init(void);
void MX_UART4_Init(void);

#ifdef __cplusplus
}
#endif
#endif

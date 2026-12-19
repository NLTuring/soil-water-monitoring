#ifndef USART1_TEST_H
#define USART1_TEST_H

#include "main.h"

#ifdef __cplusplus
extern "C" {
#endif

extern volatile uint32_t g_uart_ready;
extern volatile uint32_t g_uart_rx_count;
extern volatile uint32_t g_uart_tx_count;
extern volatile uint32_t g_uart_rx_last;
extern volatile uint32_t g_uart_error_count;
extern volatile uint32_t g_uart_last_error;
extern volatile uint32_t g_uart_rx_overflow;
extern volatile uint32_t g_uart_tx_drop_count;
extern volatile uint32_t g_uart_rx_rearm_fail;
extern volatile uint32_t g_uart_tx_start_fail;
extern volatile uint32_t g_uart_brr;

void USART1_Test_Init(void);
void USART1_Test_Poll(uint32_t now_ms, uint32_t pb0_level, uint32_t sw2_pressed);

/* Main-loop command hook. Return 1 when consumed, 0 for ordinary raw echo.
 * The handler runs in Poll, never in the RX interrupt; NULL restores echo.
 * A handler returning 0 must not change state, since full TX may retry it. */
typedef uint32_t (*USART1_CommandHandler)(uint8_t byte);
void USART1_Test_SetCommandHandler(USART1_CommandHandler handler);

/* Main-loop context only. Copies text into the TX queue; never waits for wire TX.
 * HAL_BUSY means the entire message was rejected because the queue was full.
 * Do not call from an ISR, or use another TX API on huart1 at the same time. */
HAL_StatusTypeDef USART1_Log(const char *text);

#ifdef __cplusplus
}
#endif
#endif

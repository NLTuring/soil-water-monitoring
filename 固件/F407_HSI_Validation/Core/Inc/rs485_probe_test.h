#ifndef RS485_PROBE_TEST_H
#define RS485_PROBE_TEST_H

#include "main.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Values are updated only after a complete address/function/length/CRC check.
 * valid is cleared at the start of every request and on every failed attempt.
 * A previous good value remains visible when valid=0; inspect valid with it. */
extern volatile uint32_t g_rs485_ready, g_rs485_valid;
extern volatile uint32_t g_rs485_request_count, g_rs485_sample_count;
extern volatile uint32_t g_rs485_error_count, g_rs485_timeout_count;
extern volatile uint32_t g_rs485_crc_error_count, g_rs485_exception_count;
extern volatile uint32_t g_rs485_uart_error_count, g_rs485_last_uart_error;
extern volatile uint32_t g_rs485_rx_overflow, g_rs485_rx_rearm_fail;
extern volatile uint32_t g_rs485_rx_count, g_rs485_echo_discard_count;
extern volatile uint32_t g_rs485_last_status, g_rs485_last_rx_len;
extern volatile uint32_t g_rs485_last_exception, g_rs485_sample_ms;
extern volatile uint32_t g_rs485_water_x10, g_rs485_ec_uScm, g_rs485_ph_x10;
extern volatile int32_t g_rs485_temperature_x10;

void RS485_Probe_Init(void);
void RS485_Probe_Poll(uint32_t now_ms);

/* Forward USART2 callbacks here from the application's sole HAL callbacks.
 * These helpers never log and do not consume callbacks for another UART. */
void RS485_Probe_RxCpltCallback(UART_HandleTypeDef *uart);
void RS485_Probe_ErrorCallback(UART_HandleTypeDef *uart);

#ifdef __cplusplus
}
#endif
#endif

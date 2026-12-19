#ifndef AIR780_AT_TEST_H
#define AIR780_AT_TEST_H

#include "main.h"

#ifdef __cplusplus
extern "C" {
#endif

/* R7 is a local UART/real probe payload transport test. It never enables RF or sends Internet traffic.
 * stage: 0=startup wait, 1=commands running, 2=idle, 3=failed/manual retry.
 * sim_state: 0=unknown, 1=READY, 2=not inserted (CME 10), 3=other error,
 *            4=PIN/PUK or another non-READY state. No PIN is submitted. */
extern volatile uint32_t g_air_stage, g_air_link_ok, g_air_identity_ok;
extern volatile uint32_t g_air_test_pass, g_air_radio_off, g_air_sim_state;
extern volatile uint32_t g_air_rx_ready, g_air_command_count, g_air_ok_count;
extern volatile uint32_t g_air_error_count, g_air_timeout_count;
extern volatile uint32_t g_air_uart_error_count, g_air_last_uart_error;
extern volatile uint32_t g_air_rx_count, g_air_rx_overflow, g_air_rx_rearm_fail;
extern volatile uint32_t g_air_line_overflow, g_air_tx_fail_count;
extern volatile uint32_t g_air_restart_count, g_air_log_drop_count;
extern volatile uint32_t g_air_last_status, g_air_last_cme;
extern char g_air_firmware[128];

#define AIR780_ECHO_LINE_SIZE 160U

typedef struct
{
  uint32_t token;
  uint32_t success;
  /* Actual complete UART4 RX line, never a copy of the outbound buffer. */
  char received[AIR780_ECHO_LINE_SIZE];
} Air780_EchoResult;

/* Main-loop only. HAL_OK accepts one bounded AT+R7ECHO="..." line (no CR/LF).
 * HAL_BUSY leaves ownership with caller; HAL_ERROR rejects malformed text.
 * The deliberate unknown command is echoed under ATE1 and ends in ERROR or CME.
 * success requires exact RX plus ERROR/CME and successful ATE0 restoration.
 * This validates local physical transport, not Air application processing. */
HAL_StatusTypeDef Air780_AT_SubmitEcho(const char *line, uint32_t token);
uint32_t Air780_AT_TakeEchoResult(Air780_EchoResult *result);

void Air780_AT_Init(void);
void Air780_AT_Poll(uint32_t now_ms);
uint32_t Air780_AT_CommandHandler(uint8_t byte);

/* Forward the application's sole HAL callbacks here for UART4.
 * ISR helpers queue bytes/update counters only and never print logs. */
void Air780_AT_RxCpltCallback(UART_HandleTypeDef *uart);
void Air780_AT_TxCpltCallback(UART_HandleTypeDef *uart);
void Air780_AT_ErrorCallback(UART_HandleTypeDef *uart);

#ifdef __cplusplus
}
#endif
#endif

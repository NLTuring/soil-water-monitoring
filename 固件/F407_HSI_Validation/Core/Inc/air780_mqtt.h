#ifndef AIR780_MQTT_H
#define AIR780_MQTT_H

#include "main.h"

#ifdef __cplusplus
extern "C" {
#endif

/* R8 LTE + MQTT client on UART4 (Air780EG AT firmware); the only UART4 owner
 * in an R8 build. Sequence: modem ready -> AT/identity -> radio on -> SIM ->
 * registration/attach -> TCP -> MQTT session -> downlink subscription ->
 * publishing, with bounded retries and 10/20/40 s back-off on failure.
 * net_state: 0=boot wait, 1=connecting, 2=online, 3=back-off before retry,
 *            4=optional MPUBEX data phase uncertain; wait for modem RDY.
 * sim_state: 0=unknown, 1=READY, 2=no SIM (CME 10), 3=PIN/PUK, 4=other.
 * Status values are refreshed from modem replies; counters only increase. */
extern volatile uint32_t g_net_state, g_net_op, g_net_online, g_net_sessions;
extern volatile uint32_t g_net_retries, g_net_backoff_ms, g_net_csq, g_net_cereg_stat;
extern volatile uint32_t g_net_cgatt, g_net_cfun, g_net_sim_state, g_net_mqtt_state;
extern volatile uint32_t g_net_mpubex_supported, g_net_mpubex_used;
extern volatile uint32_t g_net_cmd_count, g_net_err_error, g_net_err_cme;
extern volatile uint32_t g_net_err_timeout, g_net_err_unacked, g_net_err_tcp;
extern volatile uint32_t g_net_err_uart, g_net_last_cme, g_net_modem_restarts, g_net_modem_resets;
extern volatile uint32_t g_net_link_lost, g_net_downlinks, g_net_downlink_drops;
extern volatile uint32_t g_net_pub_ok, g_net_pub_fail;
extern volatile uint32_t g_net_rx_count, g_net_rx_overflow, g_net_uart_errors;
extern volatile uint32_t g_net_last_uart_error, g_net_rx_rearm_fail, g_net_line_overflow;
extern volatile uint32_t g_net_rx_noise, g_net_tx_fail, g_net_log_drops;
extern char g_net_firmware[96];

/* Printable ASCII only; quotes are escaped by this module for AT+MPUB. */
#define AIR780_MQTT_PAYLOAD_MAX   320U
#define AIR780_MQTT_DOWNLINK_MAX  64U

/* Classified result of one AT transaction or publish request. */
enum {
  AIR_RES_OK = 0,         /* OK, plus CONNECT OK / CONNACK OK / SUBACK / PUBACK where due */
  AIR_RES_ERROR,          /* ERROR */
  AIR_RES_CME_ERROR,      /* +CME ERROR: <n or text> */
  AIR_RES_TIMEOUT,        /* no final result (or no '>' prompt) in time */
  AIR_RES_MQTT_UNACKED,   /* OK, but CONNACK / SUBACK / PUBACK never arrived */
  AIR_RES_TCP_DOWN,       /* CONNECT FAIL, no CONNECT OK, or the link dropped */
  AIR_RES_UART_FAULT,     /* overrun/framing/noise or TX failure during the command */
  AIR_RES_MODEM_RESTART   /* RDY while the command was outstanding */
};

typedef struct
{
  uint32_t token;         /* caller's value from Air780_Mqtt_Publish */
  uint32_t outcome;       /* AIR_RES_* */
  uint32_t elapsed_ms;    /* request accepted -> outcome */
} Air780_PublishResult;

void Air780_Mqtt_Init(void);
void Air780_Mqtt_Poll(uint32_t now_ms);

/* 1 only while the MQTT session and downlink subscription are confirmed. */
uint32_t Air780_Mqtt_IsOnline(void);

/* Main loop only. HAL_OK: payload copied, exactly one result will follow
 * via TakePublishResult. HAL_BUSY: offline or a request/result is still
 * outstanding; nothing was taken. HAL_ERROR: empty, too long or non-printable. */
HAL_StatusTypeDef Air780_Mqtt_Publish(const char *payload, uint32_t token);
uint32_t Air780_Mqtt_TakePublishResult(Air780_PublishResult *result);

/* Next message received on CLOUD_TOPIC_DOWN (single line, length matching
 * the +MSUB length field; up to four are queued). Returns 1 and NUL-terminates. */
uint32_t Air780_Mqtt_TakeDownlink(char *payload, uint32_t capacity);
/* Exact /ack topic only, shared by sample_saved and final saved receipts.
 * Returns 1 for a dequeued message; too-small output
 * yields an empty string, never an apparently valid truncated receipt. */
uint32_t Air780_Mqtt_TakeLocationAck(char *out, uint32_t cap);

const char *Air780_Mqtt_ResultName(uint32_t outcome);

/* CH340 single-letter commands: h ? s q d r. Returns 0 for anything else. */
uint32_t Air780_Mqtt_CommandHandler(uint8_t byte);

/* Forward the application's sole HAL UART callbacks here (UART4 only).
 * They queue bytes / update counters only and never log. */
void Air780_Mqtt_RxCpltCallback(UART_HandleTypeDef *uart);
void Air780_Mqtt_TxCpltCallback(UART_HandleTypeDef *uart);
void Air780_Mqtt_ErrorCallback(UART_HandleTypeDef *uart);

#ifdef __cplusplus
}
#endif
#endif

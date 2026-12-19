/* Air780EG LTE + MQTT client on UART4, R8. PA0=TX, PA1=RX, 115200 8N1.
 * In an R8 build this is the only UART4 owner: the R7 echo engine is not
 * called, so its automatic CFUN=4, periodic AT and AT+R7ECHO never run.
 * One AT transaction at a time. UART interrupts only queue bytes; lines,
 * URCs, timeouts and state changes run in the main loop and never wait, so
 * RS485 and INA226 sampling continue while the network connects or fails.
 * No SIM PIN is ever submitted and no APN is written. Downlink text is only
 * handed to the report layer, which answers "ping" and controls nothing. */
#include "air780_mqtt.h"
#include "app_config.h"
#ifdef A3_R2_SITE
static const char r2_ca_certificate[]=R2_MQTT_CA_PEM;
#endif
#if CLOUD_G2_ENABLED
#include "gnss_g2.h"
#ifdef A3_R2_SITE
#define LOCATION_ACK_TOPIC CLOUD_TOPIC_ACK
#else
#define LOCATION_ACK_TOPIC "ws/test/" CLOUD_ID_SUFFIX "/ack"
#endif
#endif
#include "usart.h"
#include "usart1_test.h"
#include <stdio.h>
#include <string.h>

#define RX_QUEUE_SIZE        2048U
#define RX_LINE_SIZE         400U
#define TX_TEXT_SIZE         (AIR780_MQTT_PAYLOAD_MAX * 3U + 96U)
#define BOOT_DELAY_MS        5000U
#define COMMAND_GAP_MS       100U
#define RETRY_GAP_MS         1000U
#define QUERY_TIMEOUT_MS     3000U
#define CFUN_TIMEOUT_MS      15000U
#define MQTT_CMD_TIMEOUT_MS  5000U
#define CONNECT_WAIT_MS      40000U
#define CONNACK_WAIT_MS      15000U
#define SUBACK_WAIT_MS       15000U
/* Half a report slot, so a report whose PUBACK is lost gets one retry with
 * the same seq inside its slot (QoS 1: the receiver de-duplicates by seq). */
#define PUBACK_WAIT_MS       5000U
#define PROMPT_WAIT_MS       5000U
#define TX_TIMEOUT_MS        500U
#define SIM_RETRY_MS         2000U
#define SYNC_ATTEMPTS        15U
#define SIM_ATTEMPTS         10U
#define REGISTER_TIMEOUT_MS  120000U
#define REGISTER_POLL_MS     3000U
#define HEALTH_PERIOD_MS     30000U
#define HEALTH_RETRY_MS      5000U
#define HEALTH_FAIL_LIMIT    2U
#define PUBLISH_FAIL_LIMIT   3U
#define BACKOFF_FIRST_MS     10000U
#define BACKOFF_MAX_MS       40000U
/* R8S 2026-11-29: the module's MQTT stack wedged (CME 767 on every MQTT
 * command, CONNACK never reported although the server sent it) while TCP
 * and AT still worked. Two failed sessions in a row restart the module. */
#define SESSION_FAIL_LIMIT   2U
#define RESET_DELAY_MS       1000U
#define RESET_RDY_WAIT_MS    20000U
#define RESET_SETTLE_MS      2000U
#define UNKNOWN              99U
#define NO_CODE              0xFFFFU

enum { NET_BOOT = 0, NET_CONNECTING = 1, NET_ONLINE = 2, NET_BACKOFF = 3, NET_WAIT_RDY = 4 };
/* RESULT: waiting for OK/ERROR. ACK: OK seen, waiting for the TCP/MQTT
 * confirmation URC. PROMPT: AT+MPUBEX sent, waiting for '>'. */
enum { PH_IDLE = 0, PH_RESULT = 1, PH_ACK = 2, PH_PROMPT = 3 };
enum { ACK_NONE = 0, ACK_CONNECT = 1, ACK_CONNACK = 2, ACK_SUBACK = 3, ACK_PUBACK = 4 };
enum {
  S_SYNC = 0, S_ECHO_OFF, S_CMEE, S_IDENTITY, S_VERSION, S_MPUBEX_PROBE,
  S_RADIO_ON, S_RADIO_CHECK, S_SIM, S_CSQ, S_CEREG, S_CGATT,
  S_MQTT_CLOSE, S_TCP_CLOSE, S_MSGSET, S_MCONFIG, S_TCP_OPEN, S_SESSION,
  S_SUBSCRIBE, S_ONLINE, S_PUBLISH, S_HEALTH_CSQ, S_HEALTH_STATUS,
  S_TEST_DROP, S_MODEM_RESET,
#if CLOUD_G2_ENABLED
  S_SUB_ACK_TOPIC, S_G2_POWER_ON, S_G2_ENABLE_URC, S_G2_DISABLE_URC, S_G2_POWER_OFF,
  S_G2_QUERY_OFF,
#endif
#ifdef A3_R2_SITE
  S_TLS_CA_CREATE, S_TLS_CA_WRITE, S_TLS_CA, S_TLS_AUTH, S_TLS_ROOT, S_TLS_TIME, S_TLS_HOST,
#endif
  S_COUNT
};

static const char *const step_names[S_COUNT] = {
  "SYNC", "ECHO_OFF", "CMEE", "IDENTITY", "VERSION", "MPUBEX_PROBE",
  "RADIO_ON", "RADIO_CHECK", "SIM", "CSQ", "CEREG", "CGATT",
  "MQTT_CLOSE", "TCP_CLOSE", "MSGSET", "MCONFIG", "TCP_OPEN", "SESSION",
  "SUBSCRIBE", "ONLINE", "PUBLISH", "HEALTH_CSQ", "HEALTH_STATUS",
  "TEST_DROP", "MODEM_RESET",
#if CLOUD_G2_ENABLED
  "SUB_LOCATION_ACK", "G2_POWER_ON", "G2_ENABLE_URC", "G2_DISABLE_URC", "G2_POWER_OFF",
  "G2_QUERY_OFF",
#endif
#ifdef A3_R2_SITE
  "TLS_CA_CREATE", "TLS_CA_WRITE", "TLS_CA", "TLS_AUTH", "TLS_ROOT", "TLS_TIME", "TLS_HOST",
#endif
};

/* NULL entries are built at run time (account, keepalive, payload).
 * TEST_DROP closes TCP under a live session on purpose ('d' key).
 * MODEM_RESET is the official AT+RESET; the module answers OK, reboots and
 * prints RDY. */
static const char *const fixed_commands[S_COUNT] = {
  "AT", "ATE0", "AT+CMEE=2", "ATI", "AT+CGMR", "AT+MPUBEX=?",
  "AT+CFUN=1", "AT+CFUN?", "AT+CPIN?", "AT+CSQ", "AT+CEREG?", "AT+CGATT?",
  "AT+MDISCONNECT", "AT+MIPCLOSE", "AT+MQTTMSGSET=0", NULL,
#ifdef A3_R2_SITE
  "AT+SSLMIPSTART=\"" CLOUD_MQTT_HOST "\",\"" CLOUD_MQTT_PORT "\"", NULL,
#else
  "AT+MIPSTART=\"" CLOUD_MQTT_HOST "\",\"" CLOUD_MQTT_PORT "\"", NULL,
#endif
  "AT+MSUB=\"" CLOUD_TOPIC_DOWN "\",1", NULL, NULL, "AT+CSQ", "AT+MQTTSTATU",
  "AT+MIPCLOSE", "AT+RESET",
#if CLOUD_G2_ENABLED
  "AT+MSUB=\"" LOCATION_ACK_TOPIC "\",1", "AT+CGNSPWR=1", "AT+CGNSURC=5",
  "AT+CGNSURC=0", "AT+CGNSPWR=0", "AT+CGNSPWR?",
#endif
#ifdef A3_R2_SITE
  "AT+FSCREATE=\"" R2_MQTT_CA_FILE "\"",
  NULL, /* built with the exact certificate byte length */
  "AT+SSLCFG=\"cacert\",88,\"" R2_MQTT_CA_FILE "\"",
  "AT+SSLCFG=\"seclevel\",88,1",
  "AT+SSLCFG=\"verifymode\",88,0",
  "AT+SSLCFG=\"ignorelocaltime\",88,0",
  "AT+SSLCFG=\"hostname\",88,\"" CLOUD_MQTT_HOST "\"",
#endif
};

volatile uint32_t g_net_state, g_net_op, g_net_online, g_net_sessions;
volatile uint32_t g_net_retries, g_net_backoff_ms, g_net_csq, g_net_cereg_stat;
volatile uint32_t g_net_cgatt, g_net_cfun, g_net_sim_state, g_net_mqtt_state;
volatile uint32_t g_net_mpubex_supported, g_net_mpubex_used;
volatile uint32_t g_net_cmd_count, g_net_err_error, g_net_err_cme;
volatile uint32_t g_net_err_timeout, g_net_err_unacked, g_net_err_tcp;
volatile uint32_t g_net_err_uart, g_net_last_cme, g_net_modem_restarts, g_net_modem_resets;
volatile uint32_t g_net_link_lost, g_net_downlinks, g_net_downlink_drops;
volatile uint32_t g_net_pub_ok, g_net_pub_fail;
volatile uint32_t g_net_rx_count, g_net_rx_overflow, g_net_uart_errors;
volatile uint32_t g_net_last_uart_error, g_net_rx_rearm_fail, g_net_line_overflow;
volatile uint32_t g_net_rx_noise, g_net_tx_fail, g_net_log_drops;
char g_net_firmware[96];

/* One producer (UART4 IRQ), one consumer (main loop). */
static volatile uint8_t rx_queue[RX_QUEUE_SIZE];
static volatile uint32_t rx_head, rx_tail, tx_busy, rx_ready;
static uint8_t rx_byte;
/* tx_text is owned by HAL while tx_busy; it is rebuilt only when idle. */
static char tx_text[TX_TEXT_SIZE], rx_line[RX_LINE_SIZE];
static uint32_t line_length, discard_line, cmd_length, tx_started_at;
/* Control bytes in the current line were stored as '?'. A +MSUB line keeps
 * its byte count so the length field can still skip an embedded CR/LF. */
static uint32_t line_noise;
/* Current transaction. The confirmation URC (CONNECT OK, CONNACK OK, SUBACK,
 * PUBACK) must match the command's kind. CONNECT/CONNACK/SUBACK seen before
 * the command's own OK are remembered (ack_seen); PUBACK counts only after
 * the OK, so a late PUBACK of an earlier publish never confirms a new one. */
static uint32_t step, phase, ack_kind, ack_seen, info_value;
static uint32_t identity_seen, phase_at, phase_timeout, prompt_seen;
/* Set by CONNECT OK; cleared by any close, cleanup or restart. */
static uint32_t tcp_up;
static uint32_t uart_error_at_start, overflow_at_start, rearm_at_start;
/* Next scheduled step of the connect sequence or of an online check. Every
 * command also waits quiet_ms after the previous one ended: COMMAND_GAP_MS,
 * or RETRY_GAP_MS after a timeout so a late reply drains before the next. */
static uint32_t pending_step, pending_valid, pending_at, pending_delay;
static uint32_t quiet_from, quiet_ms;
static uint32_t sync_attempts, sim_attempts, backoff_ms;
static uint32_t reg_from, reg_last_stat;
static uint32_t health_from, health_failures, publish_failures;
/* modem_seen: AT answered once since MCU boot, so a later RDY is a restart.
 * Requests from keys or failed publishes are served between transactions. */
static uint32_t modem_seen, health_requested, drop_requested;
/* session_failures: failed MCONNECT attempts since the last session or
 * module boot. reset_wait: AT+RESET sent, its RDY not seen yet (that RDY is
 * expected and not counted as an unplanned restart). */
static uint32_t session_failures, reset_wait, reset_requested;
/* CLOSED arrived while AT+MPUBEX waited for '>': handled after that exchange. */
static uint32_t link_down_pending;
/* Last ERROR / +CME ERROR line, for SIM diagnosis with CMEE=2 text. */
static char err_text[64];
/* Bytes of a multi-line +MSUB payload still to discard (CR/LF inside). */
static uint32_t msub_skip;
/* Accepted payload; Publish refuses a new one until its result is taken. */
static char publish_payload[AIR780_MQTT_PAYLOAD_MAX + 1U];
static uint32_t publish_length, publish_token, publish_since;
static uint32_t publish_requested, publish_active, publish_mpubex;
/* Once a fixed-length exchange fails, use MPUB for the rest of this MCU boot. */
static uint32_t mpubex_blocked;
static Air780_PublishResult publish_result;
static uint32_t publish_result_pending;
/* Small FIFO, so a burst of pings is answered instead of dropped. */
#define DOWNLINK_SLOTS 4U
static char downlink[DOWNLINK_SLOTS][AIR780_MQTT_DOWNLINK_MAX];
static uint32_t downlink_head, downlink_count;
#if CLOUD_G2_ENABLED
/* Dedicated receipt FIFO. Never route plain /down payloads to this queue. */
static char receipts[DOWNLINK_SLOTS][AIR780_MQTT_DOWNLINK_MAX];
static uint32_t receipt_head, receipt_count;
/* Separate from info_value: only one clean +CGNSPWR: 0/1 followed by OK
 * may establish power state. A bare OK or the generic UNKNOWN is not off. */
static int query_power;
static uint32_t query_seen;

static uint32_t AfterIdentity(uint32_t now)
{
  unsigned cmd = G2_NextCommand(now);
  if (cmd == G2_POWER_ON) return S_G2_POWER_ON;
  if (cmd == G2_ENABLE_URC) return S_G2_ENABLE_URC;
  if (cmd == G2_DISABLE_URC) return S_G2_DISABLE_URC;
  if (cmd == G2_POWER_OFF) return S_G2_POWER_OFF;
  if (cmd == G2_QUERY_OFF) return S_G2_QUERY_OFF;
  return S_MPUBEX_PROBE;
}
#endif
/* A const object, not a macro test, so both publish paths stay compiled. */
static const uint32_t use_mpubex = CLOUD_USE_MPUBEX;

static void Finish(uint32_t outcome, const char *reason, uint32_t now);

static void Log(const char *text)
{
  if (USART1_Log(text) != HAL_OK) g_net_log_drops++;
}

static uint32_t Elapsed(uint32_t now, uint32_t then, uint32_t delay)
{
  uint32_t delta = now - then;
  /* A receive IRQ can be one tick newer than the caller's now sample. */
  return (delta < 0x80000000UL && delta >= delay) ? 1U : 0U;
}

static void ArmReceive(void)
{
  HAL_StatusTypeDef status;
  if (huart4.RxState == HAL_UART_STATE_READY)
  {
    status = HAL_UART_Receive_IT(&huart4, &rx_byte, 1U);
    if (status != HAL_OK)
    {
      g_net_rx_rearm_fail++;
      rx_ready = 0U;
      return;
    }
  }
  rx_ready = (huart4.RxState == HAL_UART_STATE_BUSY_RX) ? 1U : 0U;
}

static void Schedule(uint32_t which, uint32_t now, uint32_t delay)
{
  pending_step = which;
  pending_valid = 1U;
  pending_at = now;
  pending_delay = delay;
}

/* Continue with <which> once the quiet gap after this command has passed. */
static void Next(uint32_t which, uint32_t now)
{
  Schedule(which, now, 0U);
}

static const char *StateName(uint32_t state)
{
  static const char *const names[] = { "BOOT", "CONNECTING", "ONLINE", "BACKOFF", "WAIT_RDY" };
  return (state < sizeof(names) / sizeof(names[0])) ? names[state] : "?";
}

const char *Air780_Mqtt_ResultName(uint32_t outcome)
{
  static const char *const names[] = { "OK", "ERROR", "CME_ERROR", "TIMEOUT",
    "MQTT_UNACKED", "TCP_DOWN", "UART_FAULT", "MODEM_RESTART" };
  return (outcome < 8U) ? names[outcome] : "UNKNOWN";
}

/* One counter per failure class; restarts use g_net_modem_restarts. */
static void CountOutcome(uint32_t outcome)
{
  if (outcome == AIR_RES_ERROR) g_net_err_error++;
  else if (outcome == AIR_RES_CME_ERROR) g_net_err_cme++;
  else if (outcome == AIR_RES_TIMEOUT) g_net_err_timeout++;
  else if (outcome == AIR_RES_MQTT_UNACKED) g_net_err_unacked++;
  else if (outcome == AIR_RES_TCP_DOWN) g_net_err_tcp++;
  else if (outcome == AIR_RES_UART_FAULT) g_net_err_uart++;
}

/* "+NAME: a,b,..." field <index>. Also accepts "+NAME :a" as printed in the
 * official AT+MQTTSTATU table. Decimal digits only, at most nine. */
static uint32_t ParseField(const char *line, const char *prefix, uint32_t index, uint32_t *value)
{
  uint32_t n = 0U, digits = 0U;
  const char *p;
  size_t length = strlen(prefix);
  if (strncmp(line, prefix, length) != 0) return 0U;
  p = line + length;
  while (*p == ' ') p++;
  if (*p != ':') return 0U;
  p++;
  while (index > 0U)
  {
    p = strchr(p, ',');
    if (p == NULL) return 0U;
    p++;
    index--;
  }
  while (*p == ' ') p++;
  while (*p >= '0' && *p <= '9' && digits < 9U)
  {
    n = n * 10U + (uint32_t)(*p - '0');
    p++;
    digits++;
  }
  while (*p == ' ') p++;
  if (digits == 0U || (*p != '\0' && *p != ',')) return 0U;
  *value = n;
  return 1U;
}

static uint32_t UartFault(void)
{
  return (g_net_rx_overflow != overflow_at_start ||
          g_net_uart_errors != uart_error_at_start ||
          g_net_rx_rearm_fail != rearm_at_start) ? 1U : 0U;
}

/* Exactly one result per accepted request; Publish refuses while one waits. */
static void DeliverPublish(uint32_t outcome, uint32_t now)
{
  if (!publish_requested && !publish_active) return;
  publish_result.token = publish_token;
  publish_result.outcome = outcome;
  publish_result.elapsed_ms = now - publish_since;
  publish_result_pending = 1U;
  publish_requested = publish_active = 0U;
  if (outcome == AIR_RES_OK) g_net_pub_ok++;
  else g_net_pub_fail++;
}

/* Leave the session (or abandon this attempt) and repeat the full sequence
 * after the back-off: 10, 20, 40, 40 ... s. Callers count the failure class;
 * outcome AIR_RES_OK marks a deliberate or SIM-state stop, not an AT error. */
static void Offline(const char *kind, const char *reason, uint32_t outcome, uint32_t now)
{
  static char text[320];
  uint32_t delay;
  if (g_net_state == NET_ONLINE) g_net_link_lost++;
  else g_net_retries++;
  phase = PH_IDLE;
  DeliverPublish((outcome == AIR_RES_OK) ? AIR_RES_TCP_DOWN : outcome, now);
  g_net_online = 0U;
  g_net_mqtt_state = 0U;
  tcp_up = health_requested = drop_requested = link_down_pending = 0U;
  g_net_state = NET_BACKOFF;
  g_net_backoff_ms = backoff_ms;
  sync_attempts = 0U;
  if ((step == S_SESSION || step == S_SUBSCRIBE
#if CLOUD_G2_ENABLED
       || step == S_SUB_ACK_TOPIC
#endif
      ) && ++session_failures >= SESSION_FAIL_LIMIT)
    reset_requested = 1U;
  /* The reboot itself spaces the next server attempt; no back-off before it. */
  delay = reset_requested ? RESET_DELAY_MS : backoff_ms;
  g_net_backoff_ms = delay;
  Schedule(reset_requested ? S_MODEM_RESET : S_SYNC, now, delay);
  snprintf(text, sizeof(text), "[NET][%s] step=%s%s%s reason=%s; full reconnect in %lus%s\r\n",
           kind, step_names[step], (outcome == AIR_RES_OK) ? "" : " result=",
           (outcome == AIR_RES_OK) ? "" : Air780_Mqtt_ResultName(outcome), reason,
           (unsigned long)(delay / 1000U),
           reset_requested ? " after AT+RESET (MQTT stack suspected stuck)" : "");
  Log(text);
  backoff_ms = (backoff_ms >= BACKOFF_MAX_MS / 2U) ? BACKOFF_MAX_MS : backoff_ms * 2U;
}

static void GoOnline(uint32_t now)
{
  static char text[224];
  g_net_state = NET_ONLINE;
  g_net_online = 1U;
  g_net_mqtt_state = 1U;
  g_net_sessions++;
  backoff_ms = BACKOFF_FIRST_MS;
  g_net_backoff_ms = 0U;
  health_failures = publish_failures = session_failures = 0U;
  health_from = now;
  step = S_ONLINE;
  g_net_op = S_ONLINE;
  snprintf(text, sizeof(text), "[NET][ONLINE] session=%lu CONNACK+SUBACK OK csq=%lu cereg=%lu up=%s down=%s\r\n",
           (unsigned long)g_net_sessions, (unsigned long)g_net_csq,
           (unsigned long)g_net_cereg_stat, CLOUD_TOPIC_UP, CLOUD_TOPIC_DOWN);
  Log(text);
}

/* Single link, or the documented MQTT link 7 when CIPMUX is enabled. */
static uint32_t SocketResult(const char *line, const char *result)
{
  if (strncmp(line, "7,", 2U) == 0)
  {
    line += 2;
    while (*line == ' ') line++;
  }
  return strcmp(line, result) == 0;
}

static uint32_t AckFor(uint32_t which)
{
  if (which == S_TCP_OPEN) return ACK_CONNECT;
  if (which == S_SESSION) return ACK_CONNACK;
  if (which == S_SUBSCRIBE) return ACK_SUBACK;
#if CLOUD_G2_ENABLED
  if (which == S_SUB_ACK_TOPIC) return ACK_SUBACK;
#endif
  if (which == S_PUBLISH) return ACK_PUBACK;
  return ACK_NONE;
}

static uint32_t AckTimeout(uint32_t kind)
{
  if (kind == ACK_CONNECT) return CONNECT_WAIT_MS;
  if (kind == ACK_CONNACK) return CONNACK_WAIT_MS;
  if (kind == ACK_SUBACK) return SUBACK_WAIT_MS;
  return PUBACK_WAIT_MS;
}

static uint32_t ResultTimeout(uint32_t which)
{
  if (which == S_RADIO_ON) return CFUN_TIMEOUT_MS;
  if (which == S_MPUBEX_PROBE || (which >= S_MQTT_CLOSE && which != S_HEALTH_CSQ))
    return MQTT_CMD_TIMEOUT_MS;
  return QUERY_TIMEOUT_MS;
}

/* "CONNECT OK" (also "0, CONNECT OK"), "ALREADY CONNECT", "CONNACK OK",
 * "SUBACK", "PUBACK". Anything else is not an acknowledgement. */
static uint32_t AckKind(const char *line)
{
  if (SocketResult(line, "CONNECT OK")) return ACK_CONNECT;
  if (strcmp(line, "CONNACK OK") == 0) return ACK_CONNACK;
  if (strcmp(line, "SUBACK") == 0) return ACK_SUBACK;
  if (strcmp(line, "PUBACK") == 0) return ACK_PUBACK;
  return ACK_NONE;
}

/* AT+MPUB message rule from the official MPUB page: an embedded quote is
 * sent as the three bytes \22 and a backslash as \5C. The payload is already
 * restricted to printable ASCII, so CR/LF never occur. */
static uint32_t BuildPublish(void)
{
  uint32_t i, n;
  int head;
  char c;
  if (publish_mpubex)
  {
    head = snprintf(tx_text, sizeof(tx_text), "AT+MPUBEX=\"%s\",1,0,%lu",
                    CLOUD_TOPIC_UP, (unsigned long)publish_length);
    return (head > 0 && (uint32_t)head + 3U <= sizeof(tx_text)) ? (uint32_t)head : 0U;
  }
  head = snprintf(tx_text, sizeof(tx_text), "AT+MPUB=\"%s\",1,0,\"", CLOUD_TOPIC_UP);
  if (head <= 0) return 0U;
  n = (uint32_t)head;
  for (i = 0U; i < publish_length; i++)
  {
    /* Worst case still leaves room for the closing quote, CR, LF and NUL. */
    if (n + 7U > sizeof(tx_text)) return 0U;
    c = publish_payload[i];
    if (c == '"' || c == '\\')
    {
      tx_text[n++] = '\\';
      tx_text[n++] = (char)((c == '"') ? '2' : '5');
      tx_text[n++] = (char)((c == '"') ? '2' : 'C');
    }
    else tx_text[n++] = c;
  }
  tx_text[n++] = '"';
  tx_text[n] = '\0';
  return n;
}

/* Text of one step without CR/LF; 0 if it cannot be built. */
static uint32_t BuildCommand(uint32_t which)
{
  int n;
  if (which == S_PUBLISH) return BuildPublish();
#ifdef A3_R2_SITE
  if (which == S_TLS_CA_WRITE)
    n=snprintf(tx_text,sizeof(tx_text),"AT+FSWRITE=\"%s\",0,%lu,15",
               R2_MQTT_CA_FILE,(unsigned long)(sizeof(r2_ca_certificate)-1U));
  else
#endif
  if (which == S_MCONFIG)
    n = snprintf(tx_text, sizeof(tx_text), "AT+MCONFIG=\"%s\",\"%s\",\"%s\"",
                 CLOUD_CLIENT_ID, CLOUD_MQTT_USER, CLOUD_MQTT_PASSWORD);
  else if (which == S_SESSION)
    n = snprintf(tx_text, sizeof(tx_text), "AT+MCONNECT=1,%lu",
                 (unsigned long)CLOUD_MQTT_KEEPALIVE_S);
  else if (which < S_COUNT && fixed_commands[which] != NULL)
    n = snprintf(tx_text, sizeof(tx_text), "%s", fixed_commands[which]);
  else return 0U;
  return (n > 0 && (uint32_t)n + 3U <= sizeof(tx_text)) ? (uint32_t)n : 0U;
}

static void LogCommand(void)
{
  static char text[TX_TEXT_SIZE + 24U];
#ifdef A3_R2_SITE
  if (step==S_TLS_CA_CREATE || step==S_TLS_CA_WRITE)
    snprintf(text,sizeof(text),"[TLS] CA provisioning command step=%s bytes=%lu\\r\\n",
             step_names[step],(unsigned long)(sizeof(r2_ca_certificate)-1U));
  else
#endif
  /* The password is never written to the CH340 log. */
  if (step == S_MCONFIG)
    snprintf(text, sizeof(text), "[NET][TX] AT+MCONFIG=\"%s\",\"%s\",\"***\"\r\n",
             CLOUD_CLIENT_ID, CLOUD_MQTT_USER);
#if CLOUD_G2_ENABLED
  else if (step == S_PUBLISH && strstr(publish_payload, "\"type\":\"location") != NULL)
    snprintf(text, sizeof(text), "[NET][TX] AT+%s (GNSS payload omitted, %lu bytes)\r\n",
             publish_mpubex ? "MPUBEX" : "MPUB", (unsigned long)publish_length);
#endif
  else
    snprintf(text, sizeof(text), "[NET][TX] %s\r\n", tx_text);
  Log(text);
}

static uint32_t Transmit(char *data, uint32_t length, uint32_t now)
{
  HAL_StatusTypeDef status;
  tx_busy = 1U;
  tx_started_at = now;
  status = HAL_UART_Transmit_IT(&huart4, (uint8_t *)data, (uint16_t)length);
  if (status != HAL_OK)
  {
    tx_busy = 0U;
    g_net_tx_fail++;
    return 0U;
  }
  return 1U;
}

static void StartStep(uint32_t which, uint32_t now)
{
  pending_valid = 0U;
  step = which;
  g_net_op = which;
  if (which == S_SYNC)
  {
    sync_attempts++;
    if (g_net_state != NET_ONLINE) g_net_state = NET_CONNECTING;
    if (reset_wait)
    {
      reset_wait = 0U;
      Log("[NET][RESET] no RDY within 20s after AT+RESET; trying AT anyway\r\n");
    }
  }
  ack_kind = AckFor(which);
  ack_seen = identity_seen = prompt_seen = 0U;
  info_value = UNKNOWN;
#if CLOUD_G2_ENABLED
  query_power = -1;
  query_seen = 0U;
#endif
  err_text[0] = '\0';
  cmd_length = 0U;
  if (g_air_uart_init_status != (uint32_t)HAL_OK)
  {
    Finish(AIR_RES_UART_FAULT, "UART4 init failed", now);
    return;
  }
  ArmReceive();
  if (!rx_ready)
  {
    Finish(AIR_RES_UART_FAULT, "UART4 receive not armed", now);
    return;
  }
  cmd_length = BuildCommand(which);
  if (cmd_length == 0U)
  {
    Finish(AIR_RES_ERROR, "command text too long", now);
    return;
  }
  LogCommand();
  tx_text[cmd_length] = '\r';
  tx_text[cmd_length + 1U] = '\n';
  tx_text[cmd_length + 2U] = '\0';
  uart_error_at_start = g_net_uart_errors;
  overflow_at_start = g_net_rx_overflow;
  rearm_at_start = g_net_rx_rearm_fail;
  phase = ((which == S_PUBLISH && publish_mpubex)
#ifdef A3_R2_SITE
           || which == S_TLS_CA_WRITE
#endif
          ) ? PH_PROMPT : PH_RESULT;
  phase_at = now;
  phase_timeout = (phase == PH_PROMPT) ? PROMPT_WAIT_MS : ResultTimeout(which);
  g_net_cmd_count++;
  /* Before a '>' data prompt only CR ends the line (V.250 S3): a trailing LF
   * could be taken as the first byte of the fixed-length payload. */
  if (!Transmit(tx_text, (phase == PH_PROMPT) ? cmd_length + 1U : cmd_length + 2U, now))
    Finish(AIR_RES_UART_FAULT, "UART4 transmit start", now);
}

/* +MSUB: "<topic>",<len>[ byte],<payload> as in the official MQTT example.
 * The MSUB table prints a full-width colon and no quotes, so those forms are
 * accepted too. Returns the payload offset, or 0 when not recognised. */
static uint32_t MsubHeader(const char *line, const char **topic,
                           uint32_t *topic_length, uint32_t *declared)
{
  const char *p = line + 5, *end;
  uint32_t n = 0U, digits = 0U;
  if (strncmp(line, "+MSUB", 5U) != 0) return 0U;
  while (*p == ' ') p++;
  if (*p == ':') p++;
  else if ((uint8_t)p[0] == 0xEFU && (uint8_t)p[1] == 0xBCU && (uint8_t)p[2] == 0x9AU) p += 3;
  else return 0U;
  while (*p == ' ') p++;
  if (*p == '"')
  {
    end = strchr(p + 1, '"');
    if (end == NULL) return 0U;
    *topic = p + 1;
    *topic_length = (uint32_t)(end - (p + 1));
    p = end + 1;
  }
  else
  {
    end = strchr(p, ',');
    if (end == NULL || end == p) return 0U;
    *topic = p;
    *topic_length = (uint32_t)(end - p);
    p = end;
  }
  if (*p++ != ',') return 0U;
  while (*p == ' ') p++;
  while (*p >= '0' && *p <= '9' && digits < 5U)
  {
    n = n * 10U + (uint32_t)(*p - '0');
    p++;
    digits++;
  }
  if (digits == 0U) return 0U;
  /* 4100 is the module's MQTT message limit; a larger count is not a length
   * this parser trusts for skipping bytes. */
  if (n > 4100U) return 0U;
  while (*p == ' ') p++;
  if (strncmp(p, "byte", 4U) == 0) p += 4;
  if (*p++ != ',') return 0U;
  *declared = n;
  return (uint32_t)(p - line);
}

/* Queues one single-line message on the downlink topic. A payload holding
 * CR/LF is skipped byte-exactly by its length field, so none of it can later
 * be read as an AT result such as OK. */
static void Downlink(const char *line, uint32_t length)
{
  static char text[96];
  const char *topic = NULL, *reason = NULL;
  char (*queue)[AIR780_MQTT_DOWNLINK_MAX] = downlink;
  uint32_t *head = &downlink_head, *count = &downlink_count;
  uint32_t topic_length = 0U, declared = 0U, offset, payload_length = 0U, slot;
  offset = MsubHeader(line, &topic, &topic_length, &declared);
  if (offset == 0U) reason = "unrecognised +MSUB format";
  else
  {
    payload_length = length - offset;
    /* Tolerate a quoted payload whose quotes are not counted in <len>. */
    if (payload_length == declared + 2U && line[offset] == '"' && line[length - 1U] == '"')
    {
      offset++;
      payload_length = declared;
    }
    if (payload_length < declared)
    {
      /* The terminator that ended this line was itself a payload byte. */
      msub_skip = declared - payload_length - 1U;
      reason = "payload contains CR/LF";
    }
    else if (payload_length > declared) reason = "length field mismatch";
    else if (line_noise) reason = "payload contains control bytes";
    else
    {
#if CLOUD_G2_ENABLED
      if (topic_length == sizeof(LOCATION_ACK_TOPIC) - 1U &&
          memcmp(topic, LOCATION_ACK_TOPIC, topic_length) == 0)
      {
        queue = receipts;
        head = &receipt_head;
        count = &receipt_count;
      }
      else
#endif
      if (topic_length != sizeof(CLOUD_TOPIC_DOWN) - 1U ||
          memcmp(topic, CLOUD_TOPIC_DOWN, topic_length) != 0) reason = "unexpected topic";
      if (payload_length == 0U) reason = "empty payload";
      else if (payload_length >= AIR780_MQTT_DOWNLINK_MAX) reason = "payload too long";
      else if (*count >= DOWNLINK_SLOTS) reason = "queue full";
    }
  }
  if (reason != NULL)
  {
    g_net_downlink_drops++;
    snprintf(text, sizeof(text), "[NET][DOWN] dropped: %s\r\n", reason);
    Log(text);
    return;
  }
  slot = (*head + *count) % DOWNLINK_SLOTS;
  memcpy(queue[slot], line + offset, payload_length);
  queue[slot][payload_length] = '\0';
  (*count)++;
  g_net_downlinks++;
}

/* rx_line holds the first RX_LINE_SIZE-1 bytes of a longer line. For an
 * oversized +MSUB the remaining payload is skipped by its length field. */
static void LongLine(void)
{
  const char *topic = NULL;
  uint32_t topic_length = 0U, declared = 0U, offset, consumed;
  rx_line[line_length] = '\0';
  g_net_line_overflow++;
#if CLOUD_G2_ENABLED
  if (step == S_G2_QUERY_OFF && phase == PH_RESULT && strncmp(rx_line, "+CGNSPWR", 8U) == 0)
  {
    query_seen = 1U;
    query_power = -1;
  }
  if (strncmp(rx_line, "+UGNSINF:", 9U) == 0 || strncmp(rx_line, "+CGNSINF:", 9U) == 0)
    G2_Observe(""); /* an oversized observation interrupts the valid run */
#endif
  offset = MsubHeader(rx_line, &topic, &topic_length, &declared);
  if (offset != 0U)
  {
    consumed = line_length - offset + 1U; /* +1: the byte that did not fit */
    if (declared > consumed) msub_skip = declared - consumed;
    g_net_downlink_drops++;
    Log("[NET][DOWN] dropped: payload longer than the UART line buffer\r\n");
  }
  else Log("[NET][RX] over-long line discarded\r\n");
}

/* The TCP connection or PDP context was closed by the network or server.
 * Ignored while no link is up or while this firmware is closing it. */
static void LinkDown(uint32_t now)
{
  if (!tcp_up || step == S_MQTT_CLOSE || step == S_TCP_CLOSE || step == S_TEST_DROP) return;
  if (phase == PH_PROMPT)
  {
    /* The module may still expect the announced AT+MPUBEX bytes; finish that
     * exchange first so the next command is not consumed as payload. */
    link_down_pending = 1U;
    return;
  }
#if CLOUD_G2_ENABLED
  /* Offline() abandons the active transaction without calling Finish(). A
   * socket close cannot confirm GNSS power; charge this issued shutdown step
   * to the same retry budget, then resume through AfterIdentity on reconnect. */
  if (phase != PH_IDLE && (step == S_G2_POWER_OFF || step == S_G2_QUERY_OFF ||
                           step == S_G2_DISABLE_URC))
    Finish(AIR_RES_TCP_DOWN, "link closed before shutdown result", now);
  else
#endif
  CountOutcome(AIR_RES_TCP_DOWN);
  Offline("LINK", "TCP/PDP closed by network or server", AIR_RES_TCP_DOWN, now);
}

/* The RDY that follows our own AT+RESET: start from AT once it has settled. */
static void ResetDone(uint32_t now)
{
  reset_wait = 0U;
  session_failures = 0U;
  sync_attempts = 0U;
  Log("[NET][RESET] module rebooted after AT+RESET (RDY); reconnecting\r\n");
  Schedule(S_SYNC, now, RESET_SETTLE_MS);
}

static void ModemRestart(uint32_t now)
{
  /* Before the first AT answer, RDY is just the module finishing its boot. */
  if (!modem_seen) return;
#if CLOUD_G2_ENABLED
  G2_ModemRestart();
#endif
  if (tx_busy)
  {
    (void)HAL_UART_AbortTransmit(&huart4);
    tx_busy = 0U;
  }
  /* Our own AT+RESET, also when its OK was lost before the reboot. */
  if (reset_wait || (step == S_MODEM_RESET && phase != PH_IDLE))
  {
    if (!reset_wait)
    {
      reset_requested = 0U;
      g_net_modem_resets++;
    }
    phase = PH_IDLE;
    quiet_from = now;
    quiet_ms = COMMAND_GAP_MS;
    ResetDone(now);
    return;
  }
  g_net_modem_restarts++;
  session_failures = 0U;
  if (reset_requested && pending_valid && pending_step == S_MODEM_RESET)
  {
    /* It rebooted by itself: the planned reset is no longer needed. */
    reset_requested = 0U;
    pending_step = S_SYNC;
  }
  if (g_net_state == NET_BACKOFF)
  {
    /* The scheduled full reconnect already starts from AT. */
    Log("[NET][RESTART] module printed RDY during back-off; scheduled reconnect covers it\r\n");
    return;
  }
  Offline("RESTART", "module printed RDY: it rebooted (check 5V/VBAT under TX load)",
          AIR_RES_MODEM_RESTART, now);
}

/* 1 READY, 2 not inserted, 3 PIN/PUK required, 4 other. */
static uint32_t CpinState(const char *text)
{
  while (*text == ' ') text++;
  if (strcmp(text, "READY") == 0) return 1U;
  if (strcmp(text, "NOT INSERTED") == 0) return 2U;
  if (strstr(text, "PIN") != NULL || strstr(text, "PUK") != NULL) return 3U;
  return 4U;
}

/* Information lines that belong to the current command. */
static void Info(const char *line)
{
  uint32_t value;
  if (step == S_IDENTITY)
  {
    if (strstr(line, "AirM2M") != NULL || strstr(line, "Air780") != NULL) identity_seen = 1U;
  }
  else if (step == S_VERSION)
  {
    if ((strncmp(line, "+CGMR:", 6U) == 0 || strncmp(line, "Air", 3U) == 0) &&
        strstr(line, "780EG") != NULL && strstr(line, "_AT") != NULL)
    {
      identity_seen = 1U;
      snprintf(g_net_firmware, sizeof(g_net_firmware), "%s", line);
    }
  }
#if CLOUD_G2_ENABLED
  else if (step == S_G2_QUERY_OFF && strncmp(line, "+CGNSPWR", 8U) == 0)
  {
    int state = -1;
    if (!query_seen && !line_noise && line[8] == ':')
    {
      const char *p = line + 9;
      while (*p == ' ') p++;
      if ((*p == '0' || *p == '1') && p[1] == '\0') state = *p - '0';
    }
    query_power = state; /* duplicate/contradictory responses also fail closed */
    query_seen = 1U;
  }
#endif
  else if (step == S_RADIO_CHECK)
  {
    if (ParseField(line, "+CFUN", 0U, &value)) info_value = g_net_cfun = value;
  }
  else if (step == S_SIM)
  {
    if (strncmp(line, "+CPIN:", 6U) == 0) info_value = CpinState(line + 6);
  }
  else if (step == S_CSQ || step == S_HEALTH_CSQ)
  {
    if (ParseField(line, "+CSQ", 0U, &value)) g_net_csq = value;
  }
  else if (step == S_CEREG)
  {
    /* Query answer is +CEREG: <n>,<stat>; the registration state is <stat>. */
    if (ParseField(line, "+CEREG", 1U, &value)) info_value = g_net_cereg_stat = value;
  }
  else if (step == S_CGATT)
  {
    if (ParseField(line, "+CGATT", 0U, &value)) info_value = g_net_cgatt = value;
  }
  else if (step == S_HEALTH_STATUS)
  {
    if (ParseField(line, "+MQTTSTATU", 0U, &value)) info_value = g_net_mqtt_state = value;
  }
}

static void ResultOk(uint32_t now)
{
  if (step == S_IDENTITY && !identity_seen)
  {
    Finish(AIR_RES_ERROR, "ATI text has no AirM2M/Air780 identity", now);
    return;
  }
  /* For MIPSTART, MCONNECT, MSUB and MPUB the OK only means accepted. */
  if (ack_kind != ACK_NONE && !ack_seen)
  {
    phase = PH_ACK;
    phase_at = now;
    phase_timeout = AckTimeout(ack_kind);
    return;
  }
  Finish(AIR_RES_OK, "OK", now);
}

static void HandleLine(const char *line, uint32_t length, uint32_t now)
{
  static char text[RX_LINE_SIZE + 16U];
  uint32_t kind, value;
  /* GNSS lines are independent URCs, never responses to the pending AT
   * command (including when awaiting an MQTT confirmation or data prompt). */
#if CLOUD_G2_ENABLED
  if (strncmp(line, "+UGNSINF:", 9U) == 0 || strncmp(line, "+CGNSINF:", 9U) == 0)
  {
    G2_Observe(line_noise ? "" : line + 9);
    return;
  }
#endif
  /* An echoed MCONFIG line would carry the password. */
  if (strncmp(line, "AT+MCONFIG", 10U) == 0) Log("[NET][RX] AT+MCONFIG=... (echo, password masked)\r\n");
#if CLOUD_G2_ENABLED
  else if (strncmp(line, "AT+MPUB", 7U) == 0 ||
           (line[0] == '{' && strstr(line, "\"type\":\"location") != NULL))
    Log("[NET][RX] publish echo (payload omitted)\r\n");
#endif
  else
  {
    snprintf(text, sizeof(text), "[NET][RX] %s\r\n", line);
    Log(text);
  }
  if (strcmp(line, "RDY") == 0) { ModemRestart(now); return; }
  if (strncmp(line, "+MSUB", 5U) == 0) { Downlink(line, length); return; }
  if (SocketResult(line, "CLOSED") || strcmp(line, "+PDP: DEACT") == 0 ||
      (strncmp(line, "+CGEV:", 6U) == 0 && strstr(line, "PDN DEACT") != NULL))
  { LinkDown(now); return; }
  if (phase == PH_IDLE) return;
  if (UartFault()) { Finish(AIR_RES_UART_FAULT, "RX overflow/UART error", now); return; }
  if (step == S_TCP_OPEN && (SocketResult(line, "CONNECT FAIL") || SocketResult(line, "ALREADY CONNECT")))
  {
    Finish(AIR_RES_TCP_DOWN, "CONNECT FAIL", now);
    return;
  }
  if (step == S_SESSION && strncmp(line, "CONNACK", 7U) == 0 && strcmp(line, "CONNACK OK") != 0)
  {
    Finish(AIR_RES_MQTT_UNACKED, line, now);
    return;
  }
  kind = AckKind(line);
  if (kind != ACK_NONE)
  {
    if (kind != ack_kind) return; /* a late answer to another command */
    if (phase == PH_ACK) Finish(AIR_RES_OK, line, now);
    else if (kind != ACK_PUBACK) ack_seen = 1U;
    return;
  }
  if (strcmp(line, "ERROR") == 0 || strncmp(line, "+CME ERROR", 10U) == 0 ||
      strncmp(line, "+CMS ERROR", 10U) == 0)
  {
    snprintf(err_text, sizeof(err_text), "%s", line);
    value = NO_CODE;
    if (line[0] == '+')
    {
      (void)ParseField(line, "+CME ERROR", 0U, &value);
      (void)ParseField(line, "+CMS ERROR", 0U, &value);
      g_net_last_cme = value;
    }
    /* After OK, the official MCONNECT failure report is a bare ERROR. */
    if (phase == PH_ACK)
      Finish((step == S_TCP_OPEN) ? AIR_RES_TCP_DOWN : AIR_RES_MQTT_UNACKED, line, now);
    else Finish((line[0] == '+') ? AIR_RES_CME_ERROR : AIR_RES_ERROR, line, now);
    return;
  }
  if (phase != PH_RESULT) return;
  if (strcmp(line, "OK") == 0) { ResultOk(now); return; }
  Info(line);
}

static uint32_t Answered(uint32_t outcome)
{
  return (outcome == AIR_RES_OK || outcome == AIR_RES_ERROR ||
          outcome == AIR_RES_CME_ERROR) ? 1U : 0U;
}

static void LogResult(const char *tag, uint32_t outcome, const char *detail)
{
  static char text[224];
  snprintf(text, sizeof(text), "[NET][%s] step=%s result=%s detail=%s\r\n",
           tag, step_names[step], Air780_Mqtt_ResultName(outcome), detail);
  Log(text);
}

/* A failed connect step abandons this attempt; the back-off restarts it. */
static void Fatal(uint32_t outcome, const char *detail, const char *hint, uint32_t now)
{
  LogResult("FAIL", outcome, detail);
  Offline("RETRY", hint, outcome, now);
}

static void Require(uint32_t outcome, const char *detail, uint32_t next,
                    const char *hint, uint32_t now)
{
  if (outcome == AIR_RES_OK) Next(next, now);
  else Fatal(outcome, detail, hint, now);
}

/* Optional settings and diagnostics: a module ERROR is noted, not fatal. */
static void Tolerate(uint32_t outcome, const char *detail, uint32_t next, uint32_t now)
{
  if (!Answered(outcome))
  {
    Fatal(outcome, detail, "module stopped answering", now);
    return;
  }
  if (outcome != AIR_RES_OK) LogResult("NOTE", outcome, detail);
  Next(next, now);
}

static const char *RegName(uint32_t stat)
{
  static const char *const names[] = { "not searching", "registered home",
    "searching", "denied", "unknown", "registered roaming" };
  return (stat < 6U) ? names[stat] : "no answer";
}

/* CEREG/CGATT not ready yet: poll CSQ, CEREG?, CGATT? until the deadline. */
static void RegisterWait(uint32_t now)
{
  static char text[160];
  if (Elapsed(now, reg_from, REGISTER_TIMEOUT_MS))
  {
    Offline("REG", "not registered/attached in 120s: check CFUN=1, LTE antenna, coverage, SIM data/APN",
            AIR_RES_OK, now);
    return;
  }
  if (g_net_cereg_stat != reg_last_stat)
  {
    reg_last_stat = g_net_cereg_stat;
    snprintf(text, sizeof(text), "[NET][REG] waiting: cereg_stat=%lu (%s) cgatt=%lu csq=%lu after %lus\r\n",
             (unsigned long)g_net_cereg_stat, RegName(g_net_cereg_stat),
             (unsigned long)g_net_cgatt, (unsigned long)g_net_csq,
             (unsigned long)((now - reg_from) / 1000U));
    Log(text);
  }
  Schedule(S_CSQ, now, REGISTER_POLL_MS);
}

/* 2 not inserted, 3 PIN/PUK required, 4 other (busy, failure ...).
 * Numeric codes per 3GPP 27.007: 10 not inserted, 11 PIN, 12 PUK. */
static uint32_t SimFromError(void)
{
  uint32_t code = NO_CODE;
  (void)ParseField(err_text, "+CME ERROR", 0U, &code);
  if (code == 10U || strstr(err_text, "not inserted") != NULL ||
      strstr(err_text, "NOT INSERTED") != NULL) return 2U;
  if (code == 11U || code == 12U ||
      strstr(err_text, "PIN") != NULL || strstr(err_text, "PUK") != NULL) return 3U;
  return 4U;
}

static void SimResult(uint32_t outcome, const char *detail, uint32_t now)
{
  uint32_t state;
  if (!Answered(outcome))
  {
    Fatal(outcome, detail, "AT+CPIN? not answered", now);
    return;
  }
  state = (outcome == AIR_RES_OK) ? info_value : SimFromError();
  if (state == UNKNOWN) state = 4U;
  g_net_sim_state = state;
  if (state == 1U)
  {
    sim_attempts = 0U;
    reg_from = now;
    reg_last_stat = UNKNOWN;
    Next(S_CSQ, now);
    return;
  }
  if (state == 3U)
  {
    sim_attempts = 0U;
    Offline("SIM", "SIM PIN/PUK required: this firmware never enters a PIN, disable it in a phone",
            AIR_RES_OK, now);
    return;
  }
  if (++sim_attempts < SIM_ATTEMPTS)
  {
    LogResult("WAIT", outcome, detail);
    Schedule(S_SIM, now, SIM_RETRY_MS);
    return;
  }
  sim_attempts = 0U;
  Offline("SIM", (state == 2U) ? "SIM not inserted (insert the NanoSIM with power off)" :
          "SIM not ready", AIR_RES_OK, now);
}

static void Registered(uint32_t now)
{
  static char text[128];
  snprintf(text, sizeof(text), "[NET][REG] %s, attached, csq=%lu, after %lus\r\n",
           RegName(g_net_cereg_stat), (unsigned long)g_net_csq,
           (unsigned long)((now - reg_from) / 1000U));
  Log(text);
  Next(S_MQTT_CLOSE, now);
}

static void PublishDone(uint32_t outcome, const char *detail, uint32_t now)
{
  uint32_t broken;
  if (outcome == AIR_RES_OK)
  {
    publish_failures = 0U;
    DeliverPublish(AIR_RES_OK, now);
    return;
  }
  LogResult("PUB", outcome, detail);
  DeliverPublish(outcome, now);
  /* An MPUBEX exchange cut off by a timeout or UART fault may leave the
   * module counting payload bytes. One refused before '>' on a live link
   * means the command is unsupported; a refusal caused by CLOSED does not. */
  broken = (outcome == AIR_RES_TIMEOUT || outcome == AIR_RES_UART_FAULT) ? 1U : 0U;
  if (publish_mpubex && (broken || (!prompt_seen && !link_down_pending)))
  {
    g_net_mpubex_supported = 0U;
    mpubex_blocked = 1U;
    Log("[NET][NOTE] AT+MPUBEX exchange failed; later publishes use AT+MPUB\r\n");
    if (broken)
    {
      /* The module may still be waiting for an exact byte count. Only a
       * modem restart gives us an unambiguous command boundary again. */
      g_net_link_lost++;
      g_net_online = g_net_mqtt_state = tcp_up = 0U;
      pending_valid = health_requested = drop_requested = link_down_pending = 0U;
      g_net_state = NET_WAIT_RDY;
      Log("[NET][WAIT_RDY] MPUBEX data mode uncertain. Restart the modem; acquisition continues.\r\n");
      return;
    }
  }
  if (++publish_failures >= PUBLISH_FAIL_LIMIT)
    Offline("RETRY", "3 consecutive publish failures", outcome, now);
  else health_requested = 1U;
}

/* AT+MQTTSTATU decides whether the session still exists. */
static void HealthDone(uint32_t outcome, const char *detail, uint32_t now)
{
  health_from = now;
  if (outcome == AIR_RES_OK && info_value == 1U)
  {
    health_failures = 0U;
    return;
  }
  if (outcome == AIR_RES_OK && info_value != UNKNOWN)
  {
    Offline("RETRY", "AT+MQTTSTATU reports the MQTT session is not connected", AIR_RES_OK, now);
    return;
  }
  if (Answered(outcome))
  {
    /* Rejected or no state line: PUBACK, CLOSED and the next check decide. */
    LogResult("NOTE", outcome, detail);
    return;
  }
  LogResult("HEALTH", outcome, detail);
  if (++health_failures >= HEALTH_FAIL_LIMIT)
  {
    Offline("RETRY", "module did not answer two session checks", outcome, now);
    return;
  }
  /* Repeat the check soon instead of after the full period. */
  health_from = now - (HEALTH_PERIOD_MS - HEALTH_RETRY_MS);
}

/* Single exit of every transaction. detail is the deciding line or reason. */
static void Finish(uint32_t outcome, const char *detail, uint32_t now)
{
  phase = PH_IDLE;
  quiet_from = now;
  quiet_ms = Answered(outcome) ? COMMAND_GAP_MS : RETRY_GAP_MS;
  /* Cleanup and the MPUBEX probe expect ERROR; it is not a fault there. */
  if (outcome != AIR_RES_OK && step != S_MQTT_CLOSE && step != S_TCP_CLOSE &&
      step != S_MPUBEX_PROBE) CountOutcome(outcome);
  switch (step)
  {
  case S_SYNC:
    if (outcome == AIR_RES_OK)
    {
      modem_seen = 1U;
      Next(S_ECHO_OFF, now);
    }
    else if (sync_attempts < SYNC_ATTEMPTS)
    {
      LogResult("RETRY", outcome, detail);
      Schedule(S_SYNC, now, RETRY_GAP_MS);
    }
    else Fatal(outcome, detail, "no AT answer: check 5V, CN2-5/6 wiring, 115200 8N1", now);
    break;
  case S_ECHO_OFF: Require(outcome, detail, S_CMEE, "ATE0 rejected", now); break;
  case S_CMEE: Tolerate(outcome, detail, S_IDENTITY, now); break;
  case S_IDENTITY: Require(outcome, detail, S_VERSION, "ATI identity not confirmed", now); break;
  case S_VERSION:
    if (outcome == AIR_RES_OK && !identity_seen)
      Fatal(AIR_RES_ERROR, "missing Air780EG AT firmware identity", "inspect AT+CGMR before enabling RF", now);
#if CLOUD_G2_ENABLED
    else Require(outcome, detail, AfterIdentity(now), "AT+CGMR identity check failed", now);
#else
    else Require(outcome, detail, S_MPUBEX_PROBE, "AT+CGMR identity check failed", now);
#endif
    break;
#if CLOUD_G2_ENABLED
  case S_G2_POWER_ON:
  case S_G2_ENABLE_URC:
  case S_G2_DISABLE_URC:
  case S_G2_POWER_OFF:
    if (outcome != AIR_RES_OK) LogResult("G2", outcome, detail);
    G2_CommandResult(G2_POWER_ON + step - S_G2_POWER_ON, outcome == AIR_RES_OK, now);
    if (step == S_G2_POWER_OFF)
      Log(outcome == AIR_RES_OK ? "[G2][OFF] power-off command acknowledged\r\n" :
                                 "[G2][OFF] power unknown; requesting AT+CGNSPWR?\r\n");
    if (g_net_state == NET_CONNECTING) Next(AfterIdentity(now), now);
    break;
  case S_G2_QUERY_OFF:
    if (outcome != AIR_RES_OK)
    {
      LogResult("G2", outcome, detail);
      query_power = -1;
    }
    G2_QueryOffResult(query_power, now);
    Log(query_power == 0 ? "[G2][OFF] verified off (+CGNSPWR: 0)\r\n" :
        query_power == 1 ? "[G2][OFF] still on (+CGNSPWR: 1)\r\n" :
                           "[G2][OFF] power unknown; no valid readback\r\n");
    if (G2_OffAlarm()) Log("[G2][OFF][ALARM] shutdown retries exhausted; OFF NOT CONFIRMED\r\n");
    if (g_net_state == NET_CONNECTING) Next(AfterIdentity(now), now);
    break;
#endif
  case S_MPUBEX_PROBE:
    if (Answered(outcome))
      g_net_mpubex_supported = (outcome == AIR_RES_OK && !mpubex_blocked) ? 1U : 0U;
    Tolerate(outcome, detail, S_RADIO_ON, now);
    break;
  case S_RADIO_ON: Require(outcome, detail, S_RADIO_CHECK, "AT+CFUN=1 rejected", now); break;
  case S_RADIO_CHECK:
    if (outcome == AIR_RES_OK && info_value == 1U) Next(S_SIM, now);
    else if (outcome == AIR_RES_OK)
      Offline("RETRY", "AT+CFUN? is not 1: radio still off", AIR_RES_OK, now);
    else Fatal(outcome, detail, "AT+CFUN? failed", now);
    break;
  case S_SIM: SimResult(outcome, detail, now); break;
  case S_CSQ: Tolerate(outcome, detail, S_CEREG, now); break;
  case S_CEREG:
    if (outcome == AIR_RES_OK && (info_value == 1U || info_value == 5U)) Next(S_CGATT, now);
    else if (Answered(outcome)) RegisterWait(now);
    else Fatal(outcome, detail, "AT+CEREG? not answered", now);
    break;
  case S_CGATT:
    if (outcome == AIR_RES_OK && info_value == 1U) Registered(now);
    else if (Answered(outcome)) RegisterWait(now);
    else Fatal(outcome, detail, "AT+CGATT? not answered", now);
    break;
  case S_MQTT_CLOSE:
  case S_TCP_CLOSE:
    /* Cleanup of an old session: ERROR just means nothing was open. */
    if (step == S_TCP_CLOSE) tcp_up = 0U;
    if (outcome == AIR_RES_UART_FAULT) Fatal(outcome, detail, "UART fault during cleanup", now);
    else
    {
      if (!Answered(outcome)) LogResult("NOTE", outcome, detail);
      Next((step == S_MQTT_CLOSE) ? S_TCP_CLOSE : S_MSGSET, now);
    }
    break;
#ifdef A3_R2_SITE
  case S_MSGSET: Tolerate(outcome, detail, S_TLS_CA_CREATE, now); break;
  /* Existing CA file: FSCREATE may answer ERROR; the exact-length FSWRITE
   * below replaces its contents. Any write or subsequent SSL setup failure
   * remains fatal and never falls back to MIPSTART. */
  case S_TLS_CA_CREATE: Tolerate(outcome, detail, S_TLS_CA_WRITE, now); break;
  case S_TLS_CA_WRITE: Require(outcome, detail, S_TLS_CA, "MQTT CA write rejected", now); break;
  case S_TLS_CA: Require(outcome, detail, S_TLS_AUTH, "MQTT CA unavailable", now); break;
  case S_TLS_AUTH: Require(outcome, detail, S_TLS_ROOT, "server authentication rejected", now); break;
  case S_TLS_ROOT: Require(outcome, detail, S_TLS_TIME, "root validation rejected", now); break;
  case S_TLS_TIME: Require(outcome, detail, S_TLS_HOST, "certificate time check rejected", now); break;
  case S_TLS_HOST: Require(outcome, detail, S_MCONFIG, "MQTT hostname rejected", now); break;
#else
  case S_MSGSET: Tolerate(outcome, detail, S_MCONFIG, now); break;
#endif
  case S_MCONFIG: Require(outcome, detail, S_TCP_OPEN, "AT+MCONFIG rejected", now); break;
  case S_TCP_OPEN:
    if (outcome == AIR_RES_OK)
    {
      /* MCONNECT must follow CONNECT OK at once or the server drops us. */
      tcp_up = 1U;
      Next(S_SESSION, now);
    }
    else Fatal(outcome, detail, "no TCP link: check SIM data/APN, server host and port", now);
    break;
  case S_SESSION:
    Require(outcome, detail, S_SUBSCRIBE, "no CONNACK OK: check account and unique client id", now);
    break;
  case S_SUBSCRIBE:
#if CLOUD_G2_ENABLED
    Require(outcome, detail, S_SUB_ACK_TOPIC, "downlink subscription not acknowledged", now);
    break;
  case S_SUB_ACK_TOPIC:
    if (outcome == AIR_RES_OK) GoOnline(now);
    else Fatal(outcome, detail, "location ACK subscription not acknowledged", now);
#else
    if (outcome == AIR_RES_OK) GoOnline(now);
    else Fatal(outcome, detail, "downlink subscription not acknowledged", now);
#endif
    break;
  case S_PUBLISH: PublishDone(outcome, detail, now); break;
  case S_HEALTH_CSQ: Next(S_HEALTH_STATUS, now); break;
  case S_HEALTH_STATUS: HealthDone(outcome, detail, now); break;
  case S_TEST_DROP:
    Offline("TEST", "controlled TCP close by key d; automatic recovery follows", AIR_RES_OK, now);
    break;
  case S_MODEM_RESET:
    reset_requested = 0U;
    g_net_modem_resets++;
    if (outcome == AIR_RES_ERROR || outcome == AIR_RES_CME_ERROR)
    {
      /* Refused: the module did not reboot, so reconnect as usual. */
      LogResult("NOTE", outcome, detail);
      session_failures = 0U;
      Next(S_SYNC, now);
    }
    else
    {
      /* OK, or no answer because it is already rebooting: wait for RDY,
       * at most RESET_RDY_WAIT_MS, then start from AT regardless. */
      reset_wait = 1U;
#if CLOUD_G2_ENABLED
      /* If RDY is lost, the fall-back sync must still reconfigure GNSS. */
      G2_ModemRestart();
#endif
      Log("[NET][RESET] AT+RESET sent; waiting for RDY\r\n");
      Schedule(S_SYNC, now, RESET_RDY_WAIT_MS);
    }
    break;
  default:
    break;
  }
  if (link_down_pending && g_net_state == NET_ONLINE)
  {
    CountOutcome(AIR_RES_TCP_DOWN);
    Offline("LINK", "TCP/PDP closed by network or server", AIR_RES_TCP_DOWN, now);
  }
  link_down_pending = 0U;
  if (g_net_state == NET_ONLINE && !pending_valid) step = g_net_op = S_ONLINE;
}

static void PrintStatus(void)
{
  /* Main loop only; nested snprintf buffers stay off the MCU stack. */
  static char text[440];
  snprintf(text, sizeof(text),
    "[NET][STATUS] state=%s op=%s sessions=%lu retries=%lu lost=%lu backoff_ms=%lu csq=%lu cereg=%lu cgatt=%lu cfun=%lu sim=%lu mqtt=%lu mpubex=%lu used=%lu pub_ok=%lu pub_fail=%lu down=%lu down_drop=%lu\r\n",
    StateName(g_net_state), step_names[(g_net_op < S_COUNT) ? g_net_op : 0U],
    (unsigned long)g_net_sessions, (unsigned long)g_net_retries,
    (unsigned long)g_net_link_lost, (unsigned long)g_net_backoff_ms,
    (unsigned long)g_net_csq, (unsigned long)g_net_cereg_stat,
    (unsigned long)g_net_cgatt, (unsigned long)g_net_cfun,
    (unsigned long)g_net_sim_state, (unsigned long)g_net_mqtt_state,
    (unsigned long)g_net_mpubex_supported, (unsigned long)g_net_mpubex_used,
    (unsigned long)g_net_pub_ok, (unsigned long)g_net_pub_fail,
    (unsigned long)g_net_downlinks, (unsigned long)g_net_downlink_drops);
  Log(text);
  snprintf(text, sizeof(text),
    "[NET][ERRORS] error=%lu cme=%lu last_cme=%lu timeout=%lu unacked=%lu tcp=%lu uart=%lu restarts=%lu resets=%lu cmds=%lu rx=%lu ovf=%lu uart_err=%lu(0x%lX) rearm=%lu line_ovf=%lu noise=%lu tx_fail=%lu log_drop=%lu\r\n",
    (unsigned long)g_net_err_error, (unsigned long)g_net_err_cme,
    (unsigned long)g_net_last_cme, (unsigned long)g_net_err_timeout,
    (unsigned long)g_net_err_unacked, (unsigned long)g_net_err_tcp,
    (unsigned long)g_net_err_uart, (unsigned long)g_net_modem_restarts,
    (unsigned long)g_net_modem_resets,
    (unsigned long)g_net_cmd_count, (unsigned long)g_net_rx_count,
    (unsigned long)g_net_rx_overflow, (unsigned long)g_net_uart_errors,
    (unsigned long)g_net_last_uart_error, (unsigned long)g_net_rx_rearm_fail,
    (unsigned long)g_net_line_overflow, (unsigned long)g_net_rx_noise,
    (unsigned long)g_net_tx_fail, (unsigned long)g_net_log_drops);
  Log(text);
  if (g_net_firmware[0] != '\0')
  {
    snprintf(text, sizeof(text), "[NET][FW] %s\r\n", g_net_firmware);
    Log(text);
  }
}

static void ConsumeByte(uint8_t byte, uint32_t now)
{
  if (msub_skip > 0U)
  {
    msub_skip--;
    return;
  }
  if (byte == '\r' || byte == '\n')
  {
    if (line_length > 0U && !discard_line)
    {
      rx_line[line_length] = '\0';
      HandleLine(rx_line, line_length, now);
    }
    line_length = discard_line = line_noise = 0U;
    return;
  }
  if (discard_line) return;
  if (line_length == 0U)
  {
    /* AT+MPUBEX data prompt: '>' (often "> ") without CR/LF. */
    if (byte == '>' && phase == PH_PROMPT && !prompt_seen)
    {
      prompt_seen = 1U;
      Log("[NET][RX] >\r\n");
      return;
    }
    if (byte == ' ') return;
  }
  if (line_length >= RX_LINE_SIZE - 1U)
  {
    LongLine();
    discard_line = 1U;
    line_length = 0U;
    return;
  }
  if (byte < 0x20U || byte == 0x7FU)
  {
    /* Kept as '?' so a +MSUB byte count still matches. */
    g_net_rx_noise++;
    line_noise = 1U;
    byte = (uint8_t)'?';
  }
  rx_line[line_length++] = (char)byte;
}

void Air780_Mqtt_Init(void)
{
  uint32_t now = HAL_GetTick();
  rx_head = rx_tail = tx_busy = rx_ready = 0U;
  line_length = discard_line = line_noise = msub_skip = 0U;
  phase = PH_IDLE;
  step = S_SYNC;
  quiet_from = now;
  quiet_ms = 0U;
  sync_attempts = sim_attempts = 0U;
  backoff_ms = BACKOFF_FIRST_MS;
  modem_seen = tcp_up = health_requested = drop_requested = link_down_pending = 0U;
  health_failures = publish_failures = 0U;
  session_failures = reset_wait = reset_requested = 0U;
  publish_requested = publish_active = publish_result_pending = mpubex_blocked = 0U;
  downlink_head = downlink_count = 0U;
#if CLOUD_G2_ENABLED
  receipt_head = receipt_count = 0U;
  G2_Init(now);
#endif
  g_net_state = NET_BOOT;
  g_net_op = S_SYNC;
  g_net_online = g_net_sessions = g_net_retries = g_net_backoff_ms = 0U;
  g_net_csq = g_net_cereg_stat = g_net_cgatt = g_net_cfun = UNKNOWN;
  g_net_sim_state = g_net_mqtt_state = 0U;
  g_net_mpubex_supported = g_net_mpubex_used = 0U;
  g_net_cmd_count = g_net_err_error = g_net_err_cme = g_net_err_timeout = 0U;
  g_net_err_unacked = g_net_err_tcp = g_net_err_uart = g_net_modem_restarts = 0U;
  g_net_modem_resets = 0U;
  g_net_last_cme = NO_CODE;
  g_net_link_lost = g_net_downlinks = g_net_downlink_drops = 0U;
  g_net_pub_ok = g_net_pub_fail = 0U;
  g_net_rx_count = g_net_rx_overflow = g_net_uart_errors = g_net_last_uart_error = 0U;
  g_net_rx_rearm_fail = g_net_line_overflow = g_net_rx_noise = 0U;
  g_net_tx_fail = g_net_log_drops = 0U;
  g_net_firmware[0] = '\0';
  Schedule(S_SYNC, now, BOOT_DELAY_MS);
  if (g_air_uart_init_status == (uint32_t)HAL_OK) ArmReceive();
  Log("[NET] R8 UART4 PA0=TX PA1=RX 115200 8N1; Air780EG AT firmware; first AT after 5s\r\n");
  Log("[NET] MQTT " CLOUD_MQTT_HOST ":" CLOUD_MQTT_PORT " client=" CLOUD_CLIENT_ID
      " up=" CLOUD_TOPIC_UP " down=" CLOUD_TOPIC_DOWN "\r\n");
  Log("[NET] keys: h=help s=status q=check session d=drop TCP (reconnect test) r=skip back-off\r\n");
}

void Air780_Mqtt_Poll(uint32_t now_ms)
{
  static uint32_t faults_seen;
  uint32_t budget = RX_QUEUE_SIZE, tail, faults;
  uint8_t byte;
#if CLOUD_G2_ENABLED
  G2_Tick(now_ms);
#endif
  if (g_air_uart_init_status == (uint32_t)HAL_OK) ArmReceive();
  if (tx_busy && Elapsed(now_ms, tx_started_at, TX_TIMEOUT_MS))
  {
    /* A missing TX completion must not wedge every later command. */
    (void)HAL_UART_AbortTransmit(&huart4);
    tx_busy = 0U;
    g_net_tx_fail++;
    if (phase != PH_IDLE) Finish(AIR_RES_UART_FAULT, "UART4 TX did not complete", now_ms);
  }
  /* A lost or corrupted byte poisons the line being assembled. */
  faults = g_net_rx_overflow + g_net_uart_errors + g_net_rx_rearm_fail;
  if (faults != faults_seen)
  {
    faults_seen = faults;
#if CLOUD_G2_ENABLED
    G2_Observe(""); /* lost bytes may have hidden a no-fix line */
#endif
    discard_line = 1U;
    line_length = 0U;
  }
  while (rx_tail != rx_head && budget-- > 0U)
  {
    tail = rx_tail;
    byte = rx_queue[tail];
    __DMB();
    rx_tail = (tail + 1U) % RX_QUEUE_SIZE;
    ConsumeByte(byte, now_ms);
  }
  if (phase != PH_IDLE && UartFault()) Finish(AIR_RES_UART_FAULT, "RX overflow/UART error", now_ms);
  if (phase == PH_PROMPT && prompt_seen && !tx_busy)
  {
    /* Exactly the announced binary length is sent; no CR/LF is appended. */
#ifdef A3_R2_SITE
    if (step == S_TLS_CA_WRITE)
    {
      if (!Transmit((char *)r2_ca_certificate,(uint32_t)(sizeof(r2_ca_certificate)-1U),now_ms))
        Finish(AIR_RES_UART_FAULT,"UART4 transmit start (CA data)",now_ms);
      else
      {
        phase=PH_RESULT;
        phase_at=now_ms;
        phase_timeout=MQTT_CMD_TIMEOUT_MS;
      }
    }
    else
#endif
    {
      phase=PH_RESULT;
      phase_at=now_ms;
      phase_timeout=MQTT_CMD_TIMEOUT_MS;
      g_net_mpubex_used++;
      if (!Transmit(publish_payload,publish_length,now_ms))
        Finish(AIR_RES_UART_FAULT,"UART4 transmit start (MPUBEX data)",now_ms);
    }
  }
  if (phase != PH_IDLE && Elapsed(now_ms, phase_at, phase_timeout))
  {
    if (phase == PH_ACK)
      Finish((step == S_TCP_OPEN) ? AIR_RES_TCP_DOWN : AIR_RES_MQTT_UNACKED,
             "OK received but confirmation missing", now_ms);
    else Finish(AIR_RES_TIMEOUT, (phase == PH_PROMPT) ? "no '>' prompt" : "no final result", now_ms);
  }
  /* In an ambiguous data phase, keep receiving RDY but never transmit. */
  if (g_net_state == NET_WAIT_RDY) return;
  if (phase != PH_IDLE || tx_busy || !Elapsed(now_ms, quiet_from, quiet_ms)) return;
  if (pending_valid)
  {
    if (Elapsed(now_ms, pending_at, pending_delay))
    {
#if CLOUD_G2_ENABLED
      /* Recheck the deadline/state before actually transmitting a queued
       * setup command. Never energize for an acquisition that already ended. */
      if (pending_step >= S_G2_POWER_ON && pending_step <= S_G2_QUERY_OFF)
        pending_step = AfterIdentity(now_ms);
#endif
      StartStep(pending_step, now_ms);
    }
    return;
  }
  if (g_net_state != NET_ONLINE) return;
  if (drop_requested)
  {
    drop_requested = 0U;
    StartStep(S_TEST_DROP, now_ms);
  }
  else if (publish_requested)
  {
    publish_requested = 0U;
    publish_active = 1U;
    StartStep(S_PUBLISH, now_ms);
  }
  else if (health_requested || Elapsed(now_ms, health_from, HEALTH_PERIOD_MS))
  {
    health_requested = 0U;
    StartStep(S_HEALTH_CSQ, now_ms);
  }
#if CLOUD_G2_ENABLED
  else
  {
    unsigned command = G2_NextCommand(now_ms);
    if (command == G2_DISABLE_URC) StartStep(S_G2_DISABLE_URC, now_ms);
    else if (command == G2_POWER_OFF) StartStep(S_G2_POWER_OFF, now_ms);
    else if (command == G2_QUERY_OFF) StartStep(S_G2_QUERY_OFF, now_ms);
  }
#endif
}

uint32_t Air780_Mqtt_IsOnline(void)
{
  return (g_net_state == NET_ONLINE) ? 1U : 0U;
}

HAL_StatusTypeDef Air780_Mqtt_Publish(const char *payload, uint32_t token)
{
  uint32_t i, length = 0U;
  if (payload == NULL) return HAL_ERROR;
  while (length <= AIR780_MQTT_PAYLOAD_MAX && payload[length] != '\0') length++;
  if (length == 0U || length > AIR780_MQTT_PAYLOAD_MAX) return HAL_ERROR;
  for (i = 0U; i < length; i++)
    if ((uint8_t)payload[i] < 0x20U || (uint8_t)payload[i] > 0x7EU) return HAL_ERROR;
  /* tx_busy: the previous MPUBEX data may still be leaving publish_payload. */
  if (g_net_state != NET_ONLINE || publish_requested || publish_active ||
      publish_result_pending || tx_busy) return HAL_BUSY;
  memcpy(publish_payload, payload, length + 1U);
  publish_length = length;
  publish_token = token;
  publish_since = HAL_GetTick();
  publish_mpubex = (use_mpubex && g_net_mpubex_supported) ? 1U : 0U;
  publish_requested = 1U;
  return HAL_OK;
}

uint32_t Air780_Mqtt_TakePublishResult(Air780_PublishResult *result)
{
  if (result == NULL || !publish_result_pending) return 0U;
  *result = publish_result;
  publish_result_pending = 0U;
  return 1U;
}

uint32_t Air780_Mqtt_TakeDownlink(char *payload, uint32_t capacity)
{
  uint32_t length;
  if (payload == NULL || capacity == 0U || downlink_count == 0U) return 0U;
  length = (uint32_t)strlen(downlink[downlink_head]);
  if (length >= capacity) length = capacity - 1U;
  memcpy(payload, downlink[downlink_head], length);
  payload[length] = '\0';
  downlink_head = (downlink_head + 1U) % DOWNLINK_SLOTS;
  downlink_count--;
  return 1U;
}

uint32_t Air780_Mqtt_TakeLocationAck(char *out, uint32_t cap)
{
#if CLOUD_G2_ENABLED
  size_t length;
  if (!out || !cap || !receipt_count) return 0U;
  length = strlen(receipts[receipt_head]);
  /* Never turn a longer/mismatched receipt into a matching one by truncating. */
  if (length < cap) memcpy(out, receipts[receipt_head], length + 1U);
  else out[0] = '\0';
  receipt_head = (receipt_head + 1U) % DOWNLINK_SLOTS;
  receipt_count--;
  return 1U;
#else
  (void)out;
  (void)cap;
  return 0U;
#endif
}

uint32_t Air780_Mqtt_CommandHandler(uint8_t byte)
{
  if (byte == '\r' || byte == '\n') return 1U;
  if (byte == 'h' || byte == 'H' || byte == '?')
  {
    Log("[NET] h=help s=status q=check MQTT session d=close TCP (recovery test) r=end back-off now l=report stats\r\n");
    return 1U;
  }
  if (byte == 's' || byte == 'S')
  {
    PrintStatus();
    return 1U;
  }
  if (byte == 'q' || byte == 'Q')
  {
    if (g_net_state == NET_ONLINE)
    {
      health_requested = 1U;
      Log("[NET] session check queued\r\n");
    }
    else Log("[NET] not online; s shows the current step\r\n");
    return 1U;
  }
  if (byte == 'd' || byte == 'D')
  {
    if (g_net_state == NET_ONLINE)
    {
      drop_requested = 1U;
      Log("[NET] AT+MIPCLOSE queued: the firmware must reconnect by itself\r\n");
    }
    else Log("[NET] not online; nothing to close\r\n");
    return 1U;
  }
  if (byte == 'r' || byte == 'R')
  {
    if (g_net_state == NET_BACKOFF && pending_valid)
    {
      pending_delay = 0U;
      Log("[NET] back-off ended by key r\r\n");
    }
    else Log("[NET] r only ends a running back-off\r\n");
    return 1U;
  }
  return 0U;
}

void Air780_Mqtt_RxCpltCallback(UART_HandleTypeDef *uart)
{
  uint32_t head, next;
  if (uart->Instance != UART4) return;
  g_net_rx_count++;
  head = rx_head;
  next = (head + 1U) % RX_QUEUE_SIZE;
  if (next == rx_tail) g_net_rx_overflow++;
  else
  {
    rx_queue[head] = rx_byte;
    __DMB();
    rx_head = next;
  }
  /* RxCplt can run before HAL classifies ORE/FE/NE. Do not clear the error
   * by re-arming until HAL_UART_ErrorCallback has recorded it. */
  if (HAL_UART_GetError(uart) == HAL_UART_ERROR_NONE) ArmReceive();
}

void Air780_Mqtt_TxCpltCallback(UART_HandleTypeDef *uart)
{
  if (uart->Instance == UART4) tx_busy = 0U;
}

void Air780_Mqtt_ErrorCallback(UART_HandleTypeDef *uart)
{
  if (uart->Instance != UART4) return;
  g_net_uart_errors++;
  g_net_last_uart_error = HAL_UART_GetError(uart);
  ArmReceive();
}

/* Air780EG local UART4 validation and payload round trip, R7. PA0=TX, PA1=RX, 115200 8N1.
 * Commands are serialized. UART interrupts only transfer ownership of bytes;
 * complete-line parsing, state transitions and logs run in the main loop.
 * No CFUN=1, APN writes, SIM PIN, reset, MQTT, or Internet data are issued. */
#include "air780_at_test.h"
#include "usart.h"
#include "usart1_test.h"
#include <stdio.h>
#include <string.h>
#include <stdlib.h>

#define RX_QUEUE_SIZE       2048U
#define RX_LINE_SIZE        192U
#define STARTUP_MS          5000U
#define COMMAND_TIMEOUT_MS  2000U
#define CFUN_TIMEOUT_MS     10000U
#define COMMAND_GAP_MS      100U
#define RETRY_GAP_MS        1000U
#define SYNC_ATTEMPTS       12U
#define HEARTBEAT_MS        10000U
#define TX_TIMEOUT_MS       500U

enum { ST_WAIT = 0, ST_RUN = 1, ST_IDLE = 2, ST_FAILED = 3 };
enum { OP_AUTO = 0, OP_AT = 1, OP_VERSION = 2, OP_SIM = 3, OP_ECHO = 4 };
enum { CMD_AT = 0, CMD_ECHO = 1, CMD_RF_OFF = 2, CMD_ATI = 3,
       CMD_VERSION = 4, CMD_SIM = 5, CMD_ECHO_ON = 6,
       CMD_PAYLOAD = 7, CMD_ECHO_OFF = 8 };

volatile uint32_t g_air_stage, g_air_link_ok, g_air_identity_ok;
volatile uint32_t g_air_test_pass, g_air_radio_off, g_air_sim_state;
volatile uint32_t g_air_rx_ready, g_air_command_count, g_air_ok_count;
volatile uint32_t g_air_error_count, g_air_timeout_count;
volatile uint32_t g_air_uart_error_count, g_air_last_uart_error;
volatile uint32_t g_air_rx_count, g_air_rx_overflow, g_air_rx_rearm_fail;
volatile uint32_t g_air_line_overflow, g_air_tx_fail_count;
volatile uint32_t g_air_restart_count, g_air_log_drop_count;
volatile uint32_t g_air_last_status, g_air_last_cme;
char g_air_firmware[128];

typedef struct { uint32_t ms; uint8_t byte; } RxEntry;
static volatile RxEntry rx_queue[RX_QUEUE_SIZE];
static volatile uint32_t rx_head, rx_tail;
static volatile uint32_t tx_busy;
static uint8_t rx_byte;
static char tx_text[AIR780_ECHO_LINE_SIZE + 2U], rx_line[RX_LINE_SIZE];
static uint32_t line_length, discard_line;
static uint32_t operation, command, waiting_response, identity_seen, sim_seen;
static uint32_t sync_attempts, scheduled_at, schedule_delay, response_at;
static uint32_t last_activity, response_timeout;
static uint32_t uart_error_at_start, overflow_at_start, rearm_at_start;
static uint32_t ati_ok, version_ok;
static uint32_t tx_started_at;
/* Main-loop ownership: accepted outbound text is immutable until TX finishes.
 * received is populated exclusively from complete UART4 RX lines. */
static char echo_text[AIR780_ECHO_LINE_SIZE];
static Air780_EchoResult echo_result;
static uint32_t echo_active, echo_seen, echo_finishing, echo_result_pending;
static uint32_t echo_uart_start, echo_overflow_start, echo_rearm_start;
static uint32_t echo_line_start, echo_tx_start;

static const char *const commands[] = {
  "AT", "ATE0", "AT+CFUN=4", "ATI", "AT+CGMR", "AT+CPIN?",
  "ATE1", "<R7 payload>", "ATE0"
};

static const char *CommandText(void)
{
  return (command == CMD_PAYLOAD) ? echo_text : commands[command];
}

static uint32_t PayloadTerminal(const char *line)
{
  const char *value, *end;
  uint32_t digits;
  if (strcmp(line, "ERROR") == 0) return 1U;
  if (strncmp(line, "+CME ERROR:", 11U) != 0) return 0U;
  value = line + 11U;
  while (*value == ' ') value++;
  if (*value == '\0') return 0U;
  if (*value >= '0' && *value <= '9')
  {
    digits = 0U;
    while (*value >= '0' && *value <= '9') { value++; digits++; }
    while (*value == ' ') value++;
    return (*value == '\0' && digits <= 10U) ? 1U : 0U;
  }
  /* CMEE=2 may use a textual reason such as Unrecognized Command. */
  if (!((*value >= 'A' && *value <= 'Z') || (*value >= 'a' && *value <= 'z')))
    return 0U;
  for (end = value; *end != '\0'; end++)
    if (*end == '\"' || *end == '\\' || *end == ':') return 0U;
  return 1U;
}

static void PublishEcho(uint32_t success)
{
  /* Submit is blocked while a result is pending: never overwrite a result. */
  echo_result.success = success;
  echo_result_pending = 1U;
  echo_active = echo_finishing = 0U;
}

static uint32_t EchoTransportFault(void)
{
  return (g_air_uart_error_count != echo_uart_start ||
          g_air_rx_overflow != echo_overflow_start ||
          g_air_rx_rearm_fail != echo_rearm_start ||
          g_air_line_overflow != echo_line_start ||
          g_air_tx_fail_count != echo_tx_start) ? 1U : 0U;
}

static void Log(const char *text)
{
  if (USART1_Log(text) != HAL_OK) g_air_log_drop_count++;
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
      g_air_rx_rearm_fail++;
      g_air_last_status = (uint32_t)status;
      g_air_rx_ready = 0U;
      return;
    }
  }
  g_air_rx_ready = (huart4.RxState == HAL_UART_STATE_BUSY_RX) ? 1U : 0U;
}

static void Schedule(uint32_t now, uint32_t delay)
{
  scheduled_at = now;
  schedule_delay = delay;
}

static void PrintStatus(void)
{
  /* Main-loop only; keep nested snprintf buffers off the MCU stack. */
  static char text[384];
  snprintf(text, sizeof(text),
    "[AIR][STATUS] stage=%lu pass=%lu link=%lu id=%lu rf_off=%lu sim=%lu tx=%lu ok=%lu err=%lu timeout=%lu uart=%lu ovf=%lu rearm=%lu log_drop=%lu\r\n",
    (unsigned long)g_air_stage, (unsigned long)g_air_test_pass,
    (unsigned long)g_air_link_ok, (unsigned long)g_air_identity_ok,
    (unsigned long)g_air_radio_off, (unsigned long)g_air_sim_state,
    (unsigned long)g_air_command_count, (unsigned long)g_air_ok_count,
    (unsigned long)g_air_error_count, (unsigned long)g_air_timeout_count,
    (unsigned long)g_air_uart_error_count, (unsigned long)g_air_rx_overflow,
    (unsigned long)g_air_rx_rearm_fail, (unsigned long)g_air_log_drop_count);
  Log(text);
}

static void StartSequence(uint32_t now, uint32_t delay)
{
  if (echo_active) PublishEcho(0U);
  operation = OP_AUTO;
  command = CMD_AT;
  waiting_response = 0U;
  sync_attempts = 0U;
  ati_ok = version_ok = 0U;
  g_air_test_pass = g_air_link_ok = g_air_identity_ok = 0U;
  g_air_radio_off = g_air_sim_state = 0U;
  g_air_firmware[0] = '\0';
  line_length = discard_line = 0U;
  rx_tail = rx_head;
  g_air_stage = ST_WAIT;
  Schedule(now, delay);
}

static void Failed(const char *reason, uint32_t now)
{
  static char text[AIR780_ECHO_LINE_SIZE + 120U];
  uint32_t retry = (operation == OP_AUTO && command == CMD_AT &&
                    sync_attempts < SYNC_ATTEMPTS) ? 1U : 0U;
  waiting_response = 0U;
  if (echo_active) PublishEcho(0U);
  g_air_error_count++;
  g_air_test_pass = 0U;
  g_air_link_ok = 0U;
  snprintf(text, sizeof(text), "[AIR][FAIL] cmd=%s reason=%s; %s\r\n",
           CommandText(), reason,
           retry ? "automatic AT retry in 1s" : "press a to retry");
  Log(text);
  /* Only the initial AT synchronization retries automatically, with a quiet
   * interval. Other failures stop the batch instead of using stale replies. */
  if (retry)
  {
    g_air_stage = ST_RUN;
    Schedule(now, RETRY_GAP_MS);
  }
  else g_air_stage = ST_FAILED;
}

static void FinishedCommand(uint32_t now)
{
  waiting_response = 0U;
  last_activity = now;
  if (operation == OP_ECHO)
  {
    if (command < CMD_ECHO_OFF)
    {
      command++;
      Schedule(now, COMMAND_GAP_MS);
    }
    else
    {
      /* The caller must never receive success while HAL still owns TX. */
      echo_finishing = 1U;
    }
    return;
  }
  if (operation == OP_AUTO && command < CMD_SIM)
  {
    command++;
    Schedule(now, COMMAND_GAP_MS);
    return;
  }
  if (operation == OP_VERSION && command == CMD_ATI)
  {
    command = CMD_VERSION;
    Schedule(now, COMMAND_GAP_MS);
    return;
  }
  g_air_stage = ST_IDLE;
  if (operation == OP_VERSION)
    g_air_test_pass = (g_air_link_ok && g_air_identity_ok && g_air_radio_off) ? 1U : 0U;
  if (operation == OP_AUTO)
  {
    g_air_test_pass = (g_air_link_ok && g_air_identity_ok && g_air_radio_off) ? 1U : 0U;
    Log(g_air_test_pass ?
      "[AIR][PASS] UART4 AT + firmware identity verified; RF OFF; Internet NOT tested\r\n" :
      "[AIR][FAIL] local test incomplete\r\n");
    PrintStatus();
  }
}

static void HandleLine(char *line, uint32_t byte_ms)
{
  static char text[RX_LINE_SIZE + 24U];
  char *end;
  unsigned long cme;
  if (line[0] == '\0') return;
  snprintf(text, sizeof(text), "[AIR][RX] %s\r\n", line);
  Log(text);
  if (strcmp(line, "RDY") == 0)
  {
    g_air_restart_count++;
    /* A modem restart invalidates an in-flight payload. Release HAL's TX
     * ownership before scheduling a fresh handshake and preserve its failure
     * result for the chain owner to consume. */
    if (tx_busy)
    {
      g_air_last_status = (uint32_t)HAL_UART_AbortTransmit(&huart4);
      tx_busy = 0U;
    }
    StartSequence(byte_ms, STARTUP_MS);
    Log("[AIR][RESTART] RDY received; repeat local handshake after 5s\r\n");
    return;
  }
  if (!waiting_response) return;
  if (g_air_rx_overflow != overflow_at_start ||
      g_air_uart_error_count != uart_error_at_start ||
      g_air_rx_rearm_fail != rearm_at_start)
  {
    Failed("RX overflow/UART error", byte_ms);
    return;
  }
  if (operation == OP_ECHO && command == CMD_PAYLOAD)
  {
    if (strncmp(line, "AT+R7ECHO=", 10U) == 0)
    {
      /* Save the actual receive bytes, including a mismatched frame, for
       * diagnostics. No outbound copy is ever accepted as received data. */
      if (strlen(line) >= sizeof(echo_result.received))
      {
        Failed("payload echo too long", byte_ms);
        return;
      }
      snprintf(echo_result.received, sizeof(echo_result.received), "%s", line);
      if (strcmp(line, echo_text) != 0)
      {
        Failed("payload echo mismatch", byte_ms);
        return;
      }
      echo_seen = 1U;
      return;
    }
    if (PayloadTerminal(line))
    {
      /* R7ECHO is deliberately unsupported. ERROR / CME only terminates the
       * test; the exact preceding receive payload is the transport evidence. */
      if (!echo_seen) Failed("missing payload echo", byte_ms);
      else
      {
        Log("[AIR][ECHO] exact UART4 echo received; command rejection is expected\r\n");
        FinishedCommand(byte_ms);
      }
      return;
    }
    if (strcmp(line, "OK") == 0 || strncmp(line, "+CME ERROR:", 11U) == 0 ||
        strncmp(line, "+CMS ERROR:", 11U) == 0)
    {
      Failed("unexpected payload terminal", byte_ms);
      return;
    }
    return; /* Unrelated URCs are not payload evidence. */
  }
  if (strcmp(line, CommandText()) == 0) return; /* Ordinary command echo. */
  if (command == CMD_ATI &&
      (strncmp(line, "AirM2M", 6U) == 0 || strncmp(line, "Air780", 6U) == 0))
    identity_seen = 1U;
  if (command == CMD_VERSION && strncmp(line, "+CGMR:", 6U) == 0)
  {
    /* Require a real version payload, not just a bare '+CGMR:' line. */
    if (strstr(line + 6U, "AirM2M") != NULL || strstr(line + 6U, "Air780") != NULL)
    {
      identity_seen = 1U;
      snprintf(g_air_firmware, sizeof(g_air_firmware), "%s", line);
    }
  }
  if (command == CMD_SIM && strncmp(line, "+CPIN:", 6U) == 0)
  {
    sim_seen = 1U;
    g_air_sim_state = (strcmp(line, "+CPIN: READY") == 0) ? 1U : 4U;
  }
  if (strcmp(line, "OK") == 0)
  {
    if ((command == CMD_ATI || command == CMD_VERSION) && !identity_seen)
    {
      Failed("missing identity payload", byte_ms);
      return;
    }
    g_air_ok_count++;
    g_air_link_ok = 1U;
    if (command == CMD_RF_OFF) g_air_radio_off = 1U;
    if (command == CMD_ATI) ati_ok = 1U;
    if (command == CMD_VERSION) version_ok = 1U;
    g_air_identity_ok = (ati_ok && version_ok) ? 1U : 0U;
    if (command == CMD_SIM && !sim_seen)
      Log("[AIR][SIM] OK without CPIN payload; SIM state unknown\r\n");
    FinishedCommand(byte_ms);
    return;
  }
  if (strcmp(line, "ERROR") == 0 || strncmp(line, "+CME ERROR:", 11U) == 0 ||
      strncmp(line, "+CMS ERROR:", 11U) == 0)
  {
    if (command == CMD_SIM)
    {
      /* SIM availability is separate from local UART connectivity. */
      g_air_sim_state = 3U;
      if (strncmp(line, "+CME ERROR:", 11U) == 0)
      {
        cme = strtoul(line + 11U, &end, 10);
        if (end != line + 11U && *end == '\0')
        {
          g_air_last_cme = (uint32_t)cme;
          if (cme == 10UL) g_air_sim_state = 2U;
        }
      }
      Log(g_air_sim_state == 2U ?
        "[AIR][SIM] not inserted (CME 10), expected for this bench test\r\n" :
        "[AIR][SIM] not ready/command error; local UART result is separate\r\n");
      FinishedCommand(byte_ms);
    }
    else Failed("modem ERROR", byte_ms);
  }
}

static void StartCommand(uint32_t now)
{
  HAL_StatusTypeDef status;
  static char text[AIR780_ECHO_LINE_SIZE + 24U];
  if (tx_busy) return;
  if (g_air_uart_init_status != (uint32_t)HAL_OK)
  {
    g_air_last_status = g_air_uart_init_status;
    sync_attempts = SYNC_ATTEMPTS;
    Failed("UART_INIT", now);
    return;
  }
  ArmReceive();
  if (!g_air_rx_ready)
  {
    sync_attempts = SYNC_ATTEMPTS;
    Failed("RX_ARM", now);
    return;
  }
  rx_tail = rx_head;
  line_length = discard_line = 0U;
  identity_seen = sim_seen = 0U;
  uart_error_at_start = g_air_uart_error_count;
  overflow_at_start = g_air_rx_overflow;
  rearm_at_start = g_air_rx_rearm_fail;
  response_at = now;
  response_timeout = (command == CMD_RF_OFF) ? CFUN_TIMEOUT_MS : COMMAND_TIMEOUT_MS;
  waiting_response = 1U;
  g_air_stage = ST_RUN;
  if (operation == OP_AUTO && command == CMD_AT) sync_attempts++;
  snprintf(tx_text, sizeof(tx_text), "%s\r\n", CommandText());
  snprintf(text, sizeof(text), "[AIR][TX] %s\r\n", CommandText());
  Log(text);
  tx_busy = 1U;
  tx_started_at = now;
  status = HAL_UART_Transmit_IT(&huart4, (uint8_t *)tx_text, (uint16_t)strlen(tx_text));
  g_air_last_status = (uint32_t)status;
  if (status != HAL_OK)
  {
    tx_busy = 0U;
    g_air_tx_fail_count++;
    Failed("UART_TX", now);
    return;
  }
  g_air_command_count++;
}

void Air780_AT_Init(void)
{
  rx_head = rx_tail = tx_busy = 0U;
  echo_active = echo_seen = echo_finishing = echo_result_pending = 0U;
  memset(&echo_result, 0, sizeof(echo_result));
  g_air_rx_ready = g_air_command_count = g_air_ok_count = 0U;
  g_air_error_count = g_air_timeout_count = g_air_uart_error_count = 0U;
  g_air_last_uart_error = g_air_rx_count = g_air_rx_overflow = 0U;
  g_air_rx_rearm_fail = g_air_line_overflow = g_air_tx_fail_count = 0U;
  g_air_restart_count = g_air_log_drop_count = g_air_last_cme = 0U;
  g_air_last_status = g_air_uart_init_status;
  StartSequence(HAL_GetTick(), STARTUP_MS);
  USART1_Test_SetCommandHandler(Air780_AT_CommandHandler);
  if (g_air_uart_init_status == (uint32_t)HAL_OK) ArmReceive();
  Log("[AIR] TEST R7 UART4 PA0=TX PA1=RX 115200 8N1; first AT after 5s\r\n");
  Log("[AIR] AUTO: AT -> ATE0 -> CFUN=4 -> ATI -> CGMR -> CPIN?; no RF/network test\r\n");
  Log("[AIR] commands: h=help a=full retry t=AT v=identity c=SIM s=status\r\n");
  Log("[AIR] R7 payload: ATE1 -> real sample echo + expected ERROR/CME -> ATE0; RF OFF\r\n");
}

void Air780_AT_Poll(uint32_t now_ms)
{
  uint32_t tail, byte_ms, budget = RX_QUEUE_SIZE;
  uint8_t byte;
  if (g_air_uart_init_status == (uint32_t)HAL_OK) ArmReceive();
  if (tx_busy && Elapsed(now_ms, tx_started_at, TX_TIMEOUT_MS))
  {
    /* A missing TX completion must not wedge every later manual retry. */
    g_air_last_status = (uint32_t)HAL_UART_AbortTransmit(&huart4);
    tx_busy = 0U;
    g_air_tx_fail_count++;
    Failed("UART_TX timeout", now_ms);
  }
  if (echo_active && EchoTransportFault())
    Failed("payload transport fault", now_ms);
  if (waiting_response &&
      (g_air_rx_overflow != overflow_at_start ||
       g_air_uart_error_count != uart_error_at_start ||
       g_air_rx_rearm_fail != rearm_at_start))
  {
    rx_tail = rx_head;
    line_length = discard_line = 0U;
    Failed("RX overflow/UART error", now_ms);
  }
  while (rx_tail != rx_head && budget-- > 0U)
  {
    tail = rx_tail;
    byte = rx_queue[tail].byte;
    byte_ms = rx_queue[tail].ms;
    __DMB();
    rx_tail = (tail + 1U) % RX_QUEUE_SIZE;
    if (waiting_response && Elapsed(byte_ms, response_at, response_timeout))
    {
      g_air_timeout_count++;
      Failed("TIMEOUT (late reply)", byte_ms);
      line_length = 0U;
      discard_line = 1U;
    }
    if (byte == '\r' || byte == '\n')
    {
      if (line_length && !discard_line)
      {
        rx_line[line_length] = '\0';
        HandleLine(rx_line, byte_ms);
      }
      line_length = discard_line = 0U;
    }
    else if (!discard_line)
    {
      if (byte < 32U || byte > 126U)
      {
        discard_line = 1U;
        line_length = 0U;
        if (waiting_response) Failed("non-text UART data", byte_ms);
      }
      else if (line_length >= sizeof(rx_line) - 1U)
      {
        g_air_line_overflow++;
        discard_line = 1U;
        line_length = 0U;
        if (waiting_response) Failed("line overflow", byte_ms);
      }
      else rx_line[line_length++] = (char)byte;
    }
  }
  if (waiting_response &&
      (g_air_rx_overflow != overflow_at_start ||
       g_air_uart_error_count != uart_error_at_start ||
       g_air_rx_rearm_fail != rearm_at_start))
    Failed("RX overflow/UART error", now_ms);
  if (waiting_response && Elapsed(now_ms, response_at, response_timeout))
  {
    g_air_timeout_count++;
    Failed("TIMEOUT", now_ms);
  }
  if (echo_active && EchoTransportFault())
    Failed("payload transport fault", now_ms);
  if (echo_active && echo_finishing && !tx_busy)
  {
    PublishEcho(1U);
    g_air_stage = ST_IDLE;
    last_activity = now_ms;
  }
  if (!waiting_response && !echo_finishing &&
      (g_air_stage == ST_WAIT || g_air_stage == ST_RUN) &&
      Elapsed(now_ms, scheduled_at, schedule_delay))
    StartCommand(now_ms);
  if (!waiting_response && g_air_stage == ST_IDLE && g_air_test_pass &&
      Elapsed(now_ms, last_activity, HEARTBEAT_MS))
  {
    operation = OP_AT;
    command = CMD_AT;
    StartCommand(now_ms);
  }
}

HAL_StatusTypeDef Air780_AT_SubmitEcho(const char *line, uint32_t token)
{
  uint32_t i, length = 0U;
  if (line == NULL) return HAL_ERROR;
  while (length < AIR780_ECHO_LINE_SIZE && line[length] != '\0') length++;
  if (length < 12U || length >= AIR780_ECHO_LINE_SIZE ||
      strncmp(line, "AT+R7ECHO=\"", 11U) != 0 || line[length - 1U] != '\"')
    return HAL_ERROR;
  for (i = 11U; i + 1U < length; i++)
  {
    unsigned char byte = (unsigned char)line[i];
    if (byte < 32U || byte > 126U || byte == '\"' || byte == '\\') return HAL_ERROR;
  }
  if (!g_air_test_pass || !g_air_radio_off || g_air_stage != ST_IDLE ||
      waiting_response || tx_busy || echo_active || echo_result_pending)
    return HAL_BUSY;
  memcpy(echo_text, line, length + 1U);
  memset(&echo_result, 0, sizeof(echo_result));
  echo_result.token = token;
  echo_active = 1U;
  echo_seen = echo_finishing = 0U;
  echo_uart_start = g_air_uart_error_count;
  echo_overflow_start = g_air_rx_overflow;
  echo_rearm_start = g_air_rx_rearm_fail;
  echo_line_start = g_air_line_overflow;
  echo_tx_start = g_air_tx_fail_count;
  operation = OP_ECHO;
  command = CMD_ECHO_ON;
  waiting_response = 0U;
  g_air_stage = ST_RUN;
  Schedule(HAL_GetTick(), COMMAND_GAP_MS);
  return HAL_OK;
}

uint32_t Air780_AT_TakeEchoResult(Air780_EchoResult *result)
{
  if (result == NULL || !echo_result_pending) return 0U;
  *result = echo_result;
  echo_result_pending = 0U;
  return 1U;
}

uint32_t Air780_AT_CommandHandler(uint8_t byte)
{
  uint32_t now = HAL_GetTick();
  if (byte == '\r' || byte == '\n') return 1U;
  if (byte == 'h' || byte == 'H' || byte == '?')
  {
    Log("[AIR] h=help a=full retry t=AT v=ATI+CGMR c=CPIN? s=status; single ASCII key\r\n");
    return 1U;
  }
  if (byte == 's' || byte == 'S') { PrintStatus(); return 1U; }
  if (byte != 'a' && byte != 'A' && byte != 't' && byte != 'T' &&
      byte != 'v' && byte != 'V' && byte != 'c' && byte != 'C') return 0U;
  if (waiting_response || tx_busy || g_air_stage == ST_RUN)
  {
    Log("[AIR] BUSY: wait for current command/batch\r\n");
    return 1U;
  }
  if (byte == 'a' || byte == 'A')
  {
    StartSequence(now, COMMAND_GAP_MS);
    Log("[AIR] full local test requested\r\n");
    return 1U;
  }
  operation = (byte == 'v' || byte == 'V') ? OP_VERSION :
              (byte == 'c' || byte == 'C') ? OP_SIM : OP_AT;
  command = (operation == OP_VERSION) ? CMD_ATI :
            (operation == OP_SIM) ? CMD_SIM : CMD_AT;
  if (operation == OP_VERSION)
    ati_ok = version_ok = g_air_identity_ok = g_air_test_pass = 0U;
  g_air_stage = ST_RUN;
  Schedule(now, COMMAND_GAP_MS);
  return 1U;
}

void Air780_AT_RxCpltCallback(UART_HandleTypeDef *uart)
{
  uint32_t head, next;
  if (uart->Instance != UART4) return;
  g_air_rx_count++;
  head = rx_head;
  next = (head + 1U) % RX_QUEUE_SIZE;
  if (next == rx_tail) g_air_rx_overflow++;
  else
  {
    rx_queue[head].byte = rx_byte;
    rx_queue[head].ms = HAL_GetTick();
    __DMB();
    rx_head = next;
  }
  /* RxCplt can be called before HAL classifies ORE/FE/NE. Do not clear the
   * error by re-arming until HAL_UART_ErrorCallback has recorded it. */
  if (HAL_UART_GetError(uart) == HAL_UART_ERROR_NONE) ArmReceive();
}

void Air780_AT_TxCpltCallback(UART_HandleTypeDef *uart)
{
  if (uart->Instance == UART4) tx_busy = 0U;
}

void Air780_AT_ErrorCallback(UART_HandleTypeDef *uart)
{
  if (uart->Instance != UART4) return;
  g_air_uart_error_count++;
  g_air_last_uart_error = HAL_UART_GetError(uart);
  ArmReceive();
}

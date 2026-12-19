/* R8 host harness. Links the actual air780_mqtt.c, cloud_report.c and
 * rs485_probe_test.c. A simulated Air780EG AT firmware (with the broker that
 * stores what reaches the up topic) answers on UART4 and a simulated Modbus
 * probe answers on USART2. Bytes enter only through the real HAL RX
 * callbacks; the loop polls the modules in production order, one pass per
 * simulated millisecond. The simulator also enforces the protocol rules:
 * one AT transaction at a time, no forbidden commands, MCONNECT promptly
 * after CONNECT OK, TX buffers untouched while HAL owns them, no blocking
 * call from the network modules. */
#include "hal_host_stub.h"
#include "app_config.h"
#include "air780_mqtt.h"
#include "cloud_report.h"
#include "rs485_probe_test.h"
#include "usart.h"
#include "usart1_test.h"
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

GPIO_TypeDef host_gpiod;
USART_TypeDef host_usart1, host_usart2, host_uart4;
UART_HandleTypeDef huart1 = { USART1, HAL_UART_STATE_READY, 0U };
UART_HandleTypeDef huart2 = { USART2, HAL_UART_STATE_READY, 0U };
UART_HandleTypeDef huart4 = { UART4, HAL_UART_STATE_READY, 0U };
volatile uint32_t g_rs485_uart_init_status = HAL_OK, g_air_uart_init_status = HAL_OK;

static const char *scenario;
/* The offline MQTT receiver supplies this challenge via the loopback broker. */
static const char *test_ping = "ping_seq_1";
static uint32_t tick, tick0, in_net;

/* ---- failure reporting and captured CH340 log ------------------------ */
static char logs[8388608U];
static size_t log_length;

static void fail(const char *what, unsigned line)
{
  size_t from = (log_length > 30000U) ? log_length - 30000U : 0U;
  fprintf(stderr, "FAIL %s line %u: %s (elapsed=%lu online=%lu ok=%lu)\n--- log tail ---\n%s\n",
          scenario, line, what, (unsigned long)(tick - tick0),
          (unsigned long)Air780_Mqtt_IsOnline(), (unsigned long)g_cloud_ok, logs + from);
  exit(1);
}
#define CHECK(x) ((x) ? (void)0 : fail(#x, __LINE__))

/* Never export credentials, endpoint or MCONFIG, even on a simulator failure
 * or when the modem is echoing. Do not change the actual bytes sent on UART4. */
static int sensitive(const char *s)
{
  return strstr(s, "MCONFIG=") != NULL ||
         (CLOUD_MQTT_HOST[0] && strstr(s, CLOUD_MQTT_HOST)) ||
         (CLOUD_MQTT_USER[0] && strstr(s, CLOUD_MQTT_USER)) ||
         (CLOUD_MQTT_PASSWORD[0] && strstr(s, CLOUD_MQTT_PASSWORD));
}

static int due(uint32_t at);
static int json_get(const char *json, const char *key, char *out, size_t size);

static void violation(unsigned line, const char *format, ...)
{
  static char text[512];
  va_list args;
  va_start(args, format);
  vsnprintf(text, sizeof(text), format, args);
  va_end(args);
  fail(sensitive(text) ? "redacted modem command/endpoint mismatch" : text, line);
}

/* Records parsed from the firmware's own log lines, exactly as the PC
 * reconciliation tool reads a saved CH340 capture. */
#define SEQ_MAX 4096U
static char *local_payload[SEQ_MAX];
static uint32_t local_ok[SEQ_MAX], local_drop[SEQ_MAX], local_tx[SEQ_MAX], local_new;
static uint32_t local_new_at[SEQ_MAX];
static uint32_t offline_at[64], backoff_s[64], offline_count;
static uint32_t first_online, online_at[64], online_count;
static int online_seen;
/* Delivery time of the first genuine PUBACK the broker sent for each seq. */
static uint32_t puback_due[SEQ_MAX];
static uint8_t puback_set[SEQ_MAX];
/* The firmware announced an AT+MPUBEX resync: one CR may follow the data. */
static int flush_announced;
/* Every n-th log call is rejected (queue full) after being captured. */
static uint32_t log_reject_every, log_calls;

static char *copy_line(const char *text)
{
  size_t n = strcspn(text, "\r\n");
  char *copy = (char *)malloc(n + 1U);
  CHECK(copy != NULL);
  memcpy(copy, text, n);
  copy[n] = '\0';
  return copy;
}

/* "<prefix><number>" at the start of text. */
static int log_number(const char *text, const char *prefix, unsigned long *value)
{
  size_t n = strlen(prefix);
  char *end;
  if (strncmp(text, prefix, n) != 0) return 0;
  *value = strtoul(text + n, &end, 10);
  return end != text + n;
}

HAL_StatusTypeDef USART1_Log(const char *text)
{
  const char *safe = sensitive(text) ? "[SIM] modem configuration redacted\r\n" : text;
  size_t n = strlen(safe);
  unsigned long seq;
  const char *p;
  CHECK(log_length + n + 1U < sizeof(logs));
  memcpy(logs + log_length, safe, n + 1U);
  log_length += n;
  if (log_number(text, "[CLOUD][NEW] seq=", &seq))
  {
    p = strstr(text, " payload=");
    CHECK(p != NULL && seq > 0UL && seq < SEQ_MAX && local_payload[seq] == NULL);
    local_payload[seq] = copy_line(p + 9);
    local_new_at[seq] = tick;
    local_new++;
  }
  else if (log_number(text, "[CLOUD][OK] seq=", &seq))
  {
    /* OK only after a real PUBACK for this very seq reached the MCU. */
    CHECK(seq < SEQ_MAX && puback_set[seq] && due(puback_due[seq]));
    local_ok[seq]++;
  }
  else if (log_number(text, "[CLOUD][DROP] seq=", &seq))
  {
    CHECK(seq < SEQ_MAX);
    local_drop[seq]++;
  }
  else if (log_number(text, "[CLOUD][TX] seq=", &seq))
  {
    p = strstr(text, " try=");
    CHECK(p != NULL && seq < SEQ_MAX && strtoul(p + 5, NULL, 10) == local_tx[seq] + 1UL);
    local_tx[seq]++;
  }
  else if (strncmp(text, "[NET][ONLINE]", 13U) == 0)
  {
    if (!online_seen) first_online = tick - tick0;
    online_seen = 1;
    if (online_count < 64U) online_at[online_count++] = tick - tick0;
  }
  else if (strstr(text, "sending the announced AT+MPUBEX bytes") != NULL) flush_announced = 1;
  p = strstr(text, "full reconnect in ");
  if (p != NULL && offline_count < 64U)
  {
    offline_at[offline_count] = tick - tick0;
    backoff_s[offline_count++] = (uint32_t)strtoul(p + 18, NULL, 10);
  }
  if (log_reject_every != 0U && ++log_calls % log_reject_every == 0U) return HAL_BUSY;
  return HAL_OK;
}

static size_t occurrences(const char *word)
{
  size_t count = 0U;
  const char *found = logs;
  while ((found = strstr(found, word)) != NULL) { count++; found += strlen(word); }
  return count;
}

/* ---- simulated soil probe on USART2 (actual RS485 parser) ------------- */
typedef struct { uint16_t water, ec, ph; int16_t temp; } Truth;
enum { PROBE_OK = 0, PROBE_ABSENT, PROBE_CRC };
static Truth truth[8192];
static uint32_t truth_at[8192]; /* tick of each valid frame = firmware sample_ms */
static int probe_mode;
static uint32_t probe_tx, probe_pending, probe_frames, probe_last_tx, probe_max_gap;
static uint32_t probe_absent_from = 0xFFFFFFFFU, probe_absent_until;
static uint32_t crc_once, omit_version, malformed_puback;
static uint8_t *probe_rx;
static GPIO_PinState de;

/* Time passes 1 ms at a time; each ms runs the simulated interrupts, so UART4
 * bytes keep arriving while the RS485 code blocks, as on the MCU. */
static void advance(uint32_t ms);

static uint16_t crc16(const uint8_t *data, size_t length)
{
  uint16_t crc = 0xFFFFU;
  size_t i;
  unsigned bit;
  for (i = 0U; i < length; i++)
  {
    crc = (uint16_t)(crc ^ data[i]);
    for (bit = 0U; bit < 8U; bit++) crc = (uint16_t)((crc & 1U) ? (crc >> 1U) ^ 0xA001U : crc >> 1U);
  }
  return crc;
}

uint32_t HAL_GetTick(void) { return tick; }

void HAL_Delay(uint32_t ms)
{
  if (in_net) violation(__LINE__, "HAL_Delay(%lu) called from the network modules", (unsigned long)ms);
  advance(ms);
}

uint32_t HAL_UART_GetError(UART_HandleTypeDef *uart) { return uart->ErrorCode; }

void HAL_GPIO_WritePin(GPIO_TypeDef *port, uint16_t pin, GPIO_PinState state)
{
  uint8_t frame[13];
  uint32_t now = tick - tick0, n;
  uint16_t crc;
  size_t i;
  Truth t;
  CHECK(port == GPIOD && pin == GPIO_PIN_4);
  de = state;
  if (state != GPIO_PIN_RESET || !probe_pending) return;
  probe_pending = 0U;
  if (probe_mode == PROBE_ABSENT || (now >= probe_absent_from && now < probe_absent_until)) return;
  n = probe_tx;
  t.water = (uint16_t)(300U + (n * 7U) % 400U);
  t.temp = (int16_t)(-150 + (int)((n * 13U) % 500U));
  t.ec = (uint16_t)(100U + (n * 37U) % 2000U);
  t.ph = (uint16_t)(40U + n % 50U);
  frame[0] = 1U; frame[1] = 3U; frame[2] = 8U;
  frame[3] = (uint8_t)(t.water >> 8U); frame[4] = (uint8_t)t.water;
  frame[5] = (uint8_t)(((uint16_t)t.temp) >> 8U); frame[6] = (uint8_t)(uint16_t)t.temp;
  frame[7] = (uint8_t)(t.ec >> 8U); frame[8] = (uint8_t)t.ec;
  frame[9] = (uint8_t)(t.ph >> 8U); frame[10] = (uint8_t)t.ph;
  crc = crc16(frame, 11U);
  frame[11] = (uint8_t)crc; frame[12] = (uint8_t)(crc >> 8U);
  if (probe_mode == PROBE_CRC || (crc_once && n == 8U)) frame[12] ^= 1U;
  else
  {
    probe_frames++;
    CHECK(probe_frames < 8192U);
    truth[probe_frames] = t;
    truth_at[probe_frames] = tick;
  }
  for (i = 0U; i < sizeof(frame); i++)
  {
    CHECK(probe_rx != NULL && huart2.RxState == HAL_UART_STATE_BUSY_RX);
    *probe_rx = frame[i];
    huart2.RxState = HAL_UART_STATE_READY;
    RS485_Probe_RxCpltCallback(&huart2);
  }
}

HAL_StatusTypeDef HAL_UART_Transmit(UART_HandleTypeDef *uart, uint8_t *data, uint16_t size, uint32_t timeout_ms)
{
  static const uint8_t expected[8] = { 1U, 3U, 0U, 0U, 0U, 4U, 0x44U, 9U };
  if (in_net) violation(__LINE__, "blocking HAL_UART_Transmit called from the network modules");
  CHECK(uart == &huart2 && size == 8U && de == GPIO_PIN_SET && timeout_ms <= 100U);
  CHECK(memcmp(data, expected, 8U) == 0);
  if (probe_tx > 0U && tick - probe_last_tx > probe_max_gap) probe_max_gap = tick - probe_last_tx;
  probe_last_tx = tick;
  probe_tx++;
  advance(17U); /* 8 bytes at 4800 bit/s */
  probe_pending = 1U;
  return HAL_OK;
}

/* ---- simulated Air780EG AT firmware (V1182) and the MQTT broker -------- */
#define NEVER 0xFFFFFFFFU
#define OUT_MAX 1048576U
#define CMD_MAX 40000U
#define UP_MAX 8192U

typedef struct
{
  /* sim: 1 READY, 2 not inserted, 3 PIN required, 4 busy until sim_ready_at */
  int sim, cme_numeric, reg_stat, cereg_n, initial_cfun, cfun_stuck, mpubex, mpubex_refuse;
  /* cereg_urc: a "+CEREG: 1" URC precedes every query answer while searching.
   * initial_session: MCU-only reset, the module kept its link and session. */
  int echo_always, fragment, cereg_urc, initial_session;
  /* boot_ms: power-up until RDY; input is ignored meanwhile. */
  uint32_t boot_ms, sim_ready_at, reg_after, silent_until;
  uint32_t tcp_fail, tcp_silent, connack_error, connack_silent, suback_silent;
  uint32_t puback_drop_every, puback_late_every, pub_error_from, pub_error_count, restart_on_publish;
  uint32_t msub_crlf_on_publish, msub_closed_on_publish, msub_long_on_publish;
  uint32_t burst_on_publish, long_line_on_publish, ore_on_publish, stale_puback_on_publish;
  uint32_t noise_on_publish;
  /* The first command starting with slow_prefix sent after slow_after ms
   * answers after slow_ms. */
  uint32_t slow_after, slow_ms;
  /* nth AT+MPUBEX: no answer at all / CLOSED then ERROR instead of '>' /
   * data mode entered but the '>' prompt is lost on the wire. */
  uint32_t silent_on_mpubex, closed_on_mpubex, prompt_lost_on_mpubex;
  /* R8S 2026-11-29 real-board fault: from the nth publish the module's MQTT
   * stack wedges. That publish reaches the broker but the module prints OK
   * then ERROR; afterwards MPUB/MDISCONNECT answer +CME ERROR: 767,
   * MQTTSTATU still says 1 and MCONNECT gets OK but never CONNACK OK. TCP
   * (MIPSTART/CONNECT OK) keeps working. Only a reboot clears it.
   * reset_refused: AT+RESET answers ERROR and the module stays wedged. */
  uint32_t wedge_on_publish;
  int reset_refused, reset_ok_lost;
  const char *ore_prefix, *hold_prefix, *slow_prefix;
} Config;

static Config cfg;

#if CLOUD_G2_ENABLED
#define TEST_ACK_TOPIC "ws/test/" CLOUD_ID_SUFFIX "/ack"
#define TEST_EVENT_ID "1234abcd-1"
#define TEST_SAVED "saved:" CLOUD_DEVICE_ID ":" TEST_EVENT_ID
/* Invented fixes around 60 N. The component medians of all twelve are
 * (60,2). #7 is nearest in unweighted degrees, but #6/#8/#9 are nearest
 * in longitude-scaled distance. HDOP rules out #6; index rules out #9.
 * The far-away #12 has the best HDOP and must NOT become the final fix. */
#define BINS 12U
typedef struct { int lat, lon, hdop, sats; } Position;
static const Position positions[BINS] = {
  {-100,-100,150,7},{-80,-80,160,8},{-60,-60,170,9},{-40,-40,180,7},
  {-20,-20,190,8},{0,12,180,9},{8,0,80,7},{0,12,90,8},{0,12,90,9},
  {40,0,110,7},{80,0,110,8},{6000000,5000000,10,9}
};
static struct {
  int power, periodic, ack_subscribed, sent_saved;
  uint32_t next_urc, reports, first_fix, locations, first_location, ack_due, off_failed_at;
  uint32_t samples[BINS], receipt_due[BINS], attempts, queries;
  const char *first_payload, *sample_payload[BINS];
} gps;
static int is(const char *name);
static int type_is(const char *payload, const char *expected)
{
  char type[32];
  return json_get(payload, "type", type, sizeof(type)) && strcmp(type, expected) == 0;
}
static int location_msg(const char *payload) { return type_is(payload, "location"); }
static int sample_msg(const char *payload) { return type_is(payload, "location_sample"); }
static int sparse(void) { return is("g2_sparse") || is("g2_insufficient"); }
static unsigned valid_slot(unsigned i)
{
  return !sparse() || i == 1 || i == 4 || i == 6 || i == 7 || i == 9 || (i == 12 && !is("g2_insufficient"));
}
static void epoch(char *utc, unsigned sec)
{
  snprintf(utc, 16, "2042010203%02u%02u", sec / 60U, sec % 60U);
}
#endif

static struct
{
  int echo, cmee, cfun, tcp, session, subscribed, booting, data_mode, after_data;
  int final_set, connect_ok_pending, wedged;
  uint32_t resets;
  uint32_t radio_on_at, sim_ready_tick, boot_done_at, connect_ok_at, final_due;
  uint32_t data_left, publishes, restarts, mipclose_ok, mconnect_gap_max, urcs, ores;
  uint32_t downlinks_sent, downlinks_undeliverable;
  uint32_t last_cmd_at, connack_at, suback_at, junk_lines;
  size_t length, data_length;
  char line[4096], data[4200];
} modem;

static struct { uint32_t at; uint8_t byte; } out_q[OUT_MAX];
static uint32_t out_head, out_tail, out_last;
static uint8_t *air_rx;
static uint32_t rng = 20261123U;
static int ore_prefix_used, hold_used, slow_used;
static uint32_t abort_count, tx_starts;

static struct
{
  int busy, hold, delivered;
  uint8_t *data;
  uint16_t size;
  uint8_t snap[1200];
  uint32_t rx_at, done_at;
} tx4;

static char *cmd_text[CMD_MAX];
static uint32_t cmd_at[CMD_MAX], ncmd;
static char *up_msg[UP_MAX];
static uint32_t up_at[UP_MAX], nup;

typedef void (*Action)(void);
static struct { uint32_t at; Action fn; int used; } actions[32];

static char *copy_text(const char *text)
{
  size_t n = strlen(text);
  char *copy = (char *)malloc(n + 1U);
  CHECK(copy != NULL);
  memcpy(copy, text, n + 1U);
  return copy;
}

static uint32_t rnd(uint32_t n)
{
  rng = rng * 1103515245U + 12345U;
  return (rng >> 16) % n;
}

/* Wrap-safe: has absolute tick <at> been reached? */
static int due(uint32_t at)
{
  return (int32_t)(tick - at) >= 0;
}

static int starts(const char *text, const char *prefix)
{
  return strncmp(text, prefix, strlen(prefix)) == 0;
}

static void schedule_action(uint32_t delay, Action fn)
{
  uint32_t i;
  for (i = 0U; i < 32U; i++)
  {
    if (!actions[i].used)
    {
      actions[i].used = 1;
      actions[i].at = tick + delay;
      actions[i].fn = fn;
      return;
    }
  }
  fail("no free simulator action slot", __LINE__);
}

static void push_byte(uint32_t at, uint8_t byte)
{
  uint32_t next = (out_head + 1U) % OUT_MAX;
  CHECK(next != out_tail);
  out_q[out_head].at = at;
  out_q[out_head].byte = byte;
  out_head = next;
  out_last = at;
}

/* Bytes leave in order, never before tick + delay or before earlier output.
 * Fragment mode splits them into 1..8 byte pieces spread over the next ms;
 * otherwise a whole response arrives in one burst (several lines at once). */
static void emit_raw(const char *text, size_t n, uint32_t delay)
{
  uint32_t at = tick + delay;
  size_t i, chunk = 0U;
  if ((int32_t)(out_last - at) > 0) at = out_last;
  for (i = 0U; i < n; i++)
  {
    if (cfg.fragment && chunk == 0U)
    {
      chunk = 1U + rnd(8U);
      at += rnd(3U);
    }
    if (chunk > 0U) chunk--;
    push_byte(at, (uint8_t)text[i]);
  }
}

static uint32_t latency(void)
{
  return cfg.fragment ? rnd(20U) : 10U;
}

/* Benign URCs a real module may print at any time between lines. "+CEREG: 1"
 * is the n=1 URC form: one field only, so it must not be read as <stat>. */
static void emit_line(const char *text, uint32_t delay)
{
  static const char *const urcs[] = { "+CGEV: ME PDN ACT 1", "+NITZ: 26/11/23,05:00:00+32,0",
                                      "+CEREG: 1", "SMS READY" };
  static char buffer[4400];
  int n;
  if (cfg.fragment && rnd(6U) == 0U)
  {
    n = snprintf(buffer, sizeof(buffer), "\r\n%s\r\n", urcs[rnd(4U)]);
    emit_raw(buffer, (size_t)n, delay);
    modem.urcs++;
  }
  n = snprintf(buffer, sizeof(buffer), "\r\n%s\r\n", text);
  CHECK(n > 0 && (size_t)n < sizeof(buffer));
  emit_raw(buffer, (size_t)n, delay);
}

static void emit_final(const char *text, uint32_t delay)
{
  emit_line(text, delay);
  modem.final_set = 1;
  modem.final_due = out_last;
}

#if CLOUD_G2_ENABLED
/* Deliver whole spontaneous lines at a known foreground UART poll, between
 * AT responses. G2 cases do not fragment modem replies. This removes UART
 * queue latency from the independent oracle for the half-open bin edges. */
static void observation(const char *text)
{
  size_t i;
  for (i = 0; text[i]; ++i) {
    CHECK(air_rx != NULL && huart4.RxState == HAL_UART_STATE_BUSY_RX);
    *air_rx = (uint8_t)text[i]; huart4.RxState = HAL_UART_STATE_READY;
    Air780_Mqtt_RxCpltCallback(&huart4);
  }
}
/* CSV columns follow V1182 (+UGNSINF, not the solicited +CGNSINF). */
static void gnss_report(void)
{
  static const struct { const char *run, *fix, *lat, *lon, *mode, *hdop, *used; } invalid[] = {
    {"0","1","1.000001","2.000002","3","0.1","7"},
    {"1","0","1.000001","2.000002","3","0.1","7"},
    {"1","1","1.000001","2.000002","2","0.1","7"},
    {"1","1","","2.000002","3","0.1","7"},
    {"1","1","91.0","2.000002","3","0.1","7"},
    {"1","1","1.000001","-181.0","3","0.1","7"},
    {"1","1","1.000001","2.000002","3","","7"},
    {"1","1","1.000001","2.000002","3","oops","7"},
    {"1","1","1.000001","2.000002","3","100.0","7"},
    {"1","1","1.000001","2.000002","3","0.0","7"},
    {"1","1","1.000001","2.000002","3","0.1",""},
    {"1","1","1.000001","2.000002","3","0.1","3"}
  };
  unsigned n = gps.reports++, bad_count = (unsigned)(sizeof(invalid)/sizeof(invalid[0]));
  unsigned start = is("g2_fix_validity") ? bad_count + 2U : 0U, step, slot;
  const char *run = "1", *fix = "1", *lat = "1.000001", *lon = "2.000002";
  const char *mode = "3", *hdop = "2.3", *used = "6", *fraction = ".000";
  char text[256], utc[16], coord[2][20], accuracy[12], sats[8];
  epoch(utc, n * 5U);
  if (is("g2_no_fix") || is("g2_reset_search_timeout")) { fix = "0"; lat = lon = hdop = used = ""; mode = "1"; }
  else if (n < start) {
    utc[7] = '1'; /* pre-acquisition rows precede every test-series epoch */
    if (n < bad_count) {
      run = invalid[n].run; fix = invalid[n].fix; lat = invalid[n].lat; lon = invalid[n].lon;
      mode = invalid[n].mode; hdop = invalid[n].hdop; used = invalid[n].used;
    } else if (n == bad_count) strcpy_s(utc, sizeof(utc), "20420230040000");
    else { observation("\r\n+UGNSINF: 1,1,20420102040001.000,1.0,2.0,10,0,0,3,,0.1\r\n"); return; }
  } else {
    Position p;
    step = n - start; slot = step / 2U + 1U;
    if (!step) { gps.first_fix = tick; gps.next_urc = tick + 5000U; }
    if (is("g2_boundary") && step == 2U) CHECK(tick == gps.first_fix + 10000U);
    /* The first row at +120s must not overwrite #12. */
    if (step > 24U) return;
    p = positions[(slot-1U) % BINS];
    epoch(utc, step * 5U);
    if (sparse()) {
      if (slot == 3 || slot == 11 || (slot == 12 && is("g2_insufficient"))) return; /* no URCs */
      if (slot == 2 || slot == 10) epoch(utc, slot == 2 ? 5U : 75U); /* replay/backward */
      if ((slot == 5 || slot == 7 || slot == 8) && step % 2U) {
        fix = "0"; mode = "1";
        if (slot == 7) epoch(utc, 55U); /* stale no-fix does not clear #7 */
        if (slot == 8) { *utc = '\0'; fraction = ""; }
      }
      if (slot == 9 && step % 2U) { observation("\r\n+UGNSINF: garbage\r\n"); return; }
    }
    if (is("g2_boundary") && slot == 2 && step % 2U) return; /* only row at +10s */
    if (!(step % 2U) && !(sparse() && (slot == 7 || slot == 9)) && !(is("g2_boundary") && slot == 2))
      p.lat += 1000000; /* provisional candidate; replace at +5s, not averaged */
    p.lat += 60000000; p.lon += 2000000;
    snprintf(coord[0], sizeof(coord[0]), "%d.%06d", p.lat / 1000000, p.lat % 1000000);
    snprintf(coord[1], sizeof(coord[1]), "%d.%06d", p.lon / 1000000, p.lon % 1000000);
    snprintf(accuracy, sizeof(accuracy), "%d.%02d", p.hdop / 100, p.hdop % 100);
    snprintf(sats, sizeof(sats), "%d", p.sats);
    lat = coord[0]; lon = coord[1]; hdop = accuracy; used = sats;
  }
  snprintf(text, sizeof(text), "\r\n+UGNSINF: %s,%s,%s%s,%s,%s,10,0,0,%s,,%s,2.0,1.5,,15,%s,0,,44,,\r\n",
           run, fix, utc, fraction, lat, lon, mode, hdop, used);
  observation(text);
}

static int gnss_command(const char *cmd, uint32_t d)
{
  if (strcmp(cmd, "AT+CGNSPWR=1") == 0) { CHECK(!gps.power); gps.power = 1; }
  else if (strcmp(cmd, "AT+CGNSURC=5") == 0)
  {
    CHECK(gps.power);
    if (is("g2_gnss_error")) { emit_final("ERROR", d); return 1; }
    gps.periodic = 1; gps.next_urc = is("g2_first_fix_late") ? tick0 + 598000U : tick + 5000U;
  }
  else if (strcmp(cmd, "AT+CGNSURC=0") == 0)
  {
    CHECK(gps.sent_saved && due(gps.ack_due));
    gps.periodic = 0;
  }
  else if (strcmp(cmd, "AT+CGNSPWR=0") == 0)
  {
    CHECK(gps.sent_saved && due(gps.ack_due) && !gps.periodic);
    ++gps.attempts;
    if (gps.off_failed_at) CHECK(gps.queries == gps.attempts-1U && tick - gps.off_failed_at >= 10000U);
    if (is("g2_poweroff_exhausted") || (gps.attempts == 1U && (is("g2_poweroff_retry") ||
        is("g2_poweroff_unknown") || is("g2_poweroff_already_off")))) {
      gps.off_failed_at = tick;
      if (is("g2_poweroff_already_off")) gps.power = 0; /* acted, then returned ERROR */
      emit_final("ERROR", d); return 1;
    }
    gps.power = 0;
  }
  else if (strcmp(cmd, "AT+CGNSPWR?") == 0) {
    CHECK(gps.off_failed_at && tick - gps.off_failed_at < 10000U && ++gps.queries == gps.attempts);
    if (is("g2_poweroff_unknown")) emit_line("+CGNSPWR: 7", d);
    else emit_line(gps.power ? "+CGNSPWR: 1" : "+CGNSPWR: 0", d);
  }
  else return 0;
  emit_final("OK", d); return 1;
}
#endif

static void sim_link_close(int urc)
{
  modem.tcp = modem.session = modem.subscribed = 0;
  modem.connect_ok_pending = 0;
  if (urc) emit_line("CLOSED", 0U);
}

/* Reboot: queued output is lost, nothing is answered for 2 s, then RDY. */
static void sim_restart(void)
{
  out_tail = out_head;
  out_last = tick;
  modem.booting = 1;
  modem.boot_done_at = tick + 2000U;
  modem.echo = 1;
  modem.cmee = 0;
  modem.cfun = cfg.initial_cfun; /* boots with its configured default */
  modem.radio_on_at = tick + 2000U;
  modem.tcp = modem.session = modem.subscribed = modem.data_mode = 0;
  modem.connect_ok_pending = modem.final_set = modem.after_data = 0;
  modem.length = 0U;
  modem.wedged = 0;
#if CLOUD_G2_ENABLED
  gps.power = gps.periodic = gps.ack_subscribed = 0;
#endif
  modem.restarts++;
}

/* Expected receipt text for every ping actually delivered, in order. Same
 * rule as the firmware: keep [A-Za-z0-9_.:-], others become '_', 40 max. */
static char *pong_expected[64];
static uint32_t pong_ping_at[64], npong_expected;

static char *sanitized(const char *in)
{
  char out[41];
  size_t i;
  char c;
  for (i = 0U; i < 40U && in[i] != '\0'; i++)
  {
    c = in[i];
    out[i] = (char)(((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
                     c == '_' || c == '.' || c == ':' || c == '-') ? c : '_');
  }
  out[i] = '\0';
  return copy_text(out);
}

static void sim_downlink(const char *payload, int fullwidth)
{
  /* UTF-8 full-width colon, as printed in the official MSUB table. Kept out
   * of the format string: MSVC on code page 936 would read 0x9A and the
   * following '%' as one GBK character and mis-check the arguments. */
  static const unsigned char fullwidth_colon[] = { 0xEFU, 0xBCU, 0x9AU, 0x00U };
  static char text[1024];
  if (!modem.session || !modem.subscribed)
  {
    modem.downlinks_undeliverable++;
    return;
  }
  if (fullwidth)
    snprintf(text, sizeof(text), "+MSUB%s%s,%u,%s", (const char *)fullwidth_colon, CLOUD_TOPIC_DOWN,
             (unsigned)strlen(payload), payload);
  else
    snprintf(text, sizeof(text), "+MSUB: \"%s\",%u byte,%s", CLOUD_TOPIC_DOWN,
             (unsigned)strlen(payload), payload);
  emit_line(text, 0U);
  modem.downlinks_sent++;
  if (strncmp(payload, "ping", 4U) == 0)
  {
    CHECK(npong_expected < 64U);
    pong_ping_at[npong_expected] = tick - tick0;
    pong_expected[npong_expected++] = sanitized(payload);
  }
}

static void emit_msub(const char *payload, uint32_t delay)
{
  static char text[1024];
  snprintf(text, sizeof(text), "+MSUB: \"%s\",%u byte,%s", CLOUD_TOPIC_DOWN,
           (unsigned)strlen(payload), payload);
  emit_line(text, delay);
}

static void inject_ore(void)
{
  huart4.ErrorCode = HAL_UART_ERROR_ORE;
  huart4.RxState = HAL_UART_STATE_READY;
  in_net = 1U;
  Air780_Mqtt_ErrorCallback(&huart4);
  in_net = 0U;
  modem.ores++;
}

static uint32_t reg_base(void)
{
  return ((int32_t)(modem.sim_ready_tick - modem.radio_on_at) > 0) ? modem.sim_ready_tick : modem.radio_on_at;
}

/* The network has answered: CEREG then reports cfg.reg_stat. */
static int reg_time(void)
{
  return modem.cfun == 1 && cfg.sim == 1 && cfg.reg_after != NEVER && due(reg_base() + cfg.reg_after);
}

static int registered(void)
{
  return reg_time() && (cfg.reg_stat == 1 || cfg.reg_stat == 5);
}

static int attached(void)
{
  return registered() && due(reg_base() + cfg.reg_after + 500U);
}

static void record_command(const char *cmd)
{
  CHECK(ncmd < CMD_MAX);
  cmd_text[ncmd] = copy_text(cmd);
  cmd_at[ncmd++] = tick - tick0;
}

static uint32_t count_cmd(const char *prefix)
{
  uint32_t i, n = 0U;
  for (i = 0U; i < ncmd; i++) if (starts(cmd_text[i], prefix)) n++;
  return n;
}

/* Elapsed ms of the first command at or after <from> that equals <text>
 * (exact) or starts with it; NEVER if there is none. */
static uint32_t first_cmd_after(const char *text, int exact, uint32_t from)
{
  uint32_t i;
  for (i = 0U; i < ncmd; i++)
    if (cmd_at[i] >= from && (exact ? strcmp(cmd_text[i], text) == 0 : starts(cmd_text[i], text)))
      return cmd_at[i];
  return NEVER;
}

static void broker_store(const char *payload)
{
  CHECK(nup < UP_MAX);
  up_msg[nup] = copy_text(payload);
  up_at[nup++] = tick - tick0;
}

/* Earliest time a line emitted now with <delay> can reach the MCU. */
static uint32_t earliest(uint32_t delay)
{
  uint32_t at = tick + delay;
  return ((int32_t)(out_last - at) > 0) ? out_last : at;
}

/* seq of a report payload; 0 for receipts. */
static uint32_t report_seq_of(const char *payload)
{
  char field[16];
  if (strncmp(payload, "hello_seq_", 10U) == 0) return (uint32_t)strtoul(payload + 10, NULL, 10);
  if (strncmp(payload, "{\"v\":1,\"device_id\"", 18U) == 0 && json_get(payload, "seq", field, sizeof(field)))
    return (uint32_t)strtoul(field, NULL, 10);
  return 0U;
}

/* A genuine PUBACK for this publish; remembers when it can first be seen. */
static void puback(uint32_t seq, uint32_t delay)
{
  uint32_t at = earliest(delay);
  emit_line("PUBACK", delay);
  if (seq == 0U || seq >= SEQ_MAX) return;
  if (!puback_set[seq] || (int32_t)(puback_due[seq] - at) > 0) puback_due[seq] = at;
  puback_set[seq] = 1U;
}

#if CLOUD_G2_ENABLED
static void application_ack(const char *topic, const char *value, uint32_t delay)
{
  char text[256];
  CHECK(modem.session && gps.ack_subscribed && due(modem.suback_at));
  snprintf(text, sizeof(text), "+MSUB: \"%s\",%u byte,%s", topic, (unsigned)strlen(value), value);
  emit_line(text, delay);
  if (gps.locations && !strcmp(topic, TEST_ACK_TOPIC) && !strcmp(value, TEST_SAVED))
  { gps.sent_saved = 1; gps.ack_due = out_last; }
}

static void cut_series_link(void) { cfg.tcp_fail = 2; sim_link_close(1); }

/* Model receipts separately from MQTT PUBACK. Enforce one stable message per
 * index, sent only after the slot closed and its predecessor was receipted. */
static void sample_received(const char *payload)
{
  char index_text[12], receipt[128];
  unsigned i;
  CHECK(gps.first_fix && !gps.locations && json_get(payload, "index", index_text, sizeof(index_text)));
  i = (unsigned)strtoul(index_text, NULL, 10);
  CHECK(i >= 1U && i <= BINS && tick - gps.first_fix >= i * 10000U);
  if (i > 1U) CHECK(gps.receipt_due[i-2] && due(gps.receipt_due[i-2]));
  if (++gps.samples[i-1] == 1U) {
    gps.sample_payload[i-1] = copy_text(payload);
    if (!is("g2_offline_fix") && !is("g2_series_link_loss") && !is("g2_lost_receipt"))
      CHECK(tick - gps.first_fix < i * 10000U + 5000U);
  } else CHECK(strcmp(gps.sample_payload[i-1], payload) == 0);
  snprintf(receipt, sizeof(receipt), "sample_saved:%s:%s:%u", CLOUD_DEVICE_ID, TEST_EVENT_ID, i);
  if (is("g2_series_link_loss") && i == 3U && gps.samples[i-1] == 1U) {
    puback(0U, 150U); schedule_action(200U, cut_series_link); return;
  }
  if (is("g2_lost_receipt") && i == BINS && gps.samples[i-1] == 1U) {
    puback(0U, 150U);
    application_ack(TEST_ACK_TOPIC, TEST_SAVED, 300U); /* not the final publication yet */
    application_ack(CLOUD_TOPIC_DOWN, receipt, 600U);
    application_ack(TEST_ACK_TOPIC, "sample_saved:" CLOUD_DEVICE_ID ":" TEST_EVENT_ID ":11", 900U);
    application_ack(TEST_ACK_TOPIC, "sample_saved:" CLOUD_DEVICE_ID ":1234abcd-2:12", 1200U);
    return;
  }
  if (is("g2_early_ack")) {
    application_ack(TEST_ACK_TOPIC, receipt, 60U); gps.receipt_due[i-1] = out_last;
    puback(0U, 150U);
  } else {
    puback(0U, 150U);
    application_ack(TEST_ACK_TOPIC, receipt, 350U); gps.receipt_due[i-1] = out_last;
  }
}

static void location_received(const char *payload)
{
  if (gps.first_fix) CHECK(gps.receipt_due[BINS-1] && due(gps.receipt_due[BINS-1]));
  CHECK(modem.subscribed && gps.ack_subscribed && due(modem.suback_at));
  if (!gps.locations)
  {
    gps.first_location = tick - tick0; gps.first_payload = copy_text(payload);
  }
  else CHECK(strcmp(gps.first_payload, payload) == 0);
  gps.locations++;
}
#endif

static void handle_publish(const char *payload)
{
  static char text[600];
  uint32_t d = latency(), n = ++modem.publishes, seq;
  if (cfg.restart_on_publish == n)
  {
    sim_restart();
    return;
  }
  if (cfg.pub_error_count > 0U && n >= cfg.pub_error_from && n < cfg.pub_error_from + cfg.pub_error_count)
  {
    emit_final("ERROR", d);
    return;
  }
#if CLOUD_G2_ENABLED
  CHECK(gps.ack_subscribed && due(modem.suback_at));
  if (is("g2_reset_pending") && !gps.locations && location_msg(payload)) cfg.wedge_on_publish = n;
#endif
  if (cfg.wedge_on_publish == n)
  {
#if CLOUD_G2_ENABLED
    if (location_msg(payload)) location_received(payload);
#endif
    /* As observed: stored by the broker, OK then a bare ERROR, no PUBACK. */
    broker_store(payload);
    modem.wedged = 1;
    emit_final("OK", d);
    emit_line("ERROR", 150U);
    return;
  }
  broker_store(payload);
  if (cfg.ore_on_publish == n) schedule_action(2U, inject_ore);
  if (cfg.burst_on_publish == n)
  {
    memset(text, 'X', 550U);
    emit_raw(text, 550U, d);
    emit_raw(text, 550U, d);
    emit_raw(text, 550U, d);
    emit_raw(text, 550U, d);
  }
  if (cfg.long_line_on_publish == n)
  {
    memset(text, 'X', 590U);
    text[590] = '\0';
    emit_line(text, d);
  }
  if (cfg.noise_on_publish == n) emit_line("\x01\x02junk\x7f", d);
  if (cfg.msub_crlf_on_publish == n) emit_msub("x\r\nERROR\r\ny", d);
  if (cfg.msub_closed_on_publish == n) emit_msub("a\r\nCLOSED\r\nb", d);
  if (cfg.msub_long_on_publish == n)
  {
    memset(text, 'A', 500U);
    text[500] = '\0';
    emit_msub(text, d);
  }
  if (cfg.stale_puback_on_publish == n)
  {
    /* A stray PUBACK before this OK; this publish's own PUBACK never comes. */
    emit_line("PUBACK", 0U);
    emit_final("OK", d);
    return;
  }
  emit_final("OK", d);
  if (malformed_puback && n == 1U)
  {
    emit_line("PUBACK error", 150U);
    return;
  }
  seq = report_seq_of(payload);
#if CLOUD_G2_ENABLED
  if (sample_msg(payload)) { sample_received(payload); return; }
  if (location_msg(payload))
  {
    location_received(payload);
    if (gps.locations == 1U && is("g2_early_ack")) application_ack(TEST_ACK_TOPIC, TEST_SAVED, 60U);
    puback(0U, 150U);
    if (is("g2_lost_receipt") && gps.locations == 1U)
    {
      /* No valid app receipt: even a genuine PUBACK, a byte-identical
       * ordinary downlink or a plausible saved receipt must not finish G2. */
      application_ack(CLOUD_TOPIC_DOWN, TEST_SAVED, 300U);
      application_ack(TEST_ACK_TOPIC, "saved:" CLOUD_DEVICE_ID ":1234abcd-2", 600U);
      application_ack(TEST_ACK_TOPIC, "saved:ws_dev_other:" TEST_EVENT_ID, 900U);
      application_ack("ws/test/other/ack", TEST_SAVED, 1200U);
    }
    else if (!(is("g2_reset_pending") && modem.restarts == 0U) && !is("g2_early_ack"))
      application_ack(TEST_ACK_TOPIC, TEST_SAVED, 350U);
    return;
  }
#endif
  if (cfg.puback_late_every != 0U && n % cfg.puback_late_every == 0U) puback(seq, 5500U);
  else if (cfg.puback_drop_every == 0U || n % cfg.puback_drop_every != 0U) puback(seq, 150U);
}

/* AT+MPUB message rule: \22 quote, \5C backslash, \0D CR, \0A LF. */
static int hex2(const char *p, unsigned *value)
{
  unsigned i, v = 0U, digit;
  for (i = 0U; i < 2U; i++)
  {
    if (p[i] >= '0' && p[i] <= '9') digit = (unsigned)(p[i] - '0');
    else if (p[i] >= 'A' && p[i] <= 'F') digit = (unsigned)(p[i] - 'A') + 10U;
    else if (p[i] >= 'a' && p[i] <= 'f') digit = (unsigned)(p[i] - 'a') + 10U;
    else return 0;
    v = v * 16U + digit;
  }
  *value = v;
  return 1;
}

static void mpub(const char *cmd, uint32_t d)
{
  static const char prefix[] = "AT+MPUB=\"" CLOUD_TOPIC_UP "\",1,0,\"";
  static char decoded[4200];
  const char *body;
  size_t i, n, k = 0U;
  unsigned value = 0U;
  if (!starts(cmd, prefix)) violation(__LINE__, "MPUB topic/qos/retain wrong: %s", cmd);
  body = cmd + strlen(prefix);
  n = strlen(body);
  if (n < 2U || body[n - 1U] != '"') violation(__LINE__, "MPUB message not closed by a quote: %s", cmd);
  for (i = 0U; i + 1U < n; i++)
  {
    if (body[i] == '"') violation(__LINE__, "raw quote inside the MPUB message: %s", cmd);
    if (body[i] == '\\')
    {
      if (i + 3U >= n || !hex2(body + i + 1U, &value) ||
          (value != 0x22U && value != 0x5CU && value != 0x0DU && value != 0x0AU))
        violation(__LINE__, "bad MPUB escape at %u: %s", (unsigned)i, cmd);
      decoded[k++] = (char)value;
      i += 2U;
    }
    else decoded[k++] = body[i];
  }
  decoded[k] = '\0';
  if (modem.wedged)
  {
    emit_final("+CME ERROR: 767", d);
    return;
  }
  if (!modem.session)
  {
    emit_final("ERROR", d);
    return;
  }
  if (!modem.subscribed || !due(modem.suback_at)) violation(__LINE__, "publish before SUBACK");
  handle_publish(decoded);
}

static void mpubex(const char *cmd, uint32_t d)
{
  static const char prefix[] = "AT+MPUBEX=\"" CLOUD_TOPIC_UP "\",1,0,";
  char *end;
  unsigned long length;
  uint32_t n;
  if (!starts(cmd, prefix)) violation(__LINE__, "MPUBEX topic/qos/retain wrong: %s", cmd);
  length = strtoul(cmd + strlen(prefix), &end, 10);
  if (*end != '\0' || length < 1UL || length > 4100UL) violation(__LINE__, "MPUBEX length: %s", cmd);
  n = count_cmd("AT+MPUBEX=\"");
  if (cfg.silent_on_mpubex == n) return;
  if (cfg.closed_on_mpubex == n)
  {
    sim_link_close(1);
    emit_final("ERROR", d + 50U);
    return;
  }
  if (cfg.mpubex_refuse || !modem.session)
  {
    emit_final("ERROR", d);
    return;
  }
  if (!modem.subscribed || !due(modem.suback_at)) violation(__LINE__, "publish before SUBACK");
  if (cfg.prompt_lost_on_mpubex != n) emit_raw("> ", 2U, 20U); /* prompt without CR/LF */
  modem.data_mode = 1;
  modem.data_left = (uint32_t)length;
  modem.data_length = 0U;
}

static void mipstart(const char *cmd, uint32_t d)
{
  if (strcmp(cmd, "AT+MIPSTART=\"" CLOUD_MQTT_HOST "\",\"" CLOUD_MQTT_PORT "\"") != 0)
    violation(__LINE__, "MIPSTART server: %s", cmd);
  if (!attached()) violation(__LINE__, "MIPSTART before CEREG registration and CGATT attach");
  if (modem.tcp)
  {
    emit_final("OK", d);
    emit_line("ALREADY CONNECT", d);
    return;
  }
  emit_final("OK", d);
  if (cfg.tcp_fail > 0U)
  {
    cfg.tcp_fail--;
    emit_line("STATE: IP INITIAL", 800U);
    emit_line("CONNECT FAIL", 800U);
  }
  else if (cfg.tcp_silent > 0U) cfg.tcp_silent--;
  else
  {
    emit_line("CONNECT OK", 600U);
    modem.tcp = 1;
    modem.connect_ok_at = out_last;
    modem.connect_ok_pending = 1;
  }
}

static void mconnect(const char *cmd, uint32_t d)
{
  uint32_t gap;
  if (strcmp(cmd, "AT+MCONNECT=1,60") != 0) violation(__LINE__, "MCONNECT parameters: %s", cmd);
  if (modem.tcp && !due(modem.connect_ok_at)) violation(__LINE__, "MCONNECT sent before CONNECT OK");
  if (modem.connect_ok_pending)
  {
    gap = tick - modem.connect_ok_at;
    if (gap > modem.mconnect_gap_max) modem.mconnect_gap_max = gap;
    if (gap > 1000U) violation(__LINE__, "MCONNECT sent %lu ms after CONNECT OK", (unsigned long)gap);
    modem.connect_ok_pending = 0;
  }
  if (!modem.tcp)
  {
    emit_final("ERROR", d);
    return;
  }
  emit_final("OK", d);
  if (modem.wedged) return; /* the broker answered, the module never reports it */
  if (cfg.connack_error > 0U)
  {
    cfg.connack_error--;
    emit_line("ERROR", 300U);
  }
  else if (cfg.connack_silent > 0U) cfg.connack_silent--;
  else
  {
    emit_line("CONNACK OK", 300U);
    modem.connack_at = out_last;
    modem.session = 1;
  }
}

static void msub(const char *cmd, uint32_t d)
{
#if CLOUD_G2_ENABLED
  int ack = strcmp(cmd, "AT+MSUB=\"" TEST_ACK_TOPIC "\",1") == 0;
  if (ack) CHECK(modem.subscribed == 1 && due(modem.suback_at) && !gps.ack_subscribed);
  else {
    CHECK(strcmp(cmd, "AT+MSUB=\"" CLOUD_TOPIC_DOWN "\",1") == 0 && !modem.subscribed);
    gps.ack_subscribed = 0;
  }
#else
  if (strcmp(cmd, "AT+MSUB=\"" CLOUD_TOPIC_DOWN "\",1") != 0) fail("MSUB topic/qos mismatch", __LINE__);
#endif
  if (modem.session && !due(modem.connack_at)) violation(__LINE__, "MSUB sent before CONNACK OK");
  if (!modem.session)
  {
    emit_final("ERROR", d);
    return;
  }
  emit_final("OK", d);
  if (cfg.suback_silent > 0U) cfg.suback_silent--;
  else
  {
    emit_line("SUBACK", 200U);
    modem.suback_at = out_last;
#if CLOUD_G2_ENABLED
    if (ack) gps.ack_subscribed = 1;
#endif
    modem.subscribed = 1;
  }
}

static void cpin(uint32_t d)
{
  if (cfg.sim == 1)
  {
    emit_line("+CPIN: READY", d);
    emit_final("OK", d);
  }
  else if (cfg.sim == 3)
  {
    emit_line("+CPIN: SIM PIN", d);
    emit_final("OK", d);
  }
  else if (cfg.sim == 4)
    emit_final((modem.cmee == 2 && !cfg.cme_numeric) ? "+CME ERROR: SIM busy" : "+CME ERROR: 14", d);
  else emit_final((modem.cmee == 2 && !cfg.cme_numeric) ? "+CME ERROR: SIM not inserted" : "+CME ERROR: 10", d);
}

static void modem_command(const char *cmd)
{
  static const char *const forbidden[] = { "AT+CFUN=0", "AT+CFUN=4", "AT+CFUN=1,1", "AT+CPIN=",
    "AT+CPNETAPN", "AT+CGDCONT", "AT+CSTT", "AT+CIICR", "AT+RSTSET", "AT&W",
    "AT+IPR", "AT+R7ECHO", "ATE1", "AT+CPOWD" };
  static char text[4200];
  uint32_t i, d = latency();
  record_command(cmd);
  if (!starts(cmd, "AT"))
  {
    /* e.g. AT+MPUBEX data bytes that arrived while no data phase was open */
    modem.junk_lines++;
    modem.last_cmd_at = tick;
    if (tick - tick0 >= cfg.silent_until) emit_final("ERROR", d);
    return;
  }
  for (i = 0U; i < sizeof(forbidden) / sizeof(forbidden[0]); i++)
    if (starts(cmd, forbidden[i])) violation(__LINE__, "forbidden command sent: %s", cmd);
  /* Every firmware timeout is at least 3 s; a command sent sooner while the
   * previous final result is still on its way overlaps two transactions. */
  if (modem.final_set && !due(modem.final_due) && tick - modem.last_cmd_at < 3000U)
    violation(__LINE__, "'%s' sent before the previous command's final result arrived", cmd);
  modem.last_cmd_at = tick;
  modem.after_data = 0;
  if (tick - tick0 < cfg.silent_until) return;
  if (cfg.slow_prefix != NULL && !slow_used && starts(cmd, cfg.slow_prefix) &&
      tick - tick0 >= cfg.slow_after)
  {
    slow_used = 1;
    d = cfg.slow_ms;
  }
  if (modem.echo)
  {
    snprintf(text, sizeof(text), "%s\r\n", cmd);
    emit_raw(text, strlen(text), 0U);
  }
  if (cfg.ore_prefix != NULL && !ore_prefix_used && starts(cmd, cfg.ore_prefix))
  {
    ore_prefix_used = 1;
    schedule_action(2U, inject_ore);
  }
  if (strcmp(cmd, "AT") == 0) emit_final("OK", d);
  else if (strcmp(cmd, "ATE0") == 0)
  {
    modem.echo = cfg.echo_always;
    emit_final("OK", d);
  }
  else if (strcmp(cmd, "AT+CMEE=2") == 0)
  {
    modem.cmee = 2;
    emit_final("OK", d);
  }
  else if (strcmp(cmd, "ATI") == 0)
  {
    emit_line("AirM2M_780EG_V1182_LTE_AT", d);
    emit_final("OK", d);
  }
  else if (strcmp(cmd, "AT+CGMR") == 0)
  {
    if (!omit_version) emit_line("+CGMR: \"AirM2M_780EG_V1182_LTE_AT\"", d);
    emit_final("OK", d);
  }
#if CLOUD_G2_ENABLED
  else if (gnss_command(cmd, d)) { /* answered above */ }
#endif
  else if (strcmp(cmd, "AT+MPUBEX=?") == 0)
  {
    if (cfg.mpubex)
    {
      emit_line("+MPUBEX:<topic>,(0-2),(0-1),<len>", d);
      emit_final("OK", d);
    }
    else emit_final("ERROR", d);
  }
  else if (strcmp(cmd, "AT+CFUN=1") == 0)
  {
    if (modem.cfun != 1 && !cfg.cfun_stuck)
    {
      modem.cfun = 1;
      modem.radio_on_at = tick;
    }
    emit_final("OK", (d > 200U) ? d : 200U);
  }
  else if (strcmp(cmd, "AT+CFUN?") == 0)
  {
    snprintf(text, sizeof(text), "+CFUN: %d", modem.cfun);
    emit_line(text, d);
    emit_final("OK", d);
  }
  else if (strcmp(cmd, "AT+CPIN?") == 0) cpin(d);
  else if (strcmp(cmd, "AT+CSQ") == 0)
  {
    snprintf(text, sizeof(text), "+CSQ: %d,99", (modem.cfun == 1) ? 21 : 99);
    emit_line(text, d);
    emit_final("OK", d);
  }
  else if (strcmp(cmd, "AT+CEREG?") == 0)
  {
    if (cfg.cereg_urc && !registered()) emit_line("+CEREG: 1", d);
    /* n=2 appends tac, ci and AcT after <stat>. */
    snprintf(text, sizeof(text), "+CEREG: %d,%d%s", cfg.cereg_n,
             reg_time() ? cfg.reg_stat : ((modem.cfun == 1 && cfg.sim == 1) ? 2 : 0),
             (cfg.cereg_n == 2 && registered()) ? ",\"1A2B\",\"0C3D4E5F\",7" : "");
    emit_line(text, d);
    emit_final("OK", d);
  }
  else if (strcmp(cmd, "AT+CGATT?") == 0)
  {
    snprintf(text, sizeof(text), "+CGATT: %d", attached());
    emit_line(text, d);
    emit_final("OK", d);
  }
  else if (strcmp(cmd, "AT+RESET") == 0)
  {
    modem.resets++;
    if (cfg.reset_refused) emit_final("ERROR", d);
    else
    {
      if (!cfg.reset_ok_lost) emit_final("OK", d);
      /* Reboot after the OK has left; sim_restart prints RDY 2 s later. */
      schedule_action(d + 50U, sim_restart);
    }
  }
  else if (strcmp(cmd, "AT+MDISCONNECT") == 0)
  {
    if (modem.wedged) emit_final("+CME ERROR: 767", d);
    else if (modem.session)
    {
      modem.session = modem.subscribed = 0;
      emit_final("OK", d);
    }
    else emit_final("ERROR", d);
  }
  else if (strcmp(cmd, "AT+MIPCLOSE") == 0)
  {
    if (modem.tcp)
    {
      sim_link_close(0);
      modem.mipclose_ok++;
      emit_final("OK", d);
    }
    else emit_final("ERROR", d);
  }
  else if (strcmp(cmd, "AT+MQTTMSGSET=0") == 0) emit_final("OK", d);
  else if (starts(cmd, "AT+MCONFIG="))
  {
    snprintf(text, sizeof(text), "AT+MCONFIG=\"%s\",\"%s\",\"%s\"", CLOUD_CLIENT_ID,
             CLOUD_MQTT_USER, CLOUD_MQTT_PASSWORD);
    if (strcmp(cmd, text) != 0) fail("MCONFIG account mismatch (redacted)", __LINE__);
    emit_final("OK", d);
  }
  else if (starts(cmd, "AT+MIPSTART=")) mipstart(cmd, d);
  else if (starts(cmd, "AT+MCONNECT=")) mconnect(cmd, d);
  else if (starts(cmd, "AT+MSUB=")) msub(cmd, d);
  else if (starts(cmd, "AT+MPUBEX=")) mpubex(cmd, d);
  else if (starts(cmd, "AT+MPUB=")) mpub(cmd, d);
  else if (strcmp(cmd, "AT+MQTTSTATU") == 0)
  {
    /* Spacing exactly as in the official AT+MQTTSTATU table. */
    snprintf(text, sizeof(text), "+MQTTSTATU :%d", modem.session ? 1 : (modem.tcp ? 2 : 0));
    emit_line(text, d);
    emit_final("OK", d);
  }
  else violation(__LINE__, "unexpected command: %s", cmd);
}

static void modem_input(const uint8_t *bytes, size_t n)
{
  size_t i;
  for (i = 0U; i < n; i++)
  {
    if (modem.booting) return; /* bytes sent to a rebooting module are lost */
    if (modem.data_mode)
    {
      modem.data[modem.data_length++] = (char)bytes[i];
      if (--modem.data_left == 0U)
      {
        modem.data_mode = 0;
        modem.data[modem.data_length] = '\0';
        if (i + 1U != n)
          violation(__LINE__, "%u extra byte(s) after the AT+MPUBEX data", (unsigned)(n - i - 1U));
        modem.after_data = 1;
        handle_publish(modem.data);
      }
      continue;
    }
    if ((bytes[i] == '\r' || bytes[i] == '\n') && modem.length == 0U && modem.after_data)
      violation(__LINE__, "CR/LF sent after the AT+MPUBEX data");
    if (bytes[i] == '\r')
    {
      modem.line[modem.length] = '\0';
      if (modem.length > 0U) modem_command(modem.line);
      modem.length = 0U;
    }
    else if (bytes[i] != '\n')
    {
      CHECK(modem.length + 1U < sizeof(modem.line));
      modem.line[modem.length++] = (char)bytes[i];
    }
  }
}

HAL_StatusTypeDef HAL_UART_Receive_IT(UART_HandleTypeDef *uart, uint8_t *data, uint16_t size)
{
  CHECK(size == 1U && uart->RxState == HAL_UART_STATE_READY);
  if (uart == &huart2) probe_rx = data;
  else
  {
    CHECK(uart == &huart4);
    air_rx = data;
  }
  uart->RxState = HAL_UART_STATE_BUSY_RX;
  uart->ErrorCode = HAL_UART_ERROR_NONE;
  return HAL_OK;
}

HAL_StatusTypeDef HAL_UART_Transmit_IT(UART_HandleTypeDef *uart, uint8_t *data, uint16_t size)
{
  size_t hold_length;
  CHECK(uart == &huart4);
  if (tx4.busy) violation(__LINE__, "UART4 transmit started while HAL still owns the previous buffer");
  CHECK(size > 0U && size <= sizeof(tx4.snap));
  CHECK(huart4.RxState == HAL_UART_STATE_BUSY_RX);
  memcpy(tx4.snap, data, size);
  tx_starts++;
  tx4.data = data;
  tx4.size = size;
  tx4.busy = 1;
  tx4.delivered = 0;
  tx4.hold = 0;
  /* 115200 bit/s: about 11.5 bytes per ms. */
  tx4.done_at = tick + 1U + (uint32_t)size * 10U / 115U;
  tx4.rx_at = cfg.fragment ? tx4.done_at - 1U : tx4.done_at;
  if (cfg.hold_prefix != NULL && !hold_used)
  {
    hold_length = strlen(cfg.hold_prefix);
    if (size >= hold_length && memcmp(data, cfg.hold_prefix, hold_length) == 0)
    {
      hold_used = 1;
      tx4.hold = 1; /* this transfer never completes */
    }
  }
  return HAL_OK;
}

HAL_StatusTypeDef HAL_UART_AbortTransmit(UART_HandleTypeDef *uart)
{
  CHECK(uart == &huart4);
  abort_count++;
  tx4.busy = tx4.hold = 0;
  return HAL_OK;
}

static void sim_service(void)
{
  uint32_t i;
  if (modem.booting && due(modem.boot_done_at))
  {
    modem.booting = 0;
    if (tick - tick0 >= cfg.silent_until) emit_line("RDY", 0U);
  }
  if (cfg.sim == 4 && cfg.sim_ready_at != 0U && tick - tick0 >= cfg.sim_ready_at)
  {
    cfg.sim = 1;
    modem.sim_ready_tick = tick;
  }
  /* The server drops a TCP link whose MQTT CONNECT does not follow promptly. */
  if (modem.connect_ok_pending && due(modem.connect_ok_at + 2000U)) sim_link_close(1);
  if (tx4.busy && !tx4.hold)
  {
    if (!tx4.delivered && due(tx4.rx_at))
    {
      tx4.delivered = 1;
      modem_input(tx4.snap, tx4.size);
    }
    if (due(tx4.done_at))
    {
      if (memcmp(tx4.data, tx4.snap, tx4.size) != 0)
        violation(__LINE__, "UART4 TX buffer changed while HAL owned it");
      tx4.busy = 0;
      in_net = 1U;
      Air780_Mqtt_TxCpltCallback(&huart4);
      in_net = 0U;
    }
  }
  for (i = 0U; i < 32U; i++)
  {
    if (actions[i].used && due(actions[i].at))
    {
      actions[i].used = 0;
      actions[i].fn();
    }
  }
}

/* RX interrupts: every due byte goes through the real UART4 callback. With
 * a failed UART4 init nothing is received, so the bytes are only counted. */
static uint32_t lost_rx;

static void sim_deliver(void)
{
  while (out_tail != out_head && due(out_q[out_tail].at))
  {
    if (g_air_uart_init_status != (uint32_t)HAL_OK)
    {
      out_tail = (out_tail + 1U) % OUT_MAX;
      lost_rx++;
      continue;
    }
    CHECK(air_rx != NULL && huart4.RxState == HAL_UART_STATE_BUSY_RX);
    *air_rx = out_q[out_tail].byte;
    huart4.RxState = HAL_UART_STATE_READY;
    out_tail = (out_tail + 1U) % OUT_MAX;
    in_net = 1U;
    Air780_Mqtt_RxCpltCallback(&huart4);
    in_net = 0U;
  }
}

/* Power-up state. initial_session models an MCU-only reset: the module kept
 * running with echo off, CMEE=2 and its old TCP link and MQTT session. */
static void sim_init(void)
{
  memset(&modem, 0, sizeof(modem));
  modem.echo = 1;
  modem.cfun = cfg.initial_cfun;
  modem.radio_on_at = modem.sim_ready_tick = tick;
  modem.booting = (cfg.boot_ms > 0U) ? 1 : 0;
  modem.boot_done_at = tick + cfg.boot_ms;
  out_head = out_tail = 0U;
  out_last = tick;
  if (cfg.initial_session)
  {
    modem.echo = 0;
    modem.cmee = 2;
    modem.tcp = modem.session = modem.subscribed = 1;
    modem.connack_at = modem.suback_at = tick;
  }
}

/* ---- scenario events, time and the production main loop --------------- */
enum { EV_KEY = 0, EV_DOWN, EV_DOWN_FW, EV_CLOSE, EV_PDP_DEACT, EV_RESTART, EV_SESSION_LOST };

typedef struct
{
  uint32_t at;
  int kind, done;
  const char *text;
} Event;

static Event events[32];
static uint32_t nevents;

static void event(uint32_t at, int kind, const char *text)
{
  CHECK(nevents < 32U);
  events[nevents].at = at;
  events[nevents].kind = kind;
  events[nevents].done = 0;
  events[nevents++].text = text;
}

/* Module and server events happen at their exact ms, also while the
 * firmware is inside a blocking RS485 call. */
static void sim_events(void)
{
  uint32_t i, now = tick - tick0;
  Event *e;
  for (i = 0U; i < nevents; i++)
  {
    e = &events[i];
    if (e->done || e->kind == EV_KEY || now < e->at) continue;
    e->done = 1;
    if (e->kind == EV_DOWN || e->kind == EV_DOWN_FW) sim_downlink(e->text, e->kind == EV_DOWN_FW);
    else if (e->kind == EV_CLOSE && modem.tcp) sim_link_close(1);
    else if (e->kind == EV_PDP_DEACT)
    {
      modem.tcp = modem.session = modem.subscribed = 0;
      emit_line("+CGEV: ME PDN DEACT 1", 0U);
    }
    else if (e->kind == EV_RESTART) sim_restart();
    else if (e->kind == EV_SESSION_LOST) modem.session = modem.subscribed = 0;
  }
}

static void advance(uint32_t ms)
{
  while (ms-- > 0U)
  {
    tick++;
    sim_events();
    sim_service();
    sim_deliver();
  }
}

/* Same routing as Validation_CommandHandler in main.c. */
static uint32_t press(uint8_t key)
{
  uint32_t used;
  in_net = 1U;
  used = CloudReport_CommandHandler(key);
  if (!used) used = Air780_Mqtt_CommandHandler(key);
  in_net = 0U;
  return used;
}

/* CH340 keys are handled in the main loop, as by USART1_Test_Poll. */
static void key_events(void)
{
  uint32_t i, now = tick - tick0, expected;
  for (i = 0U; i < nevents; i++)
  {
    if (events[i].done || events[i].kind != EV_KEY || now < events[i].at) continue;
    events[i].done = 1;
    expected = (events[i].text[0] == 'x') ? 0U : 1U; /* 'x' is no command */
    CHECK(press((uint8_t)events[i].text[0]) == expected);
  }
}

/* One pass of the main.c while(1) loop for the modules under test. */
static void loop_once(void)
{
  key_events();
  RS485_Probe_Poll(HAL_GetTick());
#if CLOUD_G2_ENABLED
  if (gps.power && gps.periodic && due(gps.next_urc)) {
    gps.next_urc += 5000U; gnss_report();
  }
#endif
  in_net = 1U;
  Air780_Mqtt_Poll(HAL_GetTick());
  CloudReport_Poll(HAL_GetTick());
  in_net = 0U;
  HAL_Delay(1U);
}

/* ---- end-to-end reconciliation: local log vs broker vs probe truth ---- */
#define BOOT_ID "1234abcd"

typedef struct
{
  uint32_t reports, unique, dups, lost, dropped_delivered, valid, invalid, hello;
  uint32_t pongs, pong_next, pong_skipped;
} Stats;

static Stats st;
static uint32_t broker_count[SEQ_MAX], last_valid_sample;

/* Value of "key": in a flat JSON object (strings without their quotes). */
static int json_get(const char *json, const char *key, char *out, size_t size)
{
  char pattern[48];
  const char *p, *end;
  size_t n;
  snprintf(pattern, sizeof(pattern), "\"%s\":", key);
  p = strstr(json, pattern);
  if (p == NULL) return 0;
  p += strlen(pattern);
  if (*p == '"')
  {
    p++;
    end = strchr(p, '"');
    if (end == NULL) return 0;
  }
  else end = p + strcspn(p, ",}");
  n = (size_t)(end - p);
  if (n >= size) return 0;
  memcpy(out, p, n);
  out[n] = '\0';
  return 1;
}

static void x10(char *out, size_t size, int32_t value)
{
  int32_t magnitude = (value < 0) ? -value : value;
  snprintf(out, size, "%s%ld.%ld", (value < 0) ? "-" : "",
           (long)(magnitude / 10), (long)(magnitude % 10));
}

/* Each report is rebuilt from the wire contract and the probe's own frame,
 * then compared byte for byte; a valid report must carry exactly the values
 * of the referenced frame, an invalid one nulls and a known failure class. */
static void check_report(uint32_t seq, const char *text)
{
  static const char *const errors[] = { "probe_timeout", "probe_crc", "probe_exception",
                                        "probe_error", "stale_sample", "no_new_sample" };
  static char head[256], expect[640];
  char field[32], error[32], t[16], w[16], p[16];
  unsigned long uptime, sample, age;
  uint32_t i;
  if (strncmp(text, "hello_seq_", 10U) == 0)
  {
    snprintf(expect, sizeof(expect), "hello_seq_%lu", (unsigned long)seq);
    CHECK(strcmp(text, expect) == 0);
    st.hello++;
    return;
  }
  CHECK(json_get(text, "uptime_ms", field, sizeof(field)));
  uptime = strtoul(field, NULL, 10);
  CHECK(local_new_at[seq] == (uint32_t)uptime);
  snprintf(head, sizeof(head),
    "{\"v\":1,\"device_id\":\"%s\",\"boot_id\":\"%s\",\"seq\":%lu,\"uptime_ms\":%lu,\"reset\":\"POR\"",
    CLOUD_DEVICE_ID, BOOT_ID, (unsigned long)seq, uptime);
  CHECK(json_get(text, "valid", field, sizeof(field)));
  if (strcmp(field, "true") == 0)
  {
    CHECK(json_get(text, "sample", field, sizeof(field)));
    sample = strtoul(field, NULL, 10);
    CHECK(json_get(text, "sample_age_ms", field, sizeof(field)));
    age = strtoul(field, NULL, 10);
    CHECK(sample >= 1UL && sample <= probe_frames && age < 5000UL);
    CHECK((uint32_t)(uptime - age) == truth_at[sample]);
    CHECK(sample > last_valid_sample); /* no sample is reported twice */
    last_valid_sample = (uint32_t)sample;
    x10(t, sizeof(t), truth[sample].temp);
    x10(w, sizeof(w), truth[sample].water);
    x10(p, sizeof(p), truth[sample].ph);
    snprintf(expect, sizeof(expect),
      "%s,\"valid\":true,\"sample\":%lu,\"sample_age_ms\":%lu,\"temperature_c\":%s,\"moisture_pct\":%s,\"ec_us_cm\":%lu,\"ph\":%s}",
      head, sample, age, t, w, (unsigned long)truth[sample].ec, p);
    CHECK(strcmp(text, expect) == 0);
    st.valid++;
    return;
  }
  CHECK(json_get(text, "error", error, sizeof(error)));
  for (i = 0U; i < 6U && strcmp(error, errors[i]) != 0; i++) {}
  CHECK(i < 6U);
  snprintf(expect, sizeof(expect),
    "%s,\"valid\":false,\"error\":\"%s\",\"sample\":null,\"sample_age_ms\":null,\"temperature_c\":null,\"moisture_pct\":null,\"ec_us_cm\":null,\"ph\":null}",
    head, error);
  CHECK(strcmp(text, expect) == 0);
  st.invalid++;
}

/* Receipts arrive once each, in ping order, echoing the sanitised ping and
 * within 5 s of it. A ping whose receipt was lost is skipped and counted. */
static void check_pong(const char *text, uint32_t at)
{
  static char expect[256];
  char field[32];
  uint32_t k;
  for (k = st.pong_next; k < npong_expected; k++)
  {
    if (text[0] == 'p') snprintf(expect, sizeof(expect), "pong_%s", pong_expected[k]);
    else
    {
      CHECK(json_get(text, "uptime_ms", field, sizeof(field)));
      snprintf(expect, sizeof(expect),
        "{\"v\":1,\"type\":\"pong\",\"device_id\":\"%s\",\"boot_id\":\"%s\",\"re\":\"%s\",\"uptime_ms\":%s}",
        CLOUD_DEVICE_ID, BOOT_ID, pong_expected[k], field);
    }
    if (strcmp(text, expect) == 0)
    {
      CHECK(at - pong_ping_at[k] < 5000U);
      st.pong_skipped += k - st.pong_next;
      st.pong_next = k + 1U;
      st.pongs++;
      return;
    }
  }
  fail("receipt without a matching earlier ping", __LINE__);
}

static void reconcile(void)
{
  uint32_t i, seq, terminal = 0U;
  unsigned long n;
  char field[32];
  const char *m;
  memset(&st, 0, sizeof(st));
  memset(broker_count, 0, sizeof(broker_count));
  last_valid_sample = 0U;
  /* Local record: one NEW per seq, gap-free, and each ends exactly once. */
  CHECK(local_new == g_cloud_created && g_cloud_last_seq == g_cloud_created);
  for (seq = 1U; seq <= g_cloud_created; seq++)
  {
    CHECK(local_payload[seq] != NULL && local_ok[seq] + local_drop[seq] <= 1U);
    terminal += local_ok[seq] + local_drop[seq];
    check_report(seq, local_payload[seq]);
  }
  CHECK(g_cloud_open <= 1U && terminal + g_cloud_open == g_cloud_created);
  CHECK(g_cloud_ok + g_cloud_dropped + g_cloud_open == g_cloud_created);
  if (g_cloud_open) CHECK(local_ok[g_cloud_created] + local_drop[g_cloud_created] == 0U);
  /* Broker: every message is a byte-exact local report or a receipt. */
  for (i = 0U; i < nup; i++)
  {
    m = up_msg[i];
#if CLOUD_G2_ENABLED
    if (location_msg(m) || sample_msg(m)) continue; /* checked independently */
#endif
    if (strncmp(m, "pong_", 5U) == 0 || strncmp(m, "{\"v\":1,\"type\":\"pong\"", 20U) == 0)
    {
      check_pong(m, up_at[i]);
      continue;
    }
    if (strncmp(m, "hello_seq_", 10U) == 0) n = strtoul(m + 10, NULL, 10);
    else
    {
      CHECK(json_get(m, "seq", field, sizeof(field)));
      n = strtoul(field, NULL, 10);
    }
    CHECK(n >= 1UL && n <= g_cloud_created && strcmp(m, local_payload[n]) == 0);
    broker_count[n]++;
    st.reports++;
  }
  for (seq = 1U; seq <= g_cloud_created; seq++)
  {
    if (local_ok[seq]) CHECK(broker_count[seq] >= 1U); /* PUBACK => stored */
    if (broker_count[seq] > 0U) st.unique++;
    if (broker_count[seq] > 1U) st.dups += broker_count[seq] - 1U;
    if (local_drop[seq] && broker_count[seq] == 0U) st.lost++;
    if (local_drop[seq] && broker_count[seq] > 0U) st.dropped_delivered++;
  }
}

/* Applies to every scenario, whatever the network did. */
static void common(void)
{
  reconcile();
  /* RS485 sampling every 2 s was never delayed by networking. */
  CHECK(probe_max_gap <= 2025U && probe_tx + 3U >= (tick - tick0) / 2000U);
  CHECK(g_cloud_unowned == 0U && strstr(logs, "[CLOUD][WARN]") == NULL);
  CHECK(occurrences("[NET][ONLINE]") == online_count && online_count == g_net_sessions);
  /* The module is restarted only for a wedged MQTT stack. */
  if (cfg.wedge_on_publish == 0U) CHECK(count_cmd("AT+RESET") == 0U && g_net_modem_resets == 0U);
}

/* ---- scenarios -------------------------------------------------------- */
static uint32_t run_ms;
static int needs_mpubex;

static int is(const char *name)
{
  return strcmp(scenario, name) == 0;
}

/* Module, server and probe behaviour, CH340 keys and run length. Event
 * times are ms after start; the firmware sends its first AT after 5 s. */
static void configure(void)
{
  memset(&cfg, 0, sizeof(cfg));
  cfg.sim = 1;
  cfg.reg_stat = 1;
  cfg.initial_cfun = 1;
  cfg.mpubex = 1;
  cfg.boot_ms = 3000U;
  cfg.reg_after = 3000U;
  run_ms = 120000U;
  tick = tick0 = 1000U;
#if CLOUD_G2_ENABLED
  if (starts(scenario, "g2_"))
  {
    run_ms = 300000U;
    if (is("g2_offline_fix")) cfg.reg_after = 70000U;
    else if (is("g2_first_fix_late")) run_ms = 780000U;
    else if (is("g2_no_fix") || is("g2_reset_search_timeout"))
    {
      run_ms = 680000U;
      if (is("g2_reset_search_timeout")) cfg.wedge_on_publish = 4U;
    }
    else if (is("g2_reset_pending")) run_ms = 400000U;
    else if (!sparse() && !is("g2_fix_validity") && !is("g2_boundary") && !is("g2_series_link_loss") &&
             !is("g2_lost_receipt") && !is("g2_early_ack") && !is("g2_gnss_error") && !is("g2_poweroff_retry") &&
             !is("g2_poweroff_unknown") && !is("g2_poweroff_already_off") && !is("g2_poweroff_exhausted"))
      fail("unknown G2 scenario", __LINE__);
    event(is("g2_series_link_loss") ? 200000U : is("g2_offline_fix") ? 95000U :
          (cfg.wedge_on_publish || is("g2_reset_pending")) ? 330000U : 50000U,
          EV_DOWN, test_ping);
    return;
  }
  fail("legacy scenario requires G2=0 build", __LINE__);
#endif
  if (is("probe_json_100")) run_ms = 1010000U;
  else if (is("hello_stage_b") || is("json_ping"))
  {
    if (is("hello_stage_b")) event(0U, EV_KEY, "m");
    event(50000U, EV_DOWN, test_ping);
  }
  else if (is("fragmented_urcs"))
  {
    cfg.fragment = cfg.cereg_urc = 1;
    cfg.cereg_n = 2;
    cfg.reg_after = 8000U;
    run_ms = 300000U;
  }
  else if (is("echo_always")) cfg.echo_always = 1;
  else if (is("from_r7_flight_mode")) cfg.initial_cfun = 4;
  else if (is("radio_stuck_off"))
  {
    cfg.initial_cfun = 4;
    cfg.cfun_stuck = 1;
    run_ms = 150000U;
  }
  else if (is("no_sim"))
  {
    cfg.sim = 2;
    run_ms = 150000U;
  }
  else if (is("no_sim_numeric"))
  {
    cfg.sim = 2;
    cfg.cme_numeric = 1;
    run_ms = 60000U;
  }
  else if (is("sim_pin"))
  {
    cfg.sim = 3;
    run_ms = 60000U;
  }
  else if (is("sim_busy_then_ready"))
  {
    cfg.sim = 4;
    cfg.sim_ready_at = 12000U;
  }
  else if (is("register_slow")) cfg.reg_after = 40000U;
  else if (is("register_denied"))
  {
    cfg.reg_stat = 3;
    run_ms = 300000U;
  }
  else if (is("roaming")) cfg.reg_stat = 5;
  else if (is("tcp_fail_backoff"))
  {
    cfg.tcp_fail = 4U;
    event(200000U, EV_CLOSE, NULL);
    run_ms = 260000U;
  }
  else if (is("tcp_silent")) cfg.tcp_silent = 1U;
  else if (is("connack_error")) cfg.connack_error = 1U;
  else if (is("connack_silent")) cfg.connack_silent = 1U;
  else if (is("suback_silent")) cfg.suback_silent = 1U;
  else if (is("puback_lost"))
  {
    cfg.puback_drop_every = 7U;
    run_ms = 300000U;
  }
  else if (is("puback_late"))
  {
    cfg.puback_late_every = 5U;
    run_ms = 300000U;
  }
  else if (is("stale_puback")) cfg.stale_puback_on_publish = 3U;
  else if (is("link_closed"))
  {
    event(60000U, EV_CLOSE, NULL);
    event(160000U, EV_CLOSE, NULL);
    run_ms = 260000U;
  }
  else if (is("pdp_deact")) event(60000U, EV_PDP_DEACT, NULL);
  else if (is("session_lost_silently"))
  {
    event(60000U, EV_SESSION_LOST, NULL);
    run_ms = 150000U;
  }
  else if (is("modem_restart")) cfg.restart_on_publish = 4U;
  else if (is("mqtt_wedged") || is("mqtt_wedged_reset_ok_lost") || is("mqtt_wedged_reset_refused"))
  {
    cfg.wedge_on_publish = 4U;
    cfg.reset_ok_lost = is("mqtt_wedged_reset_ok_lost");
    cfg.reset_refused = is("mqtt_wedged_reset_refused");
    run_ms = 400000U;
  }
  else if (is("slow_boot")) cfg.boot_ms = 9000U;
  else if (is("mcu_reset_session_kept"))
  {
    cfg.initial_session = 1;
    cfg.boot_ms = 0U;
  }
  else if (is("downlinks"))
  {
    event(40000U, EV_DOWN, "ping_seq_1");
    event(60000U, EV_DOWN_FW, "ping_2");
    event(80000U, EV_DOWN, "reboot_now");
    event(100000U, EV_DOWN, "ping x\"y\\z");
    event(120000U, EV_DOWN, "ping_a");
    event(120000U, EV_DOWN, "ping_b");
    event(120000U, EV_DOWN, "ping_c");
    event(140000U, EV_DOWN, "ping_0123456789012345678901234567890123456789012345678901234567890123");
    run_ms = 180000U;
  }
  else if (is("msub_hazards"))
  {
    cfg.msub_crlf_on_publish = 3U;
    cfg.msub_closed_on_publish = 5U;
    cfg.msub_long_on_publish = 7U;
    cfg.long_line_on_publish = 9U;
    cfg.noise_on_publish = 11U;
    run_ms = 160000U;
  }
  else if (is("uart_faults"))
  {
    cfg.burst_on_publish = 4U;
    cfg.ore_on_publish = 8U;
  }
  else if (is("tx_never_completes")) cfg.hold_prefix = "AT+MPUB=";
  else if (is("ore_during_connect")) cfg.ore_prefix = "AT+CEREG";
  else if (is("slow_reply_within_timeout"))
  {
    cfg.slow_prefix = "AT+CGATT";
    cfg.slow_ms = 2900U;
  }
  else if (is("late_reply_drained"))
  {
    cfg.slow_prefix = "AT+CSQ";
    cfg.slow_after = 30000U;
    cfg.slow_ms = 3600U;
  }
  else if (is("log_queue_full")) log_reject_every = 3U;
  else if (is("uart4_init_failed"))
  {
    g_air_uart_init_status = (uint32_t)HAL_ERROR;
    run_ms = 60000U;
  }
  else if (is("keys"))
  {
    event(1000U, EV_KEY, "h");
    event(2000U, EV_KEY, "s");
    event(3000U, EV_KEY, "l");
    event(3500U, EV_KEY, "x");
    event(30000U, EV_KEY, "q");
    event(40000U, EV_KEY, "d");
    event(41000U, EV_KEY, "r");
    event(60000U, EV_KEY, "m");
    event(80000U, EV_KEY, "m");
    event(90000U, EV_KEY, "s");
    event(95000U, EV_KEY, "l");
  }
  else if (is("recent_good_then_timeout"))
  {
    /* Request 8 at t=17s fails before report 2 at about 18.3s. */
    probe_absent_from = 16500U;
    probe_absent_until = 18500U;
  }
  else if (is("recent_good_then_crc")) crc_once = 1U;
  else if (is("false_puback")) malformed_puback = 1U;
  else if (is("missing_version")) omit_version = 1U;
  else if (is("probe_absent")) probe_mode = PROBE_ABSENT;
  else if (is("probe_crc")) probe_mode = PROBE_CRC;
  else if (is("probe_unplugged_window"))
  {
    probe_absent_from = 100000U;
    probe_absent_until = 160000U;
    run_ms = 220000U;
  }
  else if (is("tick_wrap"))
  {
    tick = tick0 = 0xFFFFFFFFU - 50000U;
    run_ms = 300000U;
  }
  else if (is("mpubex_ok"))
  {
    needs_mpubex = 1;
    event(50000U, EV_DOWN, "ping_mx");
  }
  else if (is("mpubex_probe_unsupported"))
  {
    needs_mpubex = 1;
    cfg.mpubex = 0;
  }
  else if (is("mpubex_refused"))
  {
    needs_mpubex = 1;
    cfg.mpubex_refuse = 1;
    event(60000U, EV_CLOSE, NULL);
  }
  else if (is("mpubex_prompt_lost"))
  {
    needs_mpubex = 1;
    cfg.prompt_lost_on_mpubex = 3U;
    event(55000U, EV_RESTART, NULL); /* restores a known command boundary */
  }
  else if (is("mpubex_silent"))
  {
    needs_mpubex = 1;
    cfg.silent_on_mpubex = 2U;
  }
  else if (is("mpubex_closed"))
  {
    needs_mpubex = 1;
    cfg.closed_on_mpubex = 2U;
  }
  else fail("unknown scenario", __LINE__);
  if (needs_mpubex != (CLOUD_USE_MPUBEX != 0U))
    fail("scenario needs the other build (CLOUD_USE_MPUBEX)", __LINE__);
}

/* ---- expectations ----------------------------------------------------- */
/* Reports never failed: each was published once and acknowledged. */
static void clean_reports(uint32_t min_ok)
{
  CHECK(g_cloud_ok >= min_ok && g_cloud_ok + g_cloud_open == g_cloud_created);
  CHECK(g_cloud_dropped == 0U && g_cloud_failed_tries == 0U && g_cloud_retries == 0U);
  CHECK(st.lost == 0U && st.dups == 0U && st.dropped_delivered == 0U);
  CHECK(st.unique >= g_cloud_ok && st.unique <= g_cloud_ok + g_cloud_open);
}

/* One report per 10 s slot, anchored to the first one (RS485 may hold the
 * loop for up to 18 ms at a slot boundary). */
static void cadence(void)
{
  uint32_t s;
  for (s = 2U; s <= g_cloud_created; s++)
    CHECK(local_new_at[s] - local_new_at[1] - (s - 1U) * CLOUD_REPORT_PERIOD_MS <= 25U);
}

/* A run without any network fault. */
static void steady(uint32_t min_ok)
{
  clean_reports(min_ok);
  CHECK(online_seen && online_count == 1U && g_net_sessions == 1U && offline_count == 0U);
  CHECK(g_net_link_lost == 0U && g_net_retries == 0U && g_net_modem_restarts == 0U);
  CHECK(g_net_pub_fail == 0U && g_net_err_error == 0U && g_net_err_cme == 0U);
  CHECK(g_net_err_timeout == 0U && g_net_err_unacked == 0U);
  CHECK(g_net_err_tcp == 0U && g_net_err_uart == 0U);
  CHECK(local_new_at[1] - tick0 - first_online <= 1U); /* first report at first session */
  cadence();
}

static void never_online(void)
{
  CHECK(!online_seen && g_net_sessions == 0U && g_cloud_started == 0U && g_cloud_created == 0U);
  /* Real publishes only: the AT+MPUBEX=? capability probe is not one. */
  CHECK(nup == 0U && count_cmd("AT+MIPSTART") == 0U);
  CHECK(count_cmd("AT+MPUB=") == 0U && count_cmd("AT+MPUBEX=\"") == 0U);
}

/* Acknowledged reports created at or after <rel> ms. */
static uint32_t ok_after(uint32_t rel)
{
  uint32_t s, n = 0U;
  for (s = 1U; s <= g_cloud_created; s++)
    if (local_ok[s] && local_new_at[s] - tick0 >= rel) n++;
  return n;
}

static int all_payloads_contain(const char *text)
{
  uint32_t s;
  for (s = 1U; s <= g_cloud_created; s++)
    if (strstr(local_payload[s], text) == NULL) return 0;
  return 1;
}

/* Broker holds hello_seq_1, 2, 3 ... in order, once each. */
static void hello_order(void)
{
  static char expect[32];
  uint32_t i, next = 1U;
  for (i = 0U; i < nup; i++)
  {
    if (strncmp(up_msg[i], "pong_", 5U) == 0) continue;
    snprintf(expect, sizeof(expect), "hello_seq_%lu", (unsigned long)next++);
    CHECK(strcmp(up_msg[i], expect) == 0);
  }
  CHECK(next - 1U == st.reports);
}

/* Back-off before each full reconnect, and the first AT after it. */
static void backoff_sequence(const uint32_t *expected, uint32_t n)
{
  uint32_t i, next;
  CHECK(offline_count >= n);
  for (i = 0U; i < n; i++)
  {
    CHECK(backoff_s[i] == expected[i]);
    next = first_cmd_after("AT", 1, offline_at[i] + 1U);
    if (next != NEVER)
      CHECK(next - offline_at[i] >= expected[i] * 1000U && next - offline_at[i] <= expected[i] * 1000U + 200U);
  }
}

static const uint32_t B_10_20_40_40_10[] = { 10U, 20U, 40U, 40U, 10U };
static const uint32_t B_10_20_40_40_40[] = { 10U, 20U, 40U, 40U, 40U };
static const uint32_t B_10_10[] = { 10U, 10U };

/* Retried reports reached the broker twice (first try + retry), none lost. */
static void retried_not_lost(void)
{
  CHECK(online_count == 1U && offline_count == 0U && g_cloud_retries >= 3U);
  CHECK(g_cloud_retries == g_net_err_unacked && g_cloud_retries == g_cloud_failed_tries);
  CHECK(st.dups == g_cloud_retries && g_cloud_dropped == 0U && st.lost == 0U);
  CHECK(g_cloud_ok + g_cloud_open == g_cloud_created);
  cadence();
}

#if CLOUD_G2_ENABLED
/* Compare all fields, including JSON types, without constraining their order.
 * The firmware emits compact flat JSON; none of these literal values has a comma. */
static void check_location(const char *text, unsigned sample_index, unsigned fix_index, const char *reason)
{
  const char *fields[12] = { "\"v\":1", "\"type\":\"location\"", "\"device_id\":\"" CLOUD_DEVICE_ID "\"",
    "\"event_id\":\"" TEST_EVENT_ID "\"" };
  unsigned seen = 0U, n = 4U, i, second;
  char tmp[8][48], utc[16];
  CHECK(text && *text++ == '{');
  if (sample_index) {
    fields[1] = "\"type\":\"location_sample\"";
    snprintf(tmp[0], sizeof(tmp[0]), "\"index\":%u", sample_index); fields[n++] = tmp[0];
    snprintf(tmp[1], sizeof(tmp[1]), "\"elapsed_s\":%u", sample_index*10U); fields[n++] = tmp[1];
  }
  fields[n++] = fix_index ? "\"status\":\"fix\"" : "\"status\":\"no_fix\"";
  if (fix_index) {
    const Position *p = &positions[fix_index-1U];
    second = fix_index * 10U - 5U;
    if ((sparse() && (fix_index == 7U || fix_index == 9U)) || (is("g2_boundary") && fix_index == 2U)) second -= 5U;
    epoch(utc, second);
    snprintf(tmp[2], sizeof(tmp[2]), "\"utc\":\"%s\"", utc); fields[n++] = tmp[2];
    snprintf(tmp[3], sizeof(tmp[3]), "\"lat_e6\":%d", 60000000+p->lat); fields[n++] = tmp[3];
    snprintf(tmp[4], sizeof(tmp[4]), "\"lon_e6\":%d", 2000000+p->lon); fields[n++] = tmp[4];
    snprintf(tmp[5], sizeof(tmp[5]), "\"hdop_x100\":%d", p->hdop); fields[n++] = tmp[5];
    snprintf(tmp[6], sizeof(tmp[6]), "\"sats_used\":%d", p->sats); fields[n++] = tmp[6];
  } else if (reason) {
    snprintf(tmp[7], sizeof(tmp[7]), "\"reason\":\"%s\"", reason); fields[n++] = tmp[7];
  }
  for (;;) {
    size_t len = strcspn(text, ",}");
    for (i = 0U; i < n; ++i) if (strlen(fields[i]) == len && !strncmp(text, fields[i], len)) break;
    CHECK(i < n && !(seen & (1U << i))); seen |= 1U << i;
    text += len;
    if (*text == '}') { text++; break; }
    CHECK(*text == ','); text++;
  }
  CHECK(seen == (1U << n)-1U && !*text);
}

static void expect_g2(void)
{
  int searching_reset = is("g2_reset_search_timeout"), frozen_reset = is("g2_reset_pending");
  int exhausted = is("g2_poweroff_exhausted"), dropout = is("g2_series_link_loss");
  const char *reason = is("g2_gnss_error") ? "gnss_error" : is("g2_insufficient") ? "insufficient_samples" :
                       is("g2_no_fix") || searching_reset ? "timeout" : NULL;
  unsigned i, duplicate;
  uint32_t pwr = first_cmd_after("AT+CGNSPWR=1", 1, 0U);
  uint32_t urc = first_cmd_after("AT+CGNSURC=5", 1, 0U);
  CHECK(first_cmd_after("AT+CGMR", 1, 0U) < pwr && pwr < urc);
  CHECK(urc < first_cmd_after("AT+MPUBEX=?", 1, 0U));
  CHECK(gps.locations && gps.sent_saved && gps.power == exhausted && !gps.periodic);
  check_location(gps.first_payload, 0U, reason ? 0U : sparse() ? 9U : 8U, reason);
  if (reason && !strcmp(reason, "timeout"))
    CHECK(gps.first_location >= 600000U && gps.first_location < 605000U);
  if (!reason || is("g2_insufficient")) {
    CHECK(gps.first_fix && gps.first_location >= gps.first_fix - tick0 + 120000U);
    for (i = 1; i <= BINS; ++i) {
      duplicate = (dropout && i == 3U) || (is("g2_lost_receipt") && i == BINS);
      CHECK(gps.samples[i-1] == 1U + duplicate);
      check_location(gps.sample_payload[i-1], i, valid_slot(i) ? i : 0U, NULL);
    }
  } else for (i = 0; i < BINS; ++i) CHECK(!gps.samples[i]);
  if (is("g2_first_fix_late")) CHECK(gps.first_fix - tick0 >= 598000U && gps.first_fix - tick0 < 600000U);
  if (is("g2_offline_fix")) CHECK(gps.first_fix - tick0 + 50000U < cfg.reg_after && first_online >= cfg.reg_after);
  CHECK(count_cmd("AT+CGNSPWR=1") == (searching_reset ? 2U : 1U));
  CHECK(count_cmd("AT+CGNSURC=0") == 1U);
  CHECK(gps.attempts == (exhausted ? 3U : is("g2_poweroff_retry") || is("g2_poweroff_unknown") ? 2U : 1U));
  CHECK(gps.queries == (exhausted ? 3U : is("g2_poweroff_already_off") ? 1U : gps.attempts-1U));
  CHECK(occurrences("[G2][OFF][ALARM] shutdown retries exhausted; OFF NOT CONFIRMED") == (exhausted ? 1U : 0U));
  CHECK(occurrences("[G2][OFF] verified off (+CGNSPWR: 0)") == (is("g2_poweroff_already_off") ? 1U : 0U));
  if (frozen_reset || searching_reset)
  {
    CHECK(g_net_modem_resets == 1U && modem.restarts == 1U && online_count == 2U);
    CHECK(ok_after(online_at[1]) >= 5U);
    if (frozen_reset) CHECK(gps.first_location < first_cmd_after("AT+RESET", 1, 0U));
  }
  else if (dropout) {
    CHECK(online_count == 2U && g_net_modem_resets == 0U && ok_after(online_at[1]) >= 5U);
    CHECK(online_at[1] > gps.first_fix - tick0 + 80000U); /* several closed bins buffered */
  }
  else { clean_reports(4U); cadence(); CHECK(online_count == 1U); }
  CHECK(gps.locations == (is("g2_lost_receipt") || frozen_reset ? 2U : 1U));
  CHECK(g_cloud_pings == 1U && g_cloud_receipts_ok == 1U && st.pongs == 1U);
  CHECK(count_cmd("AT+MSUB=\"" TEST_ACK_TOPIC "\"") == online_count);
}
#endif

static void expect(void)
{
  uint32_t s, at;
  int valid;
#if CLOUD_G2_ENABLED
  if (starts(scenario, "g2_")) { expect_g2(); return; }
#endif
  if (is("probe_json_100"))
  {
    steady(100U);
    CHECK(st.valid == g_cloud_created && st.invalid == 0U && g_cloud_ok_valid >= 100U);
    CHECK(count_cmd("AT+MQTTSTATU") >= 30U);
  }
  else if (is("hello_stage_b") || is("json_ping"))
  {
    steady(10U);
    if (is("hello_stage_b"))
    {
      CHECK(st.hello == g_cloud_created && st.valid == 0U);
      hello_order();
    }
    else CHECK(st.valid == g_cloud_created && st.hello == 0U);
    CHECK(g_cloud_pings == 1U && g_cloud_receipts_ok == 1U && st.pongs == 1U);
  }
  else if (is("fragmented_urcs"))
  {
    steady(25U);
    CHECK(modem.urcs > 0U && st.valid == g_cloud_created);
  }
  else if (is("echo_always") || is("slow_reply_within_timeout") || is("roaming"))
  {
    steady(10U);
    if (is("roaming")) CHECK(g_net_cereg_stat == 5U && strstr(logs, "registered roaming") != NULL);
  }
  else if (is("from_r7_flight_mode"))
  {
    steady(10U);
    CHECK(first_cmd_after("AT+CFUN=1", 1, 0U) < first_cmd_after("AT+CEREG?", 1, 0U));
  }
  else if (is("radio_stuck_off"))
  {
    never_online();
    backoff_sequence(B_10_20_40_40_40, 5U);
    CHECK(g_net_cfun == 4U && count_cmd("AT+CFUN=1") >= offline_count);
    CHECK(count_cmd("AT+CFUN=1") <= offline_count + 1U);
  }
  else if (is("no_sim"))
  {
    never_online();
    backoff_sequence(B_10_20_40_40_40, 3U);
    CHECK(g_net_sim_state == 2U && count_cmd("AT+CPIN?") >= 20U);
    CHECK(strstr(logs, "SIM not inserted") != NULL);
  }
  else if (is("no_sim_numeric"))
  {
    never_online();
    CHECK(g_net_sim_state == 2U && g_net_last_cme == 10U);
  }
  else if (is("sim_pin"))
  {
    never_online();
    CHECK(g_net_sim_state == 3U && offline_count >= 2U && count_cmd("AT+CPIN?") == offline_count);
    CHECK(strstr(logs, "never enters a PIN") != NULL);
  }
  else if (is("sim_busy_then_ready"))
  {
    clean_reports(8U);
    CHECK(online_count == 1U && offline_count == 0U && first_online > 12000U);
    CHECK(g_net_err_cme >= 3U && g_net_sim_state == 1U);
    cadence();
  }
  else if (is("register_slow"))
  {
    steady(5U);
    CHECK(first_online >= 40000U && count_cmd("AT+CEREG?") >= 10U);
    CHECK(strstr(logs, "cereg_stat=2 (searching)") != NULL);
  }
  else if (is("register_denied"))
  {
    never_online();
    CHECK(offline_count >= 2U && offline_at[0] >= 124000U && offline_at[0] <= 130000U);
    CHECK(strstr(logs, "cereg_stat=3 (denied)") != NULL);
  }
  else if (is("tcp_fail_backoff"))
  {
    backoff_sequence(B_10_20_40_40_10, 5U);
    CHECK(online_count == 2U && g_net_sessions == 2U && g_net_err_tcp == 5U);
    CHECK(g_net_retries == 4U && g_net_link_lost == 1U && ok_after(online_at[1]) >= 4U);
    CHECK(st.lost == g_cloud_dropped && st.dropped_delivered == 0U && st.dups == 0U);
  }
  else if (is("tcp_silent"))
  {
    clean_reports(5U);
    CHECK(online_count == 1U && offline_count == 1U && g_net_err_tcp == 1U);
    CHECK(backoff_s[0] == 10U && first_online > 50000U);
  }
  else if (is("connack_error") || is("connack_silent") || is("suback_silent"))
  {
    clean_reports(5U);
    CHECK(online_count == 1U && offline_count == 1U && g_net_err_unacked == 1U);
    CHECK(modem.mipclose_ok >= 1U); /* the retry closed the stale TCP link */
  }
  else if (is("puback_lost") || is("puback_late")) retried_not_lost();
  else if (is("stale_puback"))
  {
    CHECK(g_cloud_retries == 1U && g_net_err_unacked == 1U && st.dups == 1U);
    CHECK(g_cloud_dropped == 0U && online_count == 1U && local_tx[3] == 2U);
  }
  else if (is("link_closed"))
  {
    backoff_sequence(B_10_10, 2U);
    CHECK(online_count == 3U && g_net_link_lost == 2U && g_net_err_tcp == 2U);
    CHECK(st.lost == g_cloud_dropped && st.dropped_delivered == 0U && ok_after(online_at[2]) >= 5U);
  }
  else if (is("pdp_deact"))
  {
    CHECK(online_count == 2U && g_net_link_lost == 1U && g_net_err_tcp == 1U);
    CHECK(backoff_s[0] == 10U && ok_after(online_at[1]) >= 3U);
  }
  else if (is("session_lost_silently"))
  {
    CHECK(online_count == 2U && g_net_link_lost == 1U && g_cloud_dropped == 1U && st.lost == 1U);
    CHECK(strstr(logs, "AT+MQTTSTATU reports") != NULL);
  }
  else if (is("modem_restart"))
  {
    CHECK(g_net_modem_restarts == 1U && modem.restarts == 1U && online_count == 2U);
    CHECK(g_cloud_dropped == 1U && st.lost == 1U && strstr(logs, "check 5V/VBAT") != NULL);
  }
  else if (is("mqtt_wedged") || is("mqtt_wedged_reset_ok_lost"))
  {
    uint32_t reset_at = first_cmd_after("AT+RESET", 1, 0U), sync_at;
    /* As on the board: two silent MCONNECTs, then one planned restart. */
    CHECK(modem.resets == 1U && g_net_modem_resets == 1U && modem.restarts == 1U);
    CHECK(g_net_modem_restarts == 0U && online_count == 2U && g_net_sessions == 2U);
    CHECK(count_cmd("AT+MCONNECT") == 4U && reset_at != NEVER);
    CHECK(strstr(logs, "[NET][RESET] module rebooted after AT+RESET") != NULL);
    CHECK(strstr(logs, "check 5V/VBAT") == NULL && strstr(logs, "no RDY within") == NULL);
    /* RDY ~2 s after OK, then 2 s settle before the first AT. */
    sync_at = first_cmd_after("AT", 1, reset_at + 1U);
    CHECK(sync_at != NEVER && sync_at - reset_at >= 4000U && sync_at - reset_at <= 4500U);
    /* The wedging publish reached the broker but was never acknowledged. */
    CHECK(st.dropped_delivered == 1U && st.dups == 0U && ok_after(online_at[1]) >= 10U);
  }
  else if (is("mqtt_wedged_reset_refused"))
  {
    /* Refused: no reboot, reconnect normally, retry the reset later. */
    CHECK(online_count == 1U && !Air780_Mqtt_IsOnline() && modem.restarts == 0U);
    CHECK(modem.resets >= 2U && modem.resets <= 6U && g_net_modem_resets == modem.resets);
    CHECK(strstr(logs, "step=MODEM_RESET result=ERROR") != NULL);
  }
  else if (is("slow_boot"))
  {
    clean_reports(8U);
    CHECK(g_net_modem_restarts == 0U && g_net_err_timeout >= 1U);
    CHECK(offline_count == 0U && online_count == 1U);
  }
  else if (is("mcu_reset_session_kept"))
  {
    steady(10U);
    CHECK(modem.mipclose_ok == 1U);
  }
  else if (is("downlinks"))
  {
    steady(15U);
    CHECK(st.pongs == 6U && st.pong_next == 6U && st.pong_skipped == 0U && npong_expected == 7U);
    CHECK(g_cloud_pings == 6U && g_cloud_receipts_ok == 6U && g_cloud_receipts_lost == 0U);
    CHECK(g_cloud_downlink_ignored == 1U && g_net_downlinks == 7U && g_net_downlink_drops == 1U);
    CHECK(nup == st.reports + 6U); /* no other publish, e.g. for reboot_now */
  }
  else if (is("msub_hazards"))
  {
    clean_reports(12U);
    CHECK(online_count == 1U && offline_count == 0U && g_net_link_lost == 0U && g_net_pub_fail == 0U);
    CHECK(g_net_downlink_drops == 3U && g_net_downlinks == 0U);
    CHECK(g_net_line_overflow == 2U && g_net_rx_noise >= 3U);
  }
  else if (is("uart_faults"))
  {
    CHECK(g_net_err_uart == 2U && g_cloud_retries == 2U && st.dups == 2U && g_cloud_dropped == 0U);
    CHECK(online_count == 1U && offline_count == 0U && g_net_rx_overflow > 0U && g_net_uart_errors == 1U);
    cadence();
  }
  else if (is("tx_never_completes"))
  {
    CHECK(abort_count == 1U && g_net_tx_fail == 1U && g_net_err_uart == 1U && g_cloud_retries == 1U);
    CHECK(st.dups == 0U && g_cloud_dropped == 0U && online_count == 1U && offline_count == 0U);
  }
  else if (is("ore_during_connect"))
  {
    clean_reports(5U);
    CHECK(offline_count == 1U && g_net_retries == 1U && g_net_err_uart == 1U);
    CHECK(online_count == 1U && backoff_s[0] == 10U);
  }
  else if (is("late_reply_drained"))
  {
    clean_reports(8U);
    CHECK(g_net_err_timeout == 1U && online_count == 1U && offline_count == 0U);
    cadence();
  }
  else if (is("log_queue_full"))
  {
    steady(10U);
    CHECK(g_net_log_drops > 0U && g_cloud_log_drops > 0U);
  }
  else if (is("uart4_init_failed"))
  {
    never_online();
    CHECK(tx_starts == 0U && g_net_err_uart >= 15U && offline_count >= 1U && lost_rx > 0U);
  }
  else if (is("keys"))
  {
    CHECK(online_count == 2U && modem.mipclose_ok >= 1U && online_at[1] - 41000U < 4000U);
    CHECK(strstr(logs, "back-off ended by key r") != NULL && strstr(logs, "[NET] h=help") != NULL);
    CHECK(strstr(logs, "[NET][STATUS]") != NULL && strstr(logs, "[CLOUD][STATUS]") != NULL);
    CHECK(st.hello >= 1U && st.valid >= 5U && count_cmd("AT+MQTTSTATU") >= 3U);
  }
  else if (is("recent_good_then_timeout") || is("recent_good_then_crc"))
  {
    clean_reports(10U);
    CHECK(st.invalid == 1U && st.valid == g_cloud_created - 1U);
    CHECK(strstr(local_payload[2], is("recent_good_then_crc") ? "probe_crc" : "probe_timeout") != NULL);
    CHECK(strstr(local_payload[3], "\"valid\":true") != NULL);
  }
  else if (is("false_puback"))
  {
    CHECK(local_tx[1] == 2U && g_net_err_unacked == 1U && st.dups == 1U);
    CHECK(local_ok[1] == 1U && g_cloud_dropped == 0U);
  }
  else if (is("missing_version"))
  {
    never_online();
    CHECK(count_cmd("AT+CGMR") > 0U && count_cmd("AT+CFUN=1") == 0U);
  }
  else if (is("probe_absent") || is("probe_crc"))
  {
    clean_reports(10U);
    CHECK(st.valid == 0U && st.invalid == g_cloud_created);
    CHECK(all_payloads_contain(is("probe_crc") ? "\"error\":\"probe_crc\"" : "\"error\":\"probe_timeout\""));
  }
  else if (is("probe_unplugged_window"))
  {
    clean_reports(18U);
    CHECK(st.invalid >= 5U && st.invalid <= 7U && st.valid >= 10U);
    for (s = 1U; s <= g_cloud_created; s++)
    {
      at = local_new_at[s] - tick0;
      valid = strstr(local_payload[s], "\"valid\":true") != NULL;
      if (at >= 105000U && at <= 160000U) CHECK(!valid && strstr(local_payload[s], "probe_timeout") != NULL);
      else if (at < 99000U || at > 165000U) CHECK(valid);
    }
  }
  else if (is("tick_wrap"))
  {
    steady(25U);
    CHECK(tick < tick0); /* the 32-bit ms counter really wrapped */
  }
  else if (is("mpubex_ok"))
  {
    steady(10U);
    CHECK(count_cmd("AT+MPUB=") == 0U && count_cmd("AT+MPUBEX=\"") == g_net_mpubex_used);
    CHECK(g_net_mpubex_used >= 10U && g_net_mpubex_supported == 1U && st.pongs == 1U);
  }
  else if (is("mpubex_probe_unsupported"))
  {
    steady(10U);
    CHECK(g_net_mpubex_supported == 0U && count_cmd("AT+MPUBEX=\"") == 0U && count_cmd("AT+MPUB=") >= 10U);
  }
  else if (is("mpubex_refused"))
  {
    CHECK(count_cmd("AT+MPUBEX=\"") == 1U && count_cmd("AT+MPUBEX=?") == 2U && g_net_mpubex_supported == 0U);
    CHECK(g_cloud_retries == 1U && st.dups == 0U && st.lost == 0U && g_cloud_dropped == 0U);
    CHECK(online_count == 2U);
  }
  else if (is("mpubex_prompt_lost"))
  {
    CHECK(!flush_announced && g_net_err_timeout >= 1U && count_cmd("AT+MPUBEX=\"") == 3U);
    CHECK(online_count == 2U && g_net_mpubex_supported == 0U);
    CHECK(st.dropped_delivered == 0U && st.lost >= 1U && ok_after(online_at[1]) >= 3U);
    CHECK(g_net_modem_restarts == 1U && strstr(logs, "[NET][WAIT_RDY]") != NULL);
    CHECK(first_cmd_after("AT", 1, 35000U) >= 57000U && modem.junk_lines == 0U);
  }
  else if (is("mpubex_silent"))
  {
    CHECK(!flush_announced && modem.junk_lines == 0U && count_cmd("AT+MPUBEX=\"") == 2U);
    CHECK(online_count == 1U && !Air780_Mqtt_IsOnline() && strstr(logs, "[NET][WAIT_RDY]") != NULL);
    CHECK(st.lost >= 1U && st.dropped_delivered == 0U && modem.publishes == 1U);
    CHECK(first_cmd_after("", 0, 25000U) == NEVER);
  }
  else if (is("mpubex_closed"))
  {
    CHECK(g_net_link_lost == 1U && online_count == 2U && !flush_announced);
    CHECK(count_cmd("AT+MPUB=") == 0U && g_net_mpubex_supported == 1U);
    CHECK(g_cloud_dropped == 1U && st.lost == 1U);
  }
  else fail("no expectations for this scenario", __LINE__);
}

int main(int argc, char **argv)
{
  uint32_t i;
  int trace = argc >= 3 && strcmp(argv[2], "--offline-trace") == 0;
  if (argc < 2 || argc > 4 || (argc > 2 && !trace))
  {
    fprintf(stderr, "usage: cloud_host <scenario> [--offline-trace [ping_seq_N]]\n");
    return 2;
  }
  scenario = argv[1];
  if (argc == 4)
  {
    const char *payload = argv[3];
    size_t length = strlen(payload);
    if ((!is("hello_stage_b") && !is("json_ping") && !starts(scenario, "g2_")) || length < 10U || length > 19U ||
        strncmp(payload, "ping_seq_", 9U) != 0 || strspn(payload + 9, "0123456789") != length - 9U)
    {
      fprintf(stderr, "expected a ping scenario and ping_seq_ followed by 1 to 10 digits\n");
      return 2;
    }
    test_ping = payload;
  }
  configure();
  sim_init();
  RS485_Probe_Init();
  in_net = 1U;
  Air780_Mqtt_Init();
  CloudReport_Init(0x1234ABCDU, 1U, "POR");
  in_net = 0U;
  while (tick - tick0 < run_ms) loop_once();
  common();
  expect();
  printf("PASS %s: online_at=%lums sessions=%lu reports=%lu ok=%lu valid=%lu invalid=%lu hello=%lu dropped=%lu lost=%lu retries=%lu broker_dups=%lu pongs=%lu at_cmds=%lu ok_valid=%lu\n",
         scenario, (unsigned long)(online_seen ? first_online : 0U), (unsigned long)g_net_sessions,
         (unsigned long)g_cloud_created, (unsigned long)g_cloud_ok, (unsigned long)st.valid,
         (unsigned long)st.invalid, (unsigned long)st.hello, (unsigned long)g_cloud_dropped,
         (unsigned long)st.lost, (unsigned long)g_cloud_retries, (unsigned long)st.dups,
         (unsigned long)st.pongs, (unsigned long)ncmd, (unsigned long)g_cloud_ok_valid);
  if (trace)
  {
    /* Export the broker's decoded publications separately from the UART log. */
    printf("@R8_SIM_TOPIC\t%s\n", CLOUD_TOPIC_UP);
    for (i = 0U; i < nup; i++) printf("@R8_SIM_UP\t%s\n", up_msg[i]);
    puts("@R8_SIM_UART");
    if (fwrite(logs, 1U, log_length, stdout) != log_length || fflush(stdout) != 0) return 1;
  }
  return 0;
}

/* R8 report layer: real RS485 samples -> JSON (or hello_seq_N) -> MQTT up.
 * Sampling stays in rs485_probe_test.c (every 2 s). Reporting starts with
 * the first MQTT session; then one report is created every
 * CLOUD_REPORT_PERIOD_MS with the next seq. Values are sent only for a probe
 * sample completed after the previous report and at most SAMPLE_MAX_AGE_MS
 * old; otherwise valid=false with null values and the failure class, never
 * zero or a repeated old reading. A retry resends the same bytes with the
 * same seq. There is no offline buffer: a report not acknowledged by the end
 * of its slot is dropped and counted. A downlink starting with "ping" gets
 * one receipt; nothing else is acted on. Main loop only. */
#include "cloud_report.h"
#include "air780_mqtt.h"
#include "app_config.h"
#if CLOUD_G2_ENABLED
#include "gnss_g2.h"
#endif
#include "rs485_probe_test.h"
#include "usart1_test.h"
#include <stdio.h>
#include <string.h>

#define SAMPLE_MAX_AGE_MS   5000U
#define MAX_TRIES           3U
#define RETRY_DELAY_MS      1000U
#define RECEIPT_WINDOW_MS   10000U
#define FLIGHT_WATCHDOG_MS  60000U
#define RECEIPT_TOKEN_BIT   0x80000000UL
#define ECHO_MAX            40U

enum { FLIGHT_NONE = 0, FLIGHT_REPORT = 1, FLIGHT_RECEIPT = 2, FLIGHT_LOCATION = 3 };

#if CLOUD_G2_ENABLED
#define LOCATION_RETRY_MS    30000U
#define LOCATION_SLOT_ROOM_MS 6000U /* PUBACK window plus command/loop margin */
#define LOCATION_TOKEN_BIT   0x40000000UL
#define LOCAL_SERIAL_MASK    0x3FFFFFFFUL
#define REPORT_TOKEN(seq)    ((seq) & LOCAL_SERIAL_MASK)
#else
#define REPORT_TOKEN(seq)    (seq)
#endif

typedef struct
{
  uint32_t sample, ms, water, ec, ph;
  int32_t temperature;
} Sample;

volatile uint32_t g_cloud_mode, g_cloud_started, g_cloud_open;
volatile uint32_t g_cloud_created, g_cloud_valid_reports, g_cloud_invalid_reports;
volatile uint32_t g_cloud_attempts, g_cloud_ok, g_cloud_ok_valid;
volatile uint32_t g_cloud_failed_tries, g_cloud_retries, g_cloud_dropped;
volatile uint32_t g_cloud_unowned, g_cloud_last_seq, g_cloud_last_ok_seq;
volatile uint32_t g_cloud_pings, g_cloud_receipts_ok, g_cloud_receipts_lost;
volatile uint32_t g_cloud_downlink_ignored, g_cloud_boot_id_random;
volatile uint32_t g_cloud_log_drops;
char g_cloud_boot_id[9];

static char reset_cause[8];
/* Newest CRC-checked probe sample, and the sample used by the last report. */
static Sample latest;
static uint32_t latest_valid, reported_sample;
/* Last completed acquisition outcome. An in-flight request is not a failure. */
static uint32_t base_timeout, base_crc, base_exception, base_error;
static const char *last_probe_error;
static uint32_t slot_from, flight, flight_since;
/* The open report keeps its bytes until it ends; retries resend them. */
static char report_text[AIR780_MQTT_PAYLOAD_MAX + 1U];
static uint32_t report_seq, report_valid, report_tries, wait_from, wait_ms;
static char receipt_text[AIR780_MQTT_PAYLOAD_MAX + 1U];
static uint32_t receipt_pending, receipt_token, receipt_at;
#if CLOUD_G2_ENABLED
/* One ordered stream shares FLIGHT_LOCATION. sample_index is the next slot
 * not durably acknowledged (1..12, then 13). Do not replace its payload
 * or expected ACK until any outstanding transport result has also drained. */
/* Includes the NUL. Never silently truncate a receipt for a changed device ID. */
typedef char SampleAckFits[(sizeof("sample_saved:" CLOUD_DEVICE_ID ":00000000-1:12") <= AIR780_MQTT_DOWNLINK_MAX) ? 1 : -1];
static char location_text[AIR780_MQTT_PAYLOAD_MAX + 1U];
static char expected_ack[AIR780_MQTT_DOWNLINK_MAX];
static unsigned sample_index;
static uint32_t sample_item, item_acked;
static uint32_t location_sent, location_saved, location_token;
static uint32_t location_wait, location_at;
#endif

static void Log(const char *text)
{
  if (USART1_Log(text) != HAL_OK) g_cloud_log_drops++;
}

static uint32_t Elapsed(uint32_t now, uint32_t then, uint32_t delay)
{
  uint32_t delta = now - then;
  return (delta < 0x80000000UL && delta >= delay) ? 1U : 0U;
}

/* Keeps [A-Za-z0-9_.:-]; anything else becomes '_' (JSON and AT safe). */
static void Sanitize(char *out, size_t size, const char *in)
{
  uint32_t i;
  char c;
  for (i = 0U; i + 1U < size && in[i] != '\0'; i++)
  {
    c = in[i];
    out[i] = (char)(((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') ||
                     c == '_' || c == '.' || c == ':' || c == '-') ? c : '_');
  }
  out[i] = '\0';
}

/* x10 fixed point to text: -101 -> "-10.1", 5 -> "0.5". */
static void X10(char *out, size_t size, int32_t value)
{
  uint32_t magnitude = (value < 0) ? (uint32_t)(-(value + 1)) + 1U : (uint32_t)value;
  snprintf(out, size, "%s%lu.%lu", (value < 0) ? "-" : "",
           (unsigned long)(magnitude / 10U), (unsigned long)(magnitude % 10U));
}

static void SetBaseline(void)
{
  base_timeout = g_rs485_timeout_count;
  base_crc = g_rs485_crc_error_count;
  base_exception = g_rs485_exception_count;
  base_error = g_rs485_error_count;
}

static void TrackSample(void)
{
  /* Starting a request clears valid temporarily. A completed failure is
   * identified by the counter and supersedes even a recent good frame. */
  if (g_rs485_error_count != base_error)
  {
    latest_valid = 0U;
    if (g_rs485_timeout_count != base_timeout) last_probe_error = "probe_timeout";
    else if (g_rs485_crc_error_count != base_crc) last_probe_error = "probe_crc";
    else if (g_rs485_exception_count != base_exception) last_probe_error = "probe_exception";
    else last_probe_error = "probe_error";
    SetBaseline();
  }
  if (!g_rs485_valid || (latest_valid && g_rs485_sample_count == latest.sample)) return;
  latest.sample = g_rs485_sample_count;
  latest.ms = g_rs485_sample_ms;
  latest.temperature = g_rs485_temperature_x10;
  latest.water = g_rs485_water_x10;
  latest.ec = g_rs485_ec_uScm;
  latest.ph = g_rs485_ph_x10;
  last_probe_error = NULL;
  latest_valid = 1U;
}

static const char *ProbeError(void)
{
  if (last_probe_error != NULL) return last_probe_error;
  if (latest_valid && latest.sample != reported_sample) return "stale_sample";
  return "no_new_sample";
}

static uint32_t BuildReport(uint32_t now)
{
  static char head[192];
  char t[16], w[16], p[16];
  uint32_t age;
  int n;
  report_valid = 0U;
  if (g_cloud_mode == CLOUD_PAYLOAD_HELLO)
  {
    n = snprintf(report_text, sizeof(report_text), "hello_seq_%lu", (unsigned long)report_seq);
    return (n > 0 && (uint32_t)n < sizeof(report_text)) ? 1U : 0U;
  }
  n = snprintf(head, sizeof(head),
    "{\"v\":1,\"device_id\":\"%s\",\"boot_id\":\"%s\",\"seq\":%lu,\"uptime_ms\":%lu,\"reset\":\"%s\"",
    CLOUD_DEVICE_ID, g_cloud_boot_id, (unsigned long)report_seq, (unsigned long)now, reset_cause);
  if (n <= 0 || (uint32_t)n >= sizeof(head)) return 0U;
  age = now - latest.ms;
  if (age >= 0x80000000UL) age = 0U; /* stamped one tick after now */
  if (latest_valid && latest.sample != reported_sample && age < SAMPLE_MAX_AGE_MS)
  {
    X10(t, sizeof(t), latest.temperature);
    X10(w, sizeof(w), (int32_t)latest.water);
    X10(p, sizeof(p), (int32_t)latest.ph);
    n = snprintf(report_text, sizeof(report_text),
      "%s,\"valid\":true,\"sample\":%lu,\"sample_age_ms\":%lu,\"temperature_c\":%s,\"moisture_pct\":%s,\"ec_us_cm\":%lu,\"ph\":%s}",
      head, (unsigned long)latest.sample, (unsigned long)age, t, w, (unsigned long)latest.ec, p);
    report_valid = 1U;
  }
  else
  {
    n = snprintf(report_text, sizeof(report_text),
      "%s,\"valid\":false,\"error\":\"%s\",\"sample\":null,\"sample_age_ms\":null,\"temperature_c\":null,\"moisture_pct\":null,\"ec_us_cm\":null,\"ph\":null}",
      head, ProbeError());
  }
  return (n > 0 && (uint32_t)n < sizeof(report_text)) ? 1U : 0U;
}

static void Drop(const char *reason)
{
  static char text[160];
  g_cloud_dropped++;
  g_cloud_open = 0U;
  snprintf(text, sizeof(text), "[CLOUD][DROP] seq=%lu tries=%lu reason=%s\r\n",
           (unsigned long)report_seq, (unsigned long)report_tries, reason);
  Log(text);
}

static void Create(uint32_t now)
{
  static char text[AIR780_MQTT_PAYLOAD_MAX + 48U];
  report_seq = g_cloud_last_seq + 1U;
  g_cloud_last_seq = report_seq;
  g_cloud_created++;
  report_tries = 0U;
  wait_from = now;
  wait_ms = 0U;
  if (!BuildReport(now))
  {
    Drop("payload does not fit");
    return;
  }
  if (g_cloud_mode != CLOUD_PAYLOAD_HELLO)
  {
    if (report_valid)
    {
      g_cloud_valid_reports++;
      reported_sample = latest.sample;
    }
    else g_cloud_invalid_reports++;
  }
  g_cloud_open = 1U;
  /* This line is the local record the PC reconciliation tool reads. */
  snprintf(text, sizeof(text), "[CLOUD][NEW] seq=%lu payload=%s\r\n",
           (unsigned long)report_seq, report_text);
  Log(text);
}

static void NewSlot(uint32_t now)
{
  if (g_cloud_open)
    Drop((report_tries == 0U) ? "offline during its slot (R8 has no offline buffer)" :
                                "not acknowledged within its slot");
  slot_from += CLOUD_REPORT_PERIOD_MS;
  /* After a long stall, restart the cadence instead of creating a burst. */
  if (Elapsed(now, slot_from, CLOUD_REPORT_PERIOD_MS)) slot_from = now;
  Create(now);
}

#if CLOUD_G2_ENABLED
static void PollLocation(uint32_t now)
{
  char ack[AIR780_MQTT_DOWNLINK_MAX];
  const char *payload;
  size_t len;
  while (Air780_Mqtt_TakeLocationAck(ack, (uint32_t)sizeof(ack)))
  {
    if (!location_sent || item_acked || strcmp(ack, expected_ack) != 0) continue;
    item_acked = 1U;
    if (sample_item)
    {
      char text[AIR780_MQTT_DOWNLINK_MAX + 24U];
      snprintf(text, sizeof(text), "[G2][SAMPLE_SAVED] %s\r\n", ack);
      Log(text);
    }
    else
    {
      location_saved = 1U;
      G2_LocationSaved();
      Log("[G2][SAVED] matching application ACK; location delivery complete\r\n");
    }
    /* Never release the transport here: an application ACK can precede PUBACK. */
  }
  if (location_saved) return;
  if (item_acked)
  {
    if (flight == FLIGHT_LOCATION) return;
    sample_index++;
    location_text[0] = '\0';
    location_sent = item_acked = location_wait = 0U; /* new index: no retry delay */
  }
  if (location_wait && Elapsed(now, location_at, LOCATION_RETRY_MS)) location_wait = 0U;
  if (location_text[0] != '\0') return;
  if (sample_index <= G2_SLOT_COUNT)
  {
    if (G2_SamplePayload(g_cloud_boot_id, sample_index, location_text, sizeof(location_text)))
    {
      sample_item = 1U;
      snprintf(expected_ack, sizeof(expected_ack), "sample_saved:%s:%s-1:%u",
               CLOUD_DEVICE_ID, g_cloud_boot_id, sample_index);
      return;
    }
    location_text[0] = '\0';
    if (sample_index != 1U) return;
  }
  /* G2 exposes the final only when frozen. Before all 12 committed slots,
   * the sole permitted final is the legacy pre-first-fix no_fix. */
  payload = G2_LocationPayload(g_cloud_boot_id);
  if (payload == NULL) return;
  if (sample_index <= G2_SLOT_COUNT &&
      strstr(payload, "\"status\":\"no_fix\",\"reason\":\"timeout\"") == NULL &&
      strstr(payload, "\"status\":\"no_fix\",\"reason\":\"gnss_error\"") == NULL) return;
  len = strlen(payload);
  if (len == 0U || len >= sizeof(location_text)) return;
  memcpy(location_text, payload, len + 1U);
  sample_item = 0U;
  snprintf(expected_ack, sizeof(expected_ack), "saved:%s:%s-1", CLOUD_DEVICE_ID, g_cloud_boot_id);
}

static void SendLocation(uint32_t now)
{
  uint32_t age = now - slot_from;
  uint32_t token;
  HAL_StatusTypeDef status;
  if (item_acked || location_wait || location_text[0] == '\0') return;
  if (age >= CLOUD_REPORT_PERIOD_MS || CLOUD_REPORT_PERIOD_MS - age < LOCATION_SLOT_ROOM_MS) return;
  token = LOCATION_TOKEN_BIT | ((location_token + 1U) & LOCAL_SERIAL_MASK);
  status = Air780_Mqtt_Publish(location_text, token);
  if (status == HAL_BUSY) return; /* not accepted; arbitration repeats next poll */
  location_wait = 1U;
  location_at = now;
  if (status != HAL_OK)
  {
    Log("[G2][TX] location rejected locally; retry deferred\r\n");
    return;
  }
  location_sent = 1U;
  location_token = token;
  flight = FLIGHT_LOCATION;
  flight_since = now;
  Log(sample_item ? "[G2][TX] sample submitted; awaiting sample_saved ACK\r\n" :
                    "[G2][TX] location submitted; awaiting saved ACK\r\n");
}
#endif

static void HandleResult(const Air780_PublishResult *result, uint32_t now)
{
  static char text[192];
#if CLOUD_G2_ENABLED
  if (flight == FLIGHT_LOCATION && result->token == location_token)
  {
    flight = FLIGHT_NONE;
    location_at = now;
    location_wait = 1U;
    Log(result->outcome == AIR_RES_OK ? "[G2][MQTT] PUBACK (transport only)\r\n" :
                                       "[G2][MQTT] publish failed\r\n");
    return;
  }
#endif
  if (flight == FLIGHT_RECEIPT && result->token == receipt_token)
  {
    flight = FLIGHT_NONE;
    receipt_pending = 0U;
    if (result->outcome == AIR_RES_OK) g_cloud_receipts_ok++;
    else g_cloud_receipts_lost++;
    snprintf(text, sizeof(text), "[CLOUD][PONG] %s result=%s\r\n",
             (result->outcome == AIR_RES_OK) ? "sent" : "lost",
             Air780_Mqtt_ResultName(result->outcome));
    Log(text);
    return;
  }
  if (flight != FLIGHT_REPORT || result->token != REPORT_TOKEN(report_seq) || !g_cloud_open)
  {
    g_cloud_unowned++;
    Log("[CLOUD][WARN] publish result without a matching request ignored\r\n");
    return;
  }
  flight = FLIGHT_NONE;
  if (result->outcome == AIR_RES_OK)
  {
    g_cloud_ok++;
    if (report_valid) g_cloud_ok_valid++;
    g_cloud_last_ok_seq = report_seq;
    g_cloud_open = 0U;
    snprintf(text, sizeof(text), "[CLOUD][OK] seq=%lu try=%lu ms=%lu PUBACK ok=%lu dropped=%lu\r\n",
             (unsigned long)report_seq, (unsigned long)report_tries,
             (unsigned long)result->elapsed_ms, (unsigned long)g_cloud_ok,
             (unsigned long)g_cloud_dropped);
    Log(text);
    return;
  }
  g_cloud_failed_tries++;
  snprintf(text, sizeof(text), "[CLOUD][FAIL] seq=%lu try=%lu result=%s\r\n",
           (unsigned long)report_seq, (unsigned long)report_tries,
           Air780_Mqtt_ResultName(result->outcome));
  Log(text);
  if (report_tries >= MAX_TRIES) Drop("3 publish attempts failed");
  else if (!Elapsed(now, slot_from, CLOUD_REPORT_PERIOD_MS))
  {
    /* Same bytes, same seq: the receiver removes a duplicate by seq. */
    wait_from = now;
    wait_ms = RETRY_DELAY_MS;
  }
  /* Otherwise the slot is over and NewSlot drops it. */
}

static void HandleDownlink(const char *payload, uint32_t now)
{
  static char text[128];
  char echo[ECHO_MAX + 1U];
  int n;
  if (strncmp(payload, "ping", 4U) != 0)
  {
    g_cloud_downlink_ignored++;
    Log("[CLOUD][DOWN] ignored: R8 answers ping only and performs no control\r\n");
    return;
  }
  g_cloud_pings++;
  Sanitize(echo, sizeof(echo), payload);
  receipt_token = RECEIPT_TOKEN_BIT | (g_cloud_pings & 0x7FFFFFFFUL);
  if (g_cloud_mode == CLOUD_PAYLOAD_HELLO)
    n = snprintf(receipt_text, sizeof(receipt_text), "pong_%s", echo);
  else
    n = snprintf(receipt_text, sizeof(receipt_text),
      "{\"v\":1,\"type\":\"pong\",\"device_id\":\"%s\",\"boot_id\":\"%s\",\"re\":\"%s\",\"uptime_ms\":%lu}",
      CLOUD_DEVICE_ID, g_cloud_boot_id, echo, (unsigned long)now);
  if (n <= 0 || (uint32_t)n >= sizeof(receipt_text))
  {
    g_cloud_receipts_lost++;
    return;
  }
  receipt_pending = 1U;
  receipt_at = now;
  snprintf(text, sizeof(text), "[CLOUD][PING] re=%s receipt queued\r\n", echo);
  Log(text);
}

static void Send(uint32_t now)
{
  static char text[64];
  HAL_StatusTypeDef status;
  if (receipt_pending && flight != FLIGHT_RECEIPT && Elapsed(now, receipt_at, RECEIPT_WINDOW_MS))
  {
    receipt_pending = 0U;
    g_cloud_receipts_lost++;
    Log("[CLOUD][PONG] lost: no MQTT session within 10s\r\n");
  }
  if (flight != FLIGHT_NONE || !Air780_Mqtt_IsOnline()) return;
  if (receipt_pending)
  {
    status = Air780_Mqtt_Publish(receipt_text, receipt_token);
    if (status == HAL_OK)
    {
      flight = FLIGHT_RECEIPT;
      flight_since = now;
      return;
    }
    if (status == HAL_BUSY) return;
    receipt_pending = 0U;
    g_cloud_receipts_lost++;
  }
  if (!g_cloud_open)
  {
#if CLOUD_G2_ENABLED
    SendLocation(now); /* neither a pong nor a soil report (including a retry) is pending */
#endif
    return;
  }
  if (!Elapsed(now, wait_from, wait_ms)) return;
  status = Air780_Mqtt_Publish(report_text, REPORT_TOKEN(report_seq));
  if (status == HAL_OK)
  {
    flight = FLIGHT_REPORT;
    flight_since = now;
    report_tries++;
    g_cloud_attempts++;
    if (report_tries > 1U) g_cloud_retries++;
    snprintf(text, sizeof(text), "[CLOUD][TX] seq=%lu try=%lu\r\n",
             (unsigned long)report_seq, (unsigned long)report_tries);
    Log(text);
  }
  else if (status == HAL_ERROR) Drop("payload rejected by the MQTT layer");
}

static void Status(void)
{
  static char text[320];
  snprintf(text, sizeof(text),
    "[CLOUD][STATUS] mode=%s started=%lu boot_id=%s rng=%lu reset=%s created=%lu valid=%lu invalid=%lu ok=%lu ok_valid=%lu dropped=%lu open=%lu\r\n",
    (g_cloud_mode == CLOUD_PAYLOAD_HELLO) ? "hello" : "json",
    (unsigned long)g_cloud_started, g_cloud_boot_id, (unsigned long)g_cloud_boot_id_random,
    reset_cause, (unsigned long)g_cloud_created, (unsigned long)g_cloud_valid_reports,
    (unsigned long)g_cloud_invalid_reports, (unsigned long)g_cloud_ok,
    (unsigned long)g_cloud_ok_valid, (unsigned long)g_cloud_dropped,
    (unsigned long)g_cloud_open);
  Log(text);
  snprintf(text, sizeof(text),
    "[CLOUD][STATUS] attempts=%lu failed_tries=%lu retries=%lu last_seq=%lu last_ok_seq=%lu pings=%lu pong_ok=%lu pong_lost=%lu down_ignored=%lu unowned=%lu log_drop=%lu\r\n",
    (unsigned long)g_cloud_attempts, (unsigned long)g_cloud_failed_tries,
    (unsigned long)g_cloud_retries, (unsigned long)g_cloud_last_seq,
    (unsigned long)g_cloud_last_ok_seq, (unsigned long)g_cloud_pings,
    (unsigned long)g_cloud_receipts_ok, (unsigned long)g_cloud_receipts_lost,
    (unsigned long)g_cloud_downlink_ignored, (unsigned long)g_cloud_unowned,
    (unsigned long)g_cloud_log_drops);
  Log(text);
}

void CloudReport_Init(uint32_t boot_random, uint32_t random_ok, const char *reset_name)
{
  static char text[224];
  g_cloud_mode = CLOUD_PAYLOAD_MODE;
  g_cloud_started = g_cloud_open = 0U;
  g_cloud_created = g_cloud_valid_reports = g_cloud_invalid_reports = 0U;
  g_cloud_attempts = g_cloud_ok = g_cloud_ok_valid = 0U;
  g_cloud_failed_tries = g_cloud_retries = g_cloud_dropped = 0U;
  g_cloud_unowned = g_cloud_last_seq = g_cloud_last_ok_seq = 0U;
  g_cloud_pings = g_cloud_receipts_ok = g_cloud_receipts_lost = 0U;
  g_cloud_downlink_ignored = g_cloud_log_drops = 0U;
  memset(&latest, 0, sizeof(latest));
  latest_valid = reported_sample = 0U;
  last_probe_error = NULL;
  slot_from = flight_since = 0U;
  flight = FLIGHT_NONE;
  report_seq = report_valid = report_tries = wait_from = wait_ms = 0U;
  receipt_pending = receipt_token = receipt_at = 0U;
  report_text[0] = receipt_text[0] = '\0';
  g_cloud_boot_id_random = random_ok ? 1U : 0U;
  snprintf(g_cloud_boot_id, sizeof(g_cloud_boot_id), "%08lx", (unsigned long)boot_random);
#if CLOUD_G2_ENABLED
  sample_index = 1U;
  sample_item = item_acked = 0U;
  expected_ack[0] = location_text[0] = '\0';
  location_sent = location_saved = location_token = location_wait = location_at = 0U;
#endif
  Sanitize(reset_cause, sizeof(reset_cause), (reset_name != NULL) ? reset_name : "unknown");
  SetBaseline();
  snprintf(text, sizeof(text),
    "[CLOUD] R8 report device=%s boot_id=%s reset=%s mode=%s period=%lus; starts with the first MQTT session\r\n",
    CLOUD_DEVICE_ID, g_cloud_boot_id, reset_cause,
    (g_cloud_mode == CLOUD_PAYLOAD_HELLO) ? "hello" : "json",
    (unsigned long)(CLOUD_REPORT_PERIOD_MS / 1000U));
  Log(text);
  if (!random_ok) Log("[CLOUD][WARN] hardware RNG failed: boot_id may repeat after a reset\r\n");
  Log("[CLOUD] keys: l=report statistics m=switch hello_seq / probe JSON\r\n");
}

void CloudReport_Poll(uint32_t now_ms)
{
  Air780_PublishResult result;
  char down[AIR780_MQTT_DOWNLINK_MAX];
  TrackSample();
#if CLOUD_G2_ENABLED
  PollLocation(now_ms);
#endif
  if (Air780_Mqtt_TakePublishResult(&result)) HandleResult(&result, now_ms);
  if (flight != FLIGHT_NONE && Elapsed(now_ms, flight_since, FLIGHT_WATCHDOG_MS))
  {
    /* The MQTT layer always reports; this only guards against a lost result.
     * A late result for the abandoned request is then counted as unowned. */
    Log("[CLOUD][WARN] no publish result within 60s; request abandoned\r\n");
    if (flight == FLIGHT_RECEIPT)
    {
      receipt_pending = 0U;
      g_cloud_receipts_lost++;
    }
#if CLOUD_G2_ENABLED
    else if (flight == FLIGHT_LOCATION)
    {
      location_at = now_ms;
      location_wait = 1U; /* keep event; a late saved ACK still counts */
    }
#endif
    else
    {
      g_cloud_failed_tries++;
      if (g_cloud_open) Drop("no publish result within 60s");
    }
    flight = FLIGHT_NONE;
  }
  if (!receipt_pending && Air780_Mqtt_TakeDownlink(down, (uint32_t)sizeof(down)))
    HandleDownlink(down, now_ms);
  if (!g_cloud_started)
  {
    if (!Air780_Mqtt_IsOnline()) return;
    g_cloud_started = 1U;
    slot_from = now_ms - CLOUD_REPORT_PERIOD_MS;
    Log("[CLOUD] first MQTT session: reporting starts, one report per slot\r\n");
  }
  /* A slow location publish can delay the physical UART, not soil sampling
   * or the slot ledger. Its callback/watchdog never settles a soil report. */
  if ((flight == FLIGHT_NONE || flight == FLIGHT_LOCATION) &&
      Elapsed(now_ms, slot_from, CLOUD_REPORT_PERIOD_MS)) NewSlot(now_ms);
  Send(now_ms);
}

uint32_t CloudReport_CommandHandler(uint8_t byte)
{
  if (byte == 'l' || byte == 'L')
  {
    Status();
    return 1U;
  }
  if (byte == 'm' || byte == 'M')
  {
    g_cloud_mode = (g_cloud_mode == CLOUD_PAYLOAD_HELLO) ? CLOUD_PAYLOAD_PROBE_JSON : CLOUD_PAYLOAD_HELLO;
    Log((g_cloud_mode == CLOUD_PAYLOAD_HELLO) ? "[CLOUD] mode=hello_seq from the next report\r\n" :
                                                 "[CLOUD] mode=probe JSON from the next report\r\n");
    return 1U;
  }
  return 0U;
}

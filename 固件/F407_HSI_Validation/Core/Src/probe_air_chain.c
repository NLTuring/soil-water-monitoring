/* R7 local end-to-end transport test. No synthetic/offline sample is sent.
 * ATE1 on the Air780 AT firmware echoes the deliberately unsupported marker
 * AT+R7ECHO. Air's expected ERROR only terminates this transport test; it is not
 * a successful business command. Actual echoed text + CRC is verified here.
 * All functions run in main context. No UART ownership or blocking delay here. */
#include "probe_air_chain.h"
#include "rs485_probe_test.h"
#include "air780_at_test.h"
#include "usart1_test.h"
#include <stdio.h>
#include <string.h>

#define SAMPLE_MAX_AGE_MS 5000U
#define RESULT_TIMEOUT_MS 10000U
#define WAIT_LOG_MS 5000U
#define PACKET_PREFIX "AT+R7ECHO=\""

typedef struct {
  uint32_t sequence, sample, ms, water, ec, ph;
  int32_t temperature;
} ChainSample;

volatile uint32_t g_chain_valid, g_chain_active;
volatile uint32_t g_chain_submit_count, g_chain_pass_count;
volatile uint32_t g_chain_fail_count, g_chain_skipped_count;
volatile uint32_t g_chain_expired_count, g_chain_unowned_count;
volatile uint32_t g_chain_log_drop_count;
volatile uint32_t g_chain_last_sequence, g_chain_last_sample;

static ChainSample pending_sample, active_sample;
static uint32_t pending_valid, seen_sample, last_seen_sample;
static uint32_t next_sequence, active_since, last_wait_log;
static char active_line[AIR780_ECHO_LINE_SIZE];

static uint32_t Elapsed(uint32_t now, uint32_t then, uint32_t delay)
{
  uint32_t delta = now - then;
  return (delta < 0x80000000UL && delta >= delay) ? 1U : 0U;
}

static void Log(const char *text)
{
  if (USART1_Log(text) != HAL_OK) g_chain_log_drop_count++;
}

static uint16_t CRC16(const char *text, uint32_t length)
{
  uint16_t crc = 0xFFFFU;
  uint32_t i, bit;
  for (i = 0U; i < length; i++) {
    crc ^= (uint8_t)text[i];
    for (bit = 0U; bit < 8U; bit++)
      crc = (crc & 1U) ? (uint16_t)((crc >> 1U) ^ 0xA001U) : (uint16_t)(crc >> 1U);
  }
  return crc;
}

static uint32_t BoundedLength(const char *text, uint32_t capacity)
{
  uint32_t i;
  for (i = 0U; i < capacity; i++) if (text[i] == '\0') return i;
  return capacity;
}

static uint32_t BuildPacket(const ChainSample *sample, char *line)
{
  static char body[128];
  int n, out;
  uint16_t crc;
  n = snprintf(body, sizeof(body), "S=%lu,N=%lu,M=%lu,T=%ld,W=%lu,E=%lu,H=%lu",
    (unsigned long)sample->sequence, (unsigned long)sample->sample,
    (unsigned long)sample->ms, (long)sample->temperature,
    (unsigned long)sample->water, (unsigned long)sample->ec,
    (unsigned long)sample->ph);
  if (n <= 0 || (uint32_t)n >= sizeof(body)) return 0U;
  crc = CRC16(body, (uint32_t)n);
  out = snprintf(line, AIR780_ECHO_LINE_SIZE, PACKET_PREFIX "%s,C=%04X\"", body, (unsigned int)crc);
  return (out > 0 && (uint32_t)out < AIR780_ECHO_LINE_SIZE) ? 1U : 0U;
}

/* Strict fixed-format decimal parsing; values and limits are always 32-bit,
 * independent of host sizeof(long). No unbounded scanf or partial conversion. */
static uint32_t UnsignedField(const char **cursor, const char *label, uint32_t *value)
{
  const char *p = *cursor;
  uint32_t n = 0U, digit, count = 0U;
  size_t label_length = strlen(label);
  if (strncmp(p, label, label_length) != 0) return 0U;
  p += label_length;
  while (*p >= '0' && *p <= '9') {
    digit = (uint32_t)(*p - '0');
    if (n > (0xFFFFFFFFUL - digit) / 10U) return 0U;
    n = n * 10U + digit;
    p++; count++;
  }
  if (count == 0U) return 0U;
  *cursor = p;
  *value = n;
  return 1U;
}

static uint32_t TemperatureField(const char **cursor, int32_t *value)
{
  const char *p = *cursor;
  uint32_t negative = 0U, magnitude;
  if (strncmp(p, ",T=", 3U) != 0) return 0U;
  p += 3U;
  if (*p == '-') { negative = 1U; p++; }
  if (!UnsignedField(&p, "", &magnitude)) return 0U;
  if ((!negative && magnitude > 2147483647UL) || (negative && magnitude > 2147483648UL)) return 0U;
  if (negative && magnitude == 2147483648UL) *value = (-2147483647L - 1L);
  else *value = negative ? -(int32_t)magnitude : (int32_t)magnitude;
  *cursor = p;
  return 1U;
}

static uint32_t ParsePacket(const char *line, ChainSample *sample)
{
  const char *body, *p, *crc_start;
  uint32_t i, received_crc = 0U, digit;
  uint32_t prefix_length = (uint32_t)strlen(PACKET_PREFIX);
  if (BoundedLength(line, AIR780_ECHO_LINE_SIZE) == AIR780_ECHO_LINE_SIZE) return 0U;
  if (strncmp(line, PACKET_PREFIX, prefix_length) != 0) return 0U;
  body = line + prefix_length;
  p = body;
  if (!UnsignedField(&p, "S=", &sample->sequence) ||
      !UnsignedField(&p, ",N=", &sample->sample) ||
      !UnsignedField(&p, ",M=", &sample->ms) ||
      !TemperatureField(&p, &sample->temperature) ||
      !UnsignedField(&p, ",W=", &sample->water) ||
      !UnsignedField(&p, ",E=", &sample->ec) ||
      !UnsignedField(&p, ",H=", &sample->ph)) return 0U;
  crc_start = p;
  if (strncmp(p, ",C=", 3U) != 0) return 0U;
  p += 3U;
  for (i = 0U; i < 4U; i++) {
    if (*p >= '0' && *p <= '9') digit = (uint32_t)(*p - '0');
    else if (*p >= 'A' && *p <= 'F') digit = (uint32_t)(*p - 'A') + 10U;
    else return 0U;
    received_crc = (received_crc << 4U) | digit;
    p++;
  }
  if (*p++ != '"' || *p != '\0') return 0U;
  return (CRC16(body, (uint32_t)(crc_start - body)) == received_crc) ? 1U : 0U;
}

static void Failed(const char *reason)
{
  static char text[160];
  g_chain_fail_count++;
  g_chain_valid = 0U;
  snprintf(text, sizeof(text), "[CHAIN][FAIL] seq=%lu sample=%lu reason=%s\r\n",
    (unsigned long)active_sample.sequence, (unsigned long)active_sample.sample, reason);
  Log(text);
  g_chain_active = 0U;
}

static void HandleResult(const Air780_EchoResult *result)
{
  static ChainSample received;
  static char text[224];
  if (!g_chain_active) {
    g_chain_unowned_count++;
    Log("[CHAIN][DROP] late/unowned Air result; not accepted as a new sample\r\n");
    return;
  }
  if (result->token != active_sample.sequence) { Failed("TOKEN_MISMATCH"); return; }
  if (result->success != 1U) { Failed("AIR_TRANSPORT"); return; }
  if (!ParsePacket(result->received, &received)) { Failed("RETURN_FORMAT_OR_CRC"); return; }
  if (strcmp(result->received, active_line) != 0) { Failed("RETURN_BYTES_MISMATCH"); return; }
  if (received.sequence != active_sample.sequence || received.sample != active_sample.sample ||
      received.ms != active_sample.ms || received.temperature != active_sample.temperature ||
      received.water != active_sample.water || received.ec != active_sample.ec || received.ph != active_sample.ph) {
    Failed("RETURN_FIELDS_MISMATCH"); return;
  }
  g_chain_pass_count++;
  g_chain_last_sequence = received.sequence;
  g_chain_last_sample = received.sample;
  g_chain_valid = (g_rs485_valid && g_rs485_sample_count == received.sample) ? 1U : 0U;
  g_chain_active = 0U;
  snprintf(text, sizeof(text), "[CHAIN][RETURN] seq=%lu sample=%lu ms=%lu T10=%ld W10=%lu EC=%lu PH10=%lu\r\n",
    (unsigned long)received.sequence, (unsigned long)received.sample,
    (unsigned long)received.ms, (long)received.temperature,
    (unsigned long)received.water, (unsigned long)received.ec, (unsigned long)received.ph);
  Log(text);
  snprintf(text, sizeof(text), "[CHAIN][PASS] seq=%lu sample=%lu match=1 crc=OK pass=%lu fail=%lu\r\n",
    (unsigned long)received.sequence, (unsigned long)received.sample,
    (unsigned long)g_chain_pass_count, (unsigned long)g_chain_fail_count);
  Log(text);
}

static void Status(void)
{
  static char text[288];
  snprintf(text, sizeof(text),
    "[CHAIN][STATUS] current_valid=%lu active=%lu pending=%lu tx=%lu pass=%lu fail=%lu skipped=%lu expired=%lu unowned=%lu last_seq=%lu last_sample=%lu log_drop=%lu\r\n",
    (unsigned long)g_chain_valid, (unsigned long)g_chain_active, (unsigned long)pending_valid,
    (unsigned long)g_chain_submit_count, (unsigned long)g_chain_pass_count,
    (unsigned long)g_chain_fail_count, (unsigned long)g_chain_skipped_count,
    (unsigned long)g_chain_expired_count, (unsigned long)g_chain_unowned_count,
    (unsigned long)g_chain_last_sequence, (unsigned long)g_chain_last_sample,
    (unsigned long)g_chain_log_drop_count);
  Log(text);
}

void ProbeAir_Chain_Init(void)
{
  memset(&pending_sample, 0, sizeof(pending_sample));
  memset(&active_sample, 0, sizeof(active_sample));
  pending_valid = seen_sample = last_seen_sample = 0U;
  next_sequence = active_since = 0U;
  active_line[0] = '\0';
  g_chain_valid = g_chain_active = 0U;
  g_chain_submit_count = g_chain_pass_count = g_chain_fail_count = 0U;
  g_chain_skipped_count = g_chain_expired_count = g_chain_unowned_count = 0U;
  g_chain_log_drop_count = g_chain_last_sequence = g_chain_last_sample = 0U;
  last_wait_log = HAL_GetTick();
  Log("[CHAIN] TEST R7: real RS485 sample -> Air UART4 ATE1 echo -> STM32 -> CH340\r\n");
  Log("[CHAIN] CRC16/MODBUS and exact returned bytes required; local transport only; l=status\r\n");
}

void ProbeAir_Chain_Poll(uint32_t now_ms)
{
  static Air780_EchoResult result;
  static char candidate_line[AIR780_ECHO_LINE_SIZE], text[AIR780_ECHO_LINE_SIZE + 80U];
  HAL_StatusTypeDef status;
  if (g_chain_active && Elapsed(now_ms, active_since, RESULT_TIMEOUT_MS)) Failed("RESULT_TIMEOUT");
  if (Air780_AT_TakeEchoResult(&result)) HandleResult(&result);
  if (!g_air_test_pass || !g_air_radio_off ||
      (g_chain_valid && Elapsed(now_ms, g_rs485_sample_ms, SAMPLE_MAX_AGE_MS))) g_chain_valid = 0U;

  /* The RS485 module clears valid before every new request as well as on any
   * failure. Never initiate a new echo from an old value during that interval.
   * A previously accepted transaction retains its own immutable snapshot. */
  if (!g_rs485_valid) {
    g_chain_valid = 0U;
    if (pending_valid) { pending_valid = 0U; g_chain_skipped_count++; }
  }
  else if (!seen_sample || g_rs485_sample_count != last_seen_sample) {
    if (pending_valid) g_chain_skipped_count++;
    pending_sample.sample = g_rs485_sample_count;
    pending_sample.ms = g_rs485_sample_ms;
    pending_sample.temperature = g_rs485_temperature_x10;
    pending_sample.water = g_rs485_water_x10;
    pending_sample.ec = g_rs485_ec_uScm;
    pending_sample.ph = g_rs485_ph_x10;
    seen_sample = pending_valid = 1U;
    last_seen_sample = pending_sample.sample;
    g_chain_valid = 0U;
  }
  if (pending_valid && Elapsed(now_ms, pending_sample.ms, SAMPLE_MAX_AGE_MS)) {
    pending_valid = 0U;
    g_chain_expired_count++;
    Log("[CHAIN][DROP] unsent probe sample older than 5s\r\n");
  }
  if (!g_chain_active && pending_valid && g_air_test_pass && g_air_radio_off) {
    pending_sample.sequence = next_sequence + 1U;
    if (!BuildPacket(&pending_sample, candidate_line)) {
      active_sample = pending_sample;
      Failed("PACKET_SIZE");
      pending_valid = 0U;
    }
    else {
      status = Air780_AT_SubmitEcho(candidate_line, pending_sample.sequence);
      if (status == HAL_OK) {
        active_sample = pending_sample;
        memcpy(active_line, candidate_line, strlen(candidate_line) + 1U);
        next_sequence = active_sample.sequence;
        pending_valid = 0U;
        g_chain_active = 1U;
        g_chain_valid = 0U;
        active_since = now_ms;
        g_chain_submit_count++;
        snprintf(text, sizeof(text), "[CHAIN][TX] seq=%lu sample=%lu %s\r\n",
          (unsigned long)active_sample.sequence, (unsigned long)active_sample.sample, active_line);
        Log(text);
        last_wait_log = now_ms;
      }
      else if (status != HAL_BUSY) {
        active_sample = pending_sample;
        pending_valid = 0U;
        Failed("AIR_SUBMIT");
      }
    }
  }
  if (!g_chain_active && !g_chain_valid && Elapsed(now_ms, last_wait_log, WAIT_LOG_MS)) {
    snprintf(text, sizeof(text), "[CHAIN][WAIT] probe_valid=%lu pending=%lu air_pass=%lu rf_off=%lu; awaiting a fresh complete sample/link\r\n",
      (unsigned long)g_rs485_valid, (unsigned long)pending_valid,
      (unsigned long)g_air_test_pass, (unsigned long)g_air_radio_off);
    Log(text);
    last_wait_log = now_ms;
  }
}

uint32_t ProbeAir_Chain_CommandHandler(uint8_t byte)
{
  if (byte != 'l' && byte != 'L') return 0U;
  Status();
  return 1U;
}

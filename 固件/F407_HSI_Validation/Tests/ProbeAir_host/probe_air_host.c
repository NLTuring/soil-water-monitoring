#include "hal_host_stub.h"
#include "probe_air_chain.h"
#include "rs485_probe_test.h"
#include "air780_at_test.h"
#include "usart1_test.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

volatile uint32_t g_rs485_valid, g_rs485_sample_count, g_rs485_sample_ms;
volatile uint32_t g_rs485_water_x10, g_rs485_ec_uScm, g_rs485_ph_x10;
volatile int32_t g_rs485_temperature_x10;
volatile uint32_t g_air_test_pass, g_air_radio_off;
static uint32_t tick, submit_calls, accepted, last_token;
static HAL_StatusTypeDef submit_status = HAL_OK, log_status = HAL_OK;
static Air780_EchoResult ready_result;
static uint32_t result_ready;
static char last_tx[AIR780_ECHO_LINE_SIZE], logs[262144];
static size_t log_length;
static const char *case_name;

static void Check(int value, const char *expression, unsigned int line)
{
  if (!value) {
    fprintf(stderr, "FAIL %s:%u %s tick=%lu accepted=%lu pass=%lu fail=%lu\n%s\n",
      case_name, line, expression, (unsigned long)tick, (unsigned long)accepted,
      (unsigned long)g_chain_pass_count, (unsigned long)g_chain_fail_count, logs);
    exit(1);
  }
}
#define CHECK(x) Check((x)!=0, #x, __LINE__)
static void CopyText(char *destination, const char *source)
{
  size_t length = strlen(source);
  CHECK(length < AIR780_ECHO_LINE_SIZE);
  memcpy(destination, source, length + 1U);
}
uint32_t HAL_GetTick(void) { return tick; }
HAL_StatusTypeDef USART1_Log(const char *text)
{
  size_t size = strlen(text);
  if (log_status != HAL_OK) return log_status;
  CHECK(log_length + size + 1U < sizeof(logs));
  memcpy(logs + log_length, text, size + 1U);
  log_length += size;
  return HAL_OK;
}
HAL_StatusTypeDef Air780_AT_SubmitEcho(const char *line, uint32_t token)
{
  submit_calls++;
  CHECK(strlen(line) < AIR780_ECHO_LINE_SIZE);
  if (submit_status != HAL_OK) return submit_status;
  accepted++;
  last_token = token;
  CopyText(last_tx, line);
  return HAL_OK;
}
uint32_t Air780_AT_TakeEchoResult(Air780_EchoResult *result)
{
  if (!result_ready) return 0U;
  *result = ready_result;
  result_ready = 0U;
  return 1U;
}
static void Poll(void) { ProbeAir_Chain_Poll(tick); }
static void Advance(uint32_t delta) { tick += delta; Poll(); }
static void Boot(void)
{
  ProbeAir_Chain_Init();
  g_air_test_pass = g_air_radio_off = 1U;
}
static void Sample(uint32_t count)
{
  g_rs485_sample_count = count;
  g_rs485_valid = 1U;
  g_rs485_sample_ms = tick;
  g_rs485_temperature_x10 = 251;
  g_rs485_water_x10 = 345U;
  g_rs485_ec_uScm = 160U;
  g_rs485_ph_x10 = 68U;
}
static void ReadyResult(uint32_t success)
{
  ready_result.token = last_token;
  ready_result.success = success;
  CopyText(ready_result.received, last_tx);
  result_ready = 1U;
}
static void Finish(void) { ReadyResult(1U); Poll(); }
static void RefreshCRC(char *line)
{
  char *body = strstr(line, "S="), *end = strstr(line, ",C=");
  char *p;
  uint32_t crc = 65535U, bit;
  CHECK(body != NULL && end != NULL);
  for (p = body; p < end; p++) {
    crc ^= (uint8_t)*p;
    for (bit = 0U; bit < 8U; bit++) crc = (crc & 1U) ? ((crc >> 1U) ^ 40961U) : (crc >> 1U);
  }
  (void)snprintf(end, 9U, ",C=%04X\"", (unsigned int)crc);
}
static uint32_t CountText(const char *needle)
{
  uint32_t count = 0U;
  const char *p = logs;
  while ((p = strstr(p, needle)) != NULL) { count++; p += strlen(needle); }
  return count;
}

static void Scenario(void)
{
  uint32_t i, prior;
  char *p;
  if (strcmp(case_name, "probe_absent_no_send") == 0) {
    Boot(); Advance(30000U);
    CHECK(accepted == 0U && submit_calls == 0U && g_chain_pass_count == 0U);
    CHECK(strstr(logs, "[CHAIN][WAIT] probe_valid=0") != NULL);
  }
  else if (strcmp(case_name, "startup_waits_for_air") == 0) {
    Boot(); g_air_test_pass = 0U; Sample(1U); Poll();
    CHECK(accepted == 0U); Advance(1000U);
    g_air_test_pass = 1U; Poll(); CHECK(accepted == 1U);
    Finish(); CHECK(g_chain_pass_count == 1U);
  }
  else if (strcmp(case_name, "exact_return_success") == 0) {
    Boot(); Sample(1U); Poll();
    CHECK(accepted == 1U && g_chain_active == 1U && g_chain_valid == 0U);
    /* Fixed golden packet/CRC, independently calculated outside this source. */
    CHECK(strcmp(last_tx, "AT+R7ECHO=\"S=1,N=1,M=0,T=251,W=345,E=160,H=68,C=1E2C\"") == 0);
    Finish(); CHECK(g_chain_pass_count == 1U && g_chain_valid == 1U);
    CHECK(strstr(logs, "[CHAIN][RETURN] seq=1 sample=1 ms=0 T10=251 W10=345 EC=160 PH10=68") != NULL);
    CHECK(strstr(logs, "match=1 crc=OK") != NULL);
  }
  else if (strcmp(case_name, "sample_only_sent_once") == 0) {
    Boot(); Sample(1U); Poll(); Finish();
    for (i = 0U; i < 20U; i++) Advance(100U);
    g_rs485_valid = 0U; Poll(); g_rs485_valid = 1U; Poll();
    CHECK(accepted == 1U && g_chain_pass_count == 1U);
  }
  else if (strcmp(case_name, "busy_keeps_latest_sample") == 0) {
    Boot(); submit_status = HAL_BUSY;
    Sample(1U); Poll(); Advance(100U); Sample(2U); Poll();
    Advance(100U); Sample(3U); Poll();
    CHECK(accepted == 0U && g_chain_skipped_count == 2U);
    submit_status = HAL_OK; Poll(); CHECK(accepted == 1U);
    CHECK(strstr(last_tx, ",N=3,") != NULL); Finish();
    CHECK(g_chain_last_sample == 3U);
  }
  else if (strcmp(case_name, "inflight_snapshot_and_latest_queue") == 0) {
    Boot(); Sample(1U); Poll();
    Advance(100U); Sample(2U); Poll(); Advance(100U); Sample(3U); Poll();
    CHECK(accepted == 1U && g_chain_skipped_count == 1U);
    ReadyResult(1U); Poll();
    CHECK(g_chain_pass_count == 1U && accepted == 2U);
    CHECK(strstr(logs, "[CHAIN][RETURN] seq=1 sample=1") != NULL);
    CHECK(strstr(last_tx, "S=2,N=3,") != NULL);
    Finish(); CHECK(g_chain_pass_count == 2U && g_chain_last_sample == 3U);
  }
  else if (strcmp(case_name, "cached_sample_expires") == 0) {
    Boot(); g_air_test_pass = 0U; Sample(1U); Poll(); Advance(5000U);
    CHECK(g_chain_expired_count == 1U);
    g_air_test_pass = 1U; Poll(); CHECK(accepted == 0U);
    Sample(2U); Poll(); CHECK(accepted == 1U);
  }
  else if (strcmp(case_name, "probe_invalid_cancels_unsent") == 0) {
    Boot(); g_air_test_pass = 0U; Sample(1U); Poll();
    g_rs485_valid = 0U; Poll();
    g_air_test_pass = 1U; g_rs485_valid = 1U; Poll();
    CHECK(accepted == 0U && g_chain_skipped_count == 1U);
    Sample(2U); Poll(); CHECK(accepted == 1U);
  }
  else if (strcmp(case_name, "probe_invalid_during_inflight") == 0) {
    Boot(); Sample(1U); Poll(); g_rs485_valid = 0U; Finish();
    CHECK(g_chain_pass_count == 1U && g_chain_valid == 0U && accepted == 1U);
    Advance(1000U); CHECK(accepted == 1U);
  }
  else if (strcmp(case_name, "wrong_token") == 0) {
    Boot(); Sample(1U); Poll(); ReadyResult(1U); ready_result.token++; Poll();
    CHECK(g_chain_pass_count == 0U && g_chain_fail_count == 1U);
    CHECK(strstr(logs, "TOKEN_MISMATCH") != NULL);
  }
  else if (strcmp(case_name, "changed_data_with_valid_crc") == 0) {
    Boot(); Sample(1U); Poll(); ReadyResult(1U);
    p = strstr(ready_result.received, "T=251"); CHECK(p != NULL); p[4] = '2';
    RefreshCRC(ready_result.received); Poll();
    CHECK(g_chain_pass_count == 0U && g_chain_fail_count == 1U);
    CHECK(strstr(logs, "RETURN_BYTES_MISMATCH") != NULL);
  }
  else if (strcmp(case_name, "bad_crc") == 0) {
    Boot(); Sample(1U); Poll(); ReadyResult(1U);
    p = strstr(ready_result.received, ",C="); CHECK(p != NULL); p[3] = (p[3] == '0') ? '1' : '0'; Poll();
    CHECK(g_chain_pass_count == 0U && strstr(logs, "RETURN_FORMAT_OR_CRC") != NULL);
  }
  else if (strcmp(case_name, "bare_ok_is_not_data") == 0) {
    Boot(); Sample(1U); Poll(); ReadyResult(1U); CopyText(ready_result.received, "OK"); Poll();
    CHECK(g_chain_pass_count == 0U && g_chain_fail_count == 1U);
  }
  else if (strcmp(case_name, "unterminated_return") == 0) {
    Boot(); Sample(1U); Poll(); ReadyResult(1U);
    memset(ready_result.received, 'X', sizeof(ready_result.received)); Poll();
    CHECK(g_chain_pass_count == 0U && g_chain_fail_count == 1U);
  }
  else if (strcmp(case_name, "transport_error_no_resend") == 0) {
    Boot(); Sample(1U); Poll(); ReadyResult(0U); Poll(); Advance(100U);
    CHECK(g_chain_fail_count == 1U && accepted == 1U && g_chain_valid == 0U);
    Sample(2U); Poll(); Finish(); CHECK(g_chain_pass_count == 1U);
  }
  else if (strcmp(case_name, "late_result_rejected") == 0) {
    Boot(); Sample(1U); Poll(); ReadyResult(1U); Advance(10000U);
    CHECK(g_chain_pass_count == 0U && g_chain_fail_count == 1U && g_chain_unowned_count == 1U);
  }
  else if (strcmp(case_name, "watchdog_then_orphan") == 0) {
    Boot(); Sample(1U); Poll(); Advance(10000U);
    CHECK(g_chain_active == 0U && g_chain_fail_count == 1U);
    Finish(); CHECK(g_chain_pass_count == 0U && g_chain_unowned_count == 1U);
  }
  else if (strcmp(case_name, "submit_error_no_retry_old_sample") == 0) {
    Boot(); submit_status = HAL_ERROR; Sample(1U); Poll();
    CHECK(g_chain_fail_count == 1U && accepted == 0U);
    submit_status = HAL_OK; Advance(100U); CHECK(accepted == 0U);
    Sample(2U); Poll(); Finish(); CHECK(g_chain_pass_count == 1U);
  }
  else if (strcmp(case_name, "negative_temperature") == 0) {
    Boot(); Sample(1U); g_rs485_temperature_x10 = -32768; Poll(); Finish();
    CHECK(g_chain_pass_count == 1U && strstr(logs, "T10=-32768") != NULL);
  }
  else if (strcmp(case_name, "numeric_boundaries_and_sample_wrap") == 0) {
    tick = 0xFFFFFFFFUL; Boot(); Sample(0xFFFFFFFFUL);
    g_rs485_temperature_x10 = (-2147483647L - 1L);
    g_rs485_water_x10 = g_rs485_ec_uScm = g_rs485_ph_x10 = 0xFFFFFFFFUL;
    Poll(); CHECK(strlen(last_tx) < AIR780_ECHO_LINE_SIZE); Finish();
    CHECK(g_chain_pass_count == 1U && strstr(logs, "T10=-2147483648") != NULL);
    tick = 0U; Sample(0U); Poll(); Finish();
    CHECK(g_chain_pass_count == 2U && g_chain_last_sample == 0U && g_chain_last_sequence == 2U);
  }
  else if (strcmp(case_name, "tick_wrap_cached_expiry") == 0) {
    tick = 0xFFFFFFFFUL - 1000U; Boot(); g_air_test_pass = 0U; Sample(1U); Poll();
    Advance(4999U); CHECK(g_chain_expired_count == 0U);
    Advance(1U); CHECK(g_chain_expired_count == 1U && accepted == 0U);
  }
  else if (strcmp(case_name, "ten_real_sample_roundtrips") == 0) {
    Boot();
    for (i = 1U; i <= 10U; i++) {
      tick = i * 2000U; Sample(i); g_rs485_temperature_x10 = (int32_t)i - 5; Poll(); Finish();
    }
    CHECK(accepted == 10U && g_chain_pass_count == 10U && g_chain_fail_count == 0U);
    CHECK(CountText("[CHAIN][RETURN]") == 10U && CountText("[CHAIN][PASS]") == 10U);
  }
  else if (strcmp(case_name, "status_and_other_commands") == 0) {
    Boot(); prior = submit_calls;
    CHECK(ProbeAir_Chain_CommandHandler('l') == 1U);
    CHECK(ProbeAir_Chain_CommandHandler('L') == 1U);
    CHECK(ProbeAir_Chain_CommandHandler('a') == 0U);
    CHECK(ProbeAir_Chain_CommandHandler('\r') == 0U);
    CHECK(submit_calls == prior && CountText("[CHAIN][STATUS]") == 2U);
  }
  else if (strcmp(case_name, "air_failure_clears_current_valid") == 0) {
    Boot(); Sample(1U); Poll(); Finish(); CHECK(g_chain_valid == 1U);
    g_air_test_pass = 0U; Poll(); CHECK(g_chain_valid == 0U && accepted == 1U);
  }
  else if (strcmp(case_name, "log_backpressure_counted") == 0) {
    Boot(); log_status = HAL_BUSY; Sample(1U); Poll(); Finish();
    CHECK(g_chain_log_drop_count >= 3U && g_chain_pass_count == 1U);
    log_status = HAL_OK; CHECK(ProbeAir_Chain_CommandHandler('l') == 1U);
    CHECK(strstr(logs, "log_drop=") != NULL);
  }
  else if (strcmp(case_name, "overflowing_return_number") == 0) {
    Boot(); Sample(1U); Poll(); ReadyResult(1U);
    CopyText(ready_result.received, "AT+R7ECHO=\"S=1,N=1,M=0,T=2147483648,W=345,E=160,H=68,C=0000\"");
    RefreshCRC(ready_result.received); Poll(); CHECK(g_chain_fail_count == 1U && g_chain_pass_count == 0U);
  }
  else if (strcmp(case_name, "future_irq_tick_is_not_expired") == 0) {
    tick = 100U; Boot(); Sample(1U); g_rs485_sample_ms = 101U; Poll();
    CHECK(accepted == 1U && g_chain_expired_count == 0U); Finish(); CHECK(g_chain_pass_count == 1U);
  }
  else CHECK(0);
}
int main(int argc, char **argv)
{
  if (argc != 2) return 2;
  case_name = argv[1]; Scenario();
  printf("PASS %s\n", case_name);
  return 0;
}

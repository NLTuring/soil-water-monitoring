/* Only this module creates test files. Never format, truncate, overwrite or delete. */
#include "tf_test.h"
#include "tf_logic.h"
#include <stdio.h>
#include <string.h>
static TF_TestState state;
static TF_LogFn logger;
static uint8_t buffer[512];
static char message[192];
static void LogResult(const char *stage)
{
  if (logger) {
    snprintf(message, sizeof(message), "[TF] %s file=%s FR=%u bytes=%lu crc=%08lX expected=%08lX\r\n",
      stage, state.owned ? state.name : "NONE", (unsigned)state.result,
      (unsigned long)state.bytes, (unsigned long)state.actual_crc,
      (unsigned long)state.expected_crc);
    logger(message);
  }
}
void TF_TestReset(TF_LogFn log)
{
  memset(&state, 0, sizeof(state));
  logger = log;
}
const TF_TestState *TF_TestStatus(void) { return &state; }
uint8_t TF_TestVerify(void)
{
  FIL file;
  FRESULT close_result;
  UINT read_count;
  uint32_t offset = 0U, crc = 0xFFFFFFFFUL, i;
  uint8_t mismatch = 0U;
  state.passed = 0U; state.bytes = 0U; state.actual_crc = 0U;
  if (!state.owned) {
    state.result = FR_INVALID_OBJECT; LogResult("READ REFUSED: no session file"); return 0U;
  }
  state.result = f_open(&file, state.name, FA_READ);
  if (state.result != FR_OK) { LogResult("READ OPEN FAIL"); return 0U; }
  if (f_size(&file) != TF_TEST_BYTES) {
    state.result = FR_INT_ERR; (void)f_close(&file); LogResult("SIZE FAIL"); return 0U;
  }
  while (offset < TF_TEST_BYTES) {
    UINT wanted = (UINT)((TF_TEST_BYTES - offset > sizeof(buffer)) ? sizeof(buffer) : TF_TEST_BYTES - offset);
    read_count = 0U;
    state.result = f_read(&file, buffer, wanted, &read_count);
    if (state.result != FR_OK || read_count != wanted) {
      if (state.result == FR_OK) state.result = FR_INT_ERR;
      (void)f_close(&file); state.bytes = offset + read_count; LogResult("READ FAIL/SHORT"); return 0U;
    }
    for (i = 0U; i < read_count; ++i)
      if (buffer[i] != TF_Pattern(state.seed, offset + i)) mismatch = 1U;
    crc = TF_Crc32Update(crc, buffer, read_count);
    offset += read_count;
  }
  close_result = f_close(&file);
  state.bytes = offset; state.actual_crc = crc ^ 0xFFFFFFFFUL;
  if (close_result != FR_OK) { state.result = close_result; LogResult("READ CLOSE FAIL"); return 0U; }
  if (mismatch || state.actual_crc != state.expected_crc) {
    state.result = FR_INT_ERR; LogResult("DATA/CRC FAIL"); return 0U;
  }
  state.passed = 1U; state.result = FR_OK; LogResult("PASS"); return 1U;
}
uint8_t TF_TestCreate(uint32_t seed)
{
  FIL file;
  char candidate[13];
  FRESULT close_result;
  UINT written;
  uint32_t offset = 0U, crc = 0xFFFFFFFFUL, i, attempts;
  state.passed = 0U;
  for (attempts = 0U; attempts < 128U && state.next_name < 100000UL; ++attempts) {
    snprintf(candidate, sizeof(candidate), "TFV%05lu.BIN", (unsigned long)state.next_name++);
    state.result = f_open(&file, candidate, FA_CREATE_NEW | FA_WRITE);
    if (state.result == FR_EXIST) continue;
    if (state.result != FR_OK) { LogResult("CREATE FAIL"); return 0U; }
    /* Ownership is acquired only after CREATE_NEW succeeds. */
    memcpy(state.name, candidate, sizeof(state.name));
    state.owned = 1U; state.passed = 0U; state.seed = seed; state.created++;
    state.expected_crc = 0U; state.actual_crc = 0U; state.bytes = 0U;
    while (offset < TF_TEST_BYTES) {
      UINT wanted = (UINT)((TF_TEST_BYTES - offset > sizeof(buffer)) ? sizeof(buffer) : TF_TEST_BYTES - offset);
      for (i = 0U; i < wanted; ++i) buffer[i] = TF_Pattern(seed, offset + i);
      crc = TF_Crc32Update(crc, buffer, wanted);
      written = 0U;
      state.result = f_write(&file, buffer, wanted, &written);
      state.bytes = offset + written;
      if (state.result != FR_OK || written != wanted) {
        if (state.result == FR_OK) state.result = FR_DENIED;
        (void)f_close(&file); LogResult("WRITE FAIL/SHORT"); return 0U;
      }
      offset += written;
    }
    state.expected_crc = crc ^ 0xFFFFFFFFUL;
    state.result = f_sync(&file);
    if (state.result != FR_OK) { (void)f_close(&file); LogResult("SYNC FAIL"); return 0U; }
    close_result = f_close(&file);
    if (close_result != FR_OK) { state.result = close_result; LogResult("WRITE CLOSE FAIL"); return 0U; }
    LogResult("WRITE SYNC/CLOSE OK; reopening");
    return TF_TestVerify();
  }
  state.result = FR_EXIST; LogResult("CREATE REFUSED: name search limit"); return 0U;
}

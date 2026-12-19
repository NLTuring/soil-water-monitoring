/* T2 stress tests. Only this module and tf_test.c create files; never format, truncate,
 * overwrite or delete. Data layout: 32-byte header, then little-endian TF_PatternWord words
 * indexed by absolute byte offset / 4. */
#include "tf_t2.h"
#include "tf_logic.h"
#include <stdio.h>
#include <string.h>
#define CHUNK 4096U
static TF_T2Stats stats;
static TF_T2LogFn logger;
static TF_T2StopFn stopper;
static TF_T2ClockFn clock_us;
static uint32_t next_index;
static uint32_t chunk[CHUNK / 4U];
static char line[200];
static void Log(const char *text) { if (logger) logger(text); }
static uint8_t Stop(void) { return stopper ? stopper() : 0U; }
static uint32_t Now(void) { return clock_us ? clock_us() : 0U; }
static void Fill(uint32_t seed, uint32_t offset, uint32_t bytes)
{
  uint32_t i, first = offset / 4U;
  for (i = 0U; i < bytes / 4U; ++i) chunk[i] = TF_PatternWord(seed, first + i);
}
/* Returns the first mismatching byte offset within this chunk, or bytes if all match. */
static uint32_t Check(uint32_t seed, uint32_t offset, uint32_t bytes)
{
  uint32_t i, first = offset / 4U;
  for (i = 0U; i < bytes / 4U; ++i)
    if (chunk[i] != TF_PatternWord(seed, first + i)) return i * 4U;
  return bytes;
}
void TF_T2Reset(TF_T2LogFn log, TF_T2StopFn stop, TF_T2ClockFn micros)
{
  memset(&stats, 0, sizeof(stats));
  logger = log; stopper = stop; clock_us = micros; next_index = 0U;
}
const TF_T2Stats *TF_T2Status(void) { return &stats; }
void TF_T2Mounted(void)
{
  DIR dir; FILINFO info; int32_t index;
  next_index = 0U;
  if (f_opendir(&dir, "") != FR_OK) return;
  while (f_readdir(&dir, &info) == FR_OK && info.fname[0] != '\0') {
    index = TF_NameIndex(info.fname, "T2");
    if (index < 0) index = TF_NameIndex(info.fname, "TK");
    if (index >= 0 && (uint32_t)index >= next_index) next_index = (uint32_t)index + 1U;
  }
  (void)f_closedir(&dir);
}
/* Creates a brand-new file; FR_EXIST moves on to the next number, never reusing a name. */
static FRESULT CreateNew(FIL *file, const char *prefix, char *name)
{
  FRESULT fr = FR_EXIST;
  memcpy(name, "NONE", 5U);
  while (fr == FR_EXIST && next_index <= TF_NAME_MAX_INDEX) {
    TF_NameMake(name, prefix, next_index++);
    fr = f_open(file, name, FA_CREATE_NEW | FA_WRITE | FA_READ);
  }
  return fr;
}
static void LogFail(const char *stage, const char *name, FRESULT fr, uint32_t offset)
{
  stats.last_fr = fr;
  snprintf(line, sizeof(line), "[T2] FAIL %s file=%s FR=%u offset=%lu\r\n", stage, name, (unsigned)fr, (unsigned long)offset);
  Log(line);
}
/* Writes data bytes [from, to) at the current file position. */
static FRESULT WriteRange(FIL *file, uint32_t seed, uint32_t from, uint32_t to, uint32_t *worst_us, uint32_t *failed_at)
{
  UINT done; uint32_t start, us, n;
  FRESULT fr;
  while (from < to) {
    n = (to - from > CHUNK) ? CHUNK : to - from;
    Fill(seed, from, n);
    start = Now(); done = 0U;
    fr = f_write(file, chunk, (UINT)n, &done);
    us = Now() - start;
    if (us > *worst_us) *worst_us = us;
    if (fr == FR_OK && done != n) fr = FR_DENIED; /* Volume full. */
    if (fr != FR_OK) { *failed_at = from + done; return fr; }
    from += n;
  }
  return FR_OK;
}
/* Verifies data bytes [from, to) of a file positioned at from. */
static FRESULT VerifyRange(FIL *file, uint32_t seed, uint32_t from, uint32_t to, uint32_t *failed_at)
{
  UINT got; uint32_t n, bad;
  FRESULT fr;
  while (from < to) {
    n = (to - from > CHUNK) ? CHUNK : to - from;
    got = 0U;
    fr = f_read(file, chunk, (UINT)n, &got);
    (void)Now();   /* Keeps the cycle-counter based clock exact across long reads. */
    if (fr == FR_OK && got != n) fr = FR_INT_ERR;
    if (fr != FR_OK) { *failed_at = from + got; return fr; }
    bad = Check(seed, from, n);
    if (bad != n) { *failed_at = from + bad; return FR_INT_ERR; }
    from += n;
  }
  return FR_OK;
}
static FRESULT WriteHeader(FIL *file, uint32_t seed, uint32_t length)
{
  UINT done = 0U;
  FRESULT fr;
  TF_HeaderBuild((uint8_t *)chunk, seed, length);
  fr = f_write(file, chunk, TF_HDR_BYTES, &done);
  if (fr == FR_OK && done != TF_HDR_BYTES) fr = FR_DENIED;
  return fr;
}
/* Re-opens name read-only and verifies header plus every data word. */
static uint8_t VerifyFile(const char *name, uint32_t *bytes, uint32_t *us)
{
  FIL file; UINT got = 0U; uint32_t seed = 0U, length = 0U, failed_at = 0U, start;
  FRESULT fr, fc;
  *bytes = 0U; *us = 0U;
  fr = f_open(&file, name, FA_READ);
  if (fr != FR_OK) { LogFail("OPEN", name, fr, 0U); return 0U; }
  fr = f_read(&file, chunk, TF_HDR_BYTES, &got);
  if (fr == FR_OK && (got != TF_HDR_BYTES || !TF_HeaderParse((const uint8_t *)chunk, &seed, &length))) fr = FR_INT_ERR;
  if (fr != FR_OK) { (void)f_close(&file); LogFail("HEADER", name, fr, 0U); return 0U; }
  if (length == 0U) length = (uint32_t)f_size(&file);   /* Endurance file: size defines length. */
  if ((uint32_t)f_size(&file) != length || length < TF_HDR_BYTES || (length - TF_HDR_BYTES) % 4U != 0U) {
    (void)f_close(&file); LogFail("SIZE", name, FR_INT_ERR, (uint32_t)f_size(&file)); return 0U;
  }
  start = Now();
  fr = VerifyRange(&file, seed, TF_HDR_BYTES, length, &failed_at);
  *us = Now() - start;
  fc = f_close(&file);
  if (fr != FR_OK) { LogFail("DATA", name, fr, failed_at); return 0U; }
  if (fc != FR_OK) { LogFail("CLOSE", name, fc, length); return 0U; }
  *bytes = length;
  return 1U;
}
uint8_t TF_T2WriteVerify(const char *prefix, uint32_t length, uint32_t seed, uint8_t verify)
{
  FIL file; char name[13]; uint32_t write_us, read_us = 0U, worst = 0U, failed_at = 0U, start, bytes = 0U;
  FRESULT fr;
  if (length < TF_HDR_BYTES || (length - TF_HDR_BYTES) % 4U != 0U || length > TF_HDR_MAX_LENGTH) return 0U;
  fr = CreateNew(&file, prefix, name);
  if (fr != FR_OK) { stats.files_bad++; LogFail("CREATE", name, fr, 0U); return 0U; }
  start = Now();
  fr = WriteHeader(&file, seed, length);
  if (fr == FR_OK) fr = WriteRange(&file, seed, TF_HDR_BYTES, length, &worst, &failed_at);
  if (fr == FR_OK) fr = f_sync(&file);
  write_us = Now() - start;
  if (fr != FR_OK) { (void)f_close(&file); stats.files_bad++; LogFail("WRITE", name, fr, failed_at); return 0U; }
  fr = f_close(&file);
  if (fr != FR_OK) { stats.files_bad++; LogFail("CLOSE", name, fr, length); return 0U; }
  if (worst > stats.worst_write_us) stats.worst_write_us = worst;
  if (verify && !VerifyFile(name, &bytes, &read_us)) { stats.files_bad++; return 0U; }
  stats.files_ok++; stats.last_fr = FR_OK;
  stats.last_write_kibps = TF_KiBps(length, write_us);
  stats.last_read_kibps = verify ? TF_KiBps(length, read_us) : 0U;
  snprintf(line, sizeof(line), "[T2] %s file=%s bytes=%lu write=%luKiB/s read=%luKiB/s worst_chunk=%lums\r\n",
    verify ? "PASS" : "WROTE", name, (unsigned long)length, (unsigned long)stats.last_write_kibps,
    (unsigned long)stats.last_read_kibps, (unsigned long)(worst / 1000U));
  Log(line);
  return 1U;
}
/* Verifies every file in the root whose name matches prefix_a or prefix_b (NULL to skip). */
static FRESULT VerifyAll(const char *prefix_a, const char *prefix_b, uint8_t stoppable,
                         uint32_t *ok, uint32_t *bad, uint64_t *total, uint8_t *stopped)
{
  DIR dir; FILINFO info; uint32_t bytes, us;
  FRESULT fr;
  *ok = *bad = 0U; *total = 0U; *stopped = 0U;
  fr = f_opendir(&dir, "");
  if (fr != FR_OK) { LogFail("OPENDIR", "/", fr, 0U); return fr; }
  while (1) {
    if (stoppable && Stop()) { *stopped = 1U; break; }
    fr = f_readdir(&dir, &info);
    if (fr != FR_OK || info.fname[0] == '\0') break;
    if (TF_NameIndex(info.fname, prefix_a) < 0 && (prefix_b == NULL || TF_NameIndex(info.fname, prefix_b) < 0)) continue;
    if (VerifyFile(info.fname, &bytes, &us)) {
      (*ok)++; *total += bytes;
      snprintf(line, sizeof(line), "[SCAN] OK file=%s bytes=%lu read=%luKiB/s\r\n", info.fname,
        (unsigned long)bytes, (unsigned long)TF_KiBps(bytes, us));
      Log(line);
    } else (*bad)++;
  }
  (void)f_closedir(&dir);
  return fr;
}
uint8_t TF_T2Scan(void)
{
  uint32_t ok, bad; uint64_t total; uint8_t stopped;
  FRESULT fr = VerifyAll("T2", "TK", 1U, &ok, &bad, &total, &stopped);
  uint8_t pass = (uint8_t)(fr == FR_OK && bad == 0U && !stopped);
  stats.scan_ok = ok; stats.scan_bad = bad;
  snprintf(line, sizeof(line), "[SCAN] %s files_ok=%lu files_bad=%lu verified_MiB=%lu FR=%u\r\n",
    pass ? "PASS" : (stopped && bad == 0U && fr == FR_OK ? "STOPPED" : "FAIL"),
    (unsigned long)ok, (unsigned long)bad, (unsigned long)(total >> 20), (unsigned)fr);
  Log(line);
  return pass;
}
static uint32_t FreeKiB(void)
{
  FATFS *fs; DWORD clusters = 0U;
  if (f_getfree("", &clusters, &fs) != FR_OK) return 0U;
  return (uint32_t)(((uint64_t)clusters * fs->csize) / 2U);
}
uint8_t TF_T2Endure(uint32_t seed)
{
  FIL file; char name[13]; uint32_t at = TF_HDR_BYTES, worst = 0U, failed_at = 0U, start, round_worst, fails = 0U;
  uint64_t written = 0U, write_us = 0U;
  FRESULT fr;
  stats.endure_rounds = 0U;
  fr = CreateNew(&file, "T2", name);
  if (fr != FR_OK) { stats.endure_fail++; LogFail("ENDURE CREATE", name, fr, 0U); return 0U; }
  fr = WriteHeader(&file, seed, 0U);
  if (fr == FR_OK) fr = f_sync(&file);
  if (fr != FR_OK) { (void)f_close(&file); stats.endure_fail++; LogFail("ENDURE HEADER", name, fr, 0U); return 0U; }
  snprintf(line, sizeof(line), "[ENDURE] start file=%s round=%luKiB; send any key to stop after the current round\r\n",
    name, (unsigned long)(TF_T2_ENDURE_BYTES / 1024U));
  Log(line);
  while (!Stop()) {
    if (at > TF_T2_ENDURE_FILE_MAX - TF_T2_ENDURE_BYTES || FreeKiB() < TF_T2_RESERVE_KIB + TF_T2_ENDURE_BYTES / 1024U) {
      Log("[ENDURE] file size limit or free-space reserve reached\r\n"); break;
    }
    round_worst = 0U; start = Now();
    fr = f_lseek(&file, at);
    if (fr == FR_OK) fr = WriteRange(&file, seed, at, at + TF_T2_ENDURE_BYTES, &round_worst, &failed_at);
    if (fr == FR_OK) fr = f_sync(&file);
    write_us += Now() - start;
    if (fr == FR_OK) fr = f_lseek(&file, at);
    if (fr == FR_OK) fr = VerifyRange(&file, seed, at, at + TF_T2_ENDURE_BYTES, &failed_at);
    if (fr != FR_OK) { fails++; LogFail("ENDURE", name, fr, failed_at); break; }
    at += TF_T2_ENDURE_BYTES; written += TF_T2_ENDURE_BYTES;
    if (round_worst > worst) worst = round_worst;
    stats.endure_rounds++;
    if (stats.endure_rounds % 16U == 0U) {
      snprintf(line, sizeof(line), "[ENDURE] rounds=%lu written_MiB=%lu avg_write=%luKiB/s worst_chunk=%lums\r\n",
        (unsigned long)stats.endure_rounds, (unsigned long)(written >> 20),
        (unsigned long)TF_KiBps(written, write_us), (unsigned long)(worst / 1000U));
      Log(line);
    }
  }
  fr = f_close(&file);
  if (fr != FR_OK && fails == 0U) { fails++; LogFail("ENDURE CLOSE", name, fr, at); }
  stats.endure_fail += fails;
  if (worst > stats.worst_write_us) stats.worst_write_us = worst;
  snprintf(line, sizeof(line), "[ENDURE] %s file=%s rounds=%lu written_MiB=%lu avg_write=%luKiB/s worst_chunk=%lums\r\n",
    fails ? "FAIL" : "DONE", name, (unsigned long)stats.endure_rounds, (unsigned long)(written >> 20),
    (unsigned long)TF_KiBps(written, write_us), (unsigned long)(worst / 1000U));
  Log(line);
  return (uint8_t)(fails == 0U);
}
uint8_t TF_T2Capacity(uint32_t seed)
{
  uint32_t free_kib, file_bytes, ok, bad, n = 0U, write_bad = 0U;
  uint64_t written = 0U, total;
  uint8_t stopped = 0U, reread_stopped = 0U;
  FRESULT fr;
  free_kib = FreeKiB();
  snprintf(line, sizeof(line), "[CAP] free_MiB=%lu reserve_MiB=%lu file_MiB=%lu; send any key to stop writing\r\n",
    (unsigned long)(free_kib / 1024U), (unsigned long)(TF_T2_RESERVE_KIB / 1024U),
    (unsigned long)(TF_T2_CAP_FILE_BYTES >> 20));
  Log(line);
  while (1) {
    if (Stop()) { stopped = 1U; break; }
    free_kib = FreeKiB();
    if (free_kib < TF_T2_RESERVE_KIB + TF_T2_CAP_MIN_KIB) break;
    file_bytes = (free_kib - TF_T2_RESERVE_KIB > TF_T2_CAP_FILE_BYTES / 1024U)
      ? TF_T2_CAP_FILE_BYTES : (free_kib - TF_T2_RESERVE_KIB) * 1024U;
    file_bytes -= (file_bytes - TF_HDR_BYTES) % 4U;
    /* Written without immediate read-back: all TK data must exist before any is checked,
     * so a fake card that wraps addresses has already overwritten earlier files. */
    if (!TF_T2WriteVerify("TK", file_bytes, seed + n, 0U)) { write_bad++; break; }
    n++; written += file_bytes;
    stats.cap_files = n;
  }
  snprintf(line, sizeof(line), "[CAP] write phase %s files=%lu written_MiB=%lu; re-reading every TK file (a key stops)\r\n",
    stopped ? "stopped by key" : "complete", (unsigned long)n, (unsigned long)(written >> 20));
  Log(line);
  fr = VerifyAll("TK", NULL, 1U, &ok, &bad, &total, &reread_stopped);
  /* PASS needs every TK file re-read cleanly; a stopped re-read is incomplete, never PASS. */
  snprintf(line, sizeof(line), "[CAP] %s tk_files_ok=%lu tk_files_bad=%lu verified_MiB=%lu written_now_MiB=%lu FR=%u\r\n",
    (fr != FR_OK || bad || write_bad) ? "FAIL" : (reread_stopped ? "STOPPED (re-read incomplete)" : "PASS"),
    (unsigned long)ok, (unsigned long)(bad + write_bad), (unsigned long)(total >> 20), (unsigned long)(written >> 20), (unsigned)fr);
  Log(line);
  return (uint8_t)(fr == FR_OK && bad == 0U && write_bad == 0U && !reread_stopped);
}

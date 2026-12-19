/* Tests the actual tf_t2.c / tf_logic.c against an in-memory FatFs with fault injection,
 * including a fake-capacity card whose storage silently wraps. Small sizes via -D. */
#include "tf_t2.h"
#include "tf_logic.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#define MAXF 64U
#define POOL (2U * 1024U * 1024U)
typedef struct { char name[13]; uint32_t start, length; uint8_t used, readonly_mark; } MockFile;
static MockFile files[MAXF];
static uint8_t *pool;
static uint32_t pool_used, pool_limit, wrap_bytes;    /* wrap_bytes != 0: storage aliases modulo this */
static uint32_t free_kib_reported, cluster_sectors = 8U;
static unsigned checks, failures, stop_after, stop_calls, created, open_existing_writes, dir_open;
static uint8_t corrupt_next_file, fail_write_at_call, fail_sync, fail_close;
static unsigned write_calls;
static char logbuf[16384]; static size_t loglen;
#define CHECK(e) do { checks++; if (!(e)) { failures++; printf("FAIL line %u: %s\n", (unsigned)__LINE__, #e); } } while (0)
static void Log(const char *s) { size_t n = strlen(s); if (loglen + n < sizeof(logbuf)) { memcpy(logbuf + loglen, s, n); loglen += n; logbuf[loglen] = 0; } }
/* One-shot like the firmware: a key is consumed by the Stop() call that reports it. */
static uint8_t StopFn(void) { stop_calls++; return (uint8_t)(stop_after && stop_calls == stop_after); }
static uint32_t fake_us;
static uint32_t Clock(void) { return fake_us += 37U; }
static uint8_t *Byte(uint32_t addr) { return &pool[wrap_bytes ? addr % wrap_bytes : addr]; }
static MockFile *Of(FIL *f) { return &files[f->obj.id - 1U]; }
FRESULT f_open(FIL *file, const TCHAR *name, BYTE mode)
{
  unsigned i;
  CHECK((mode & (FA_CREATE_ALWAYS | FA_OPEN_ALWAYS | FA_OPEN_APPEND)) == 0U);
  for (i = 0U; i < MAXF; ++i) if (files[i].used && strcmp(files[i].name, name) == 0) {
    if (mode & FA_CREATE_NEW) return FR_EXIST;
    if (mode & FA_WRITE) open_existing_writes++;   /* T2 must never reopen an existing file for write. */
    memset(file, 0, sizeof(*file)); file->obj.id = (WORD)(i + 1U); file->obj.objsize = files[i].length; file->flag = mode; return FR_OK;
  }
  if (!(mode & FA_CREATE_NEW)) return FR_NO_FILE;
  for (i = 0U; i < MAXF; ++i) if (!files[i].used) {
    files[i].used = 1U; memcpy(files[i].name, name, 13U); files[i].start = pool_used; files[i].length = 0U; created++;
    memset(file, 0, sizeof(*file)); file->obj.id = (WORD)(i + 1U); file->flag = mode; return FR_OK;
  }
  return FR_DENIED;
}
FRESULT f_write(FIL *file, const void *data, UINT size, UINT *written)
{
  MockFile *f = Of(file); uint32_t i, room, n = size;
  write_calls++;
  CHECK(file->flag & FA_WRITE);
  if (fail_write_at_call && write_calls == fail_write_at_call) { *written = 0U; return FR_DISK_ERR; }
  /* Files are appended contiguously in creation order (only the newest file grows). */
  CHECK(f->start + (uint32_t)file->fptr <= pool_used);
  room = pool_limit - (f->start + (uint32_t)file->fptr);
  if (n > room) n = room;
  for (i = 0U; i < n; ++i) *Byte(f->start + (uint32_t)file->fptr + i) = ((const uint8_t *)data)[i];
  file->fptr += n;
  if ((uint32_t)file->fptr > f->length) f->length = (uint32_t)file->fptr;
  if (f->start + f->length > pool_used) pool_used = f->start + f->length;
  file->obj.objsize = f->length; *written = n; return FR_OK;
}
FRESULT f_read(FIL *file, void *data, UINT size, UINT *got)
{
  MockFile *f = Of(file); uint32_t i, n = size;
  if (n > f->length - (uint32_t)file->fptr) n = f->length - (uint32_t)file->fptr;
  for (i = 0U; i < n; ++i) ((uint8_t *)data)[i] = *Byte(f->start + (uint32_t)file->fptr + i);
  file->fptr += n; *got = n; return FR_OK;
}
FRESULT f_lseek(FIL *file, FSIZE_t ofs) { CHECK(ofs <= Of(file)->length); file->fptr = ofs; return FR_OK; }
FRESULT f_sync(FIL *file) { (void)file; return fail_sync ? FR_DISK_ERR : FR_OK; }
FRESULT f_close(FIL *file)
{
  MockFile *f = Of(file);
  if (corrupt_next_file && f->length > 100U) { *Byte(f->start + f->length - 5U) ^= 0x40U; corrupt_next_file = 0U; }
  return fail_close ? FR_DISK_ERR : FR_OK;
}
FRESULT f_opendir(DIR *dir, const TCHAR *path) { (void)path; memset(dir, 0, sizeof(*dir)); dir_open++; return FR_OK; }
FRESULT f_closedir(DIR *dir) { (void)dir; CHECK(dir_open > 0U); dir_open--; return FR_OK; }
FRESULT f_readdir(DIR *dir, FILINFO *info)
{
  memset(info, 0, sizeof(*info));
  while (dir->dptr < MAXF && !files[dir->dptr].used) dir->dptr++;
  if (dir->dptr >= MAXF) return FR_OK;
  memcpy(info->fname, files[dir->dptr].name, 13U); info->fsize = files[dir->dptr].length; dir->dptr++;
  return FR_OK;
}
static FATFS fake_fs;
FRESULT f_getfree(const TCHAR *path, DWORD *clusters, FATFS **fs)
{
  uint32_t free_kib = free_kib_reported ? free_kib_reported : (pool_limit - pool_used) / 1024U;
  (void)path; fake_fs.csize = (WORD)cluster_sectors; *fs = &fake_fs;
  *clusters = (DWORD)(free_kib * 2U / cluster_sectors); return FR_OK;
}
static void Reset(uint32_t limit, uint32_t wrap)
{
  memset(files, 0, sizeof(files)); memset(pool, 0, POOL); pool_used = 0U; pool_limit = limit; wrap_bytes = wrap;
  free_kib_reported = 0U; stop_after = stop_calls = created = open_existing_writes = write_calls = 0U;
  corrupt_next_file = fail_write_at_call = fail_sync = fail_close = 0U; loglen = 0U; logbuf[0] = 0; fake_us = 0U;
  TF_T2Reset(Log, StopFn, Clock);
}
static void LogicTests(void)
{
  uint8_t h[TF_HDR_BYTES]; uint32_t seed = 0U, length = 0U; char n[13];
  TF_HeaderBuild(h, 0x12345678UL, 1000U);
  CHECK(TF_HeaderParse(h, &seed, &length) && seed == 0x12345678UL && length == 1000U);
  h[9] ^= 1U; CHECK(!TF_HeaderParse(h, &seed, &length));
  TF_HeaderBuild(h, 7U, 0U); CHECK(TF_HeaderParse(h, &seed, &length) && length == 0U);
  TF_HeaderBuild(h, 7U, 16U); CHECK(!TF_HeaderParse(h, &seed, &length));                 /* < header */
  TF_HeaderBuild(h, 7U, TF_HDR_MAX_LENGTH + 1U); CHECK(!TF_HeaderParse(h, &seed, &length));
  TF_HeaderBuild(h, 7U, 64U); h[25] = 1U; CHECK(!TF_HeaderParse(h, &seed, &length));    /* reserved */
  TF_NameMake(n, "T2", 42U); CHECK(strcmp(n, "T2000042.BIN") == 0);
  CHECK(TF_NameIndex(n, "T2") == 42); CHECK(TF_NameIndex(n, "TK") == -1);
  CHECK(TF_NameIndex("TFV00000.BIN", "T2") == -1); CHECK(TF_NameIndex("T200004.BIN", "T2") == -1);
  CHECK(TF_NameIndex("T2000042.TXT", "T2") == -1); CHECK(TF_NameIndex("T2999999.BIN", "T2") == 999999);
  CHECK(TF_PatternWord(1U, 0U) != TF_PatternWord(2U, 0U)); CHECK(TF_PatternWord(1U, 0U) != TF_PatternWord(1U, 1U));
  CHECK(TF_KiBps(1024U * 1024U, 1000000U) == 1024U); CHECK(TF_KiBps(5U, 0U) == 0U);
}
static void WriteVerifyTests(void)
{
  Reset(POOL, 0U);
  files[0].used = 1U; memcpy(files[0].name, "T2000005.BIN", 13U);  /* existing file from an earlier boot */
  files[1].used = 1U; memcpy(files[1].name, "TFV00000.BIN", 13U);
  TF_T2Mounted();
  CHECK(TF_T2WriteVerify("T2", TF_T2_SPEED_BYTES, 99U, 1U));
  CHECK(files[2].used && strcmp(files[2].name, "T2000006.BIN") == 0 && files[2].length == TF_T2_SPEED_BYTES);
  CHECK(files[0].length == 0U && files[1].length == 0U && open_existing_writes == 0U);
  CHECK(strstr(logbuf, "[T2] PASS file=T2000006.BIN") != NULL);
  CHECK(!TF_T2WriteVerify("T2", 33U, 1U, 1U));                     /* not header + whole words */
  CHECK(!TF_T2WriteVerify("T2", 20U, 1U, 1U));
  Reset(POOL, 0U); corrupt_next_file = 1U;
  CHECK(!TF_T2WriteVerify("T2", TF_T2_SPEED_BYTES, 3U, 1U));
  CHECK(strstr(logbuf, "FAIL DATA") != NULL && TF_T2Status()->files_bad == 1U);
  Reset(POOL, 0U); fail_write_at_call = 3U;
  CHECK(!TF_T2WriteVerify("T2", TF_T2_SPEED_BYTES, 3U, 1U)); CHECK(strstr(logbuf, "FAIL WRITE") != NULL);
  Reset(POOL, 0U); fail_sync = 1U;
  CHECK(!TF_T2WriteVerify("T2", TF_T2_SPEED_BYTES, 3U, 1U)); CHECK(strstr(logbuf, "FAIL WRITE") != NULL);
  Reset(POOL, 0U); fail_close = 1U;
  CHECK(!TF_T2WriteVerify("T2", TF_T2_SPEED_BYTES, 3U, 1U)); CHECK(strstr(logbuf, "FAIL CLOSE") != NULL);
  Reset(4096U, 0U);                                                 /* volume full during write */
  CHECK(!TF_T2WriteVerify("T2", TF_T2_SPEED_BYTES, 3U, 1U)); CHECK(strstr(logbuf, "FAIL WRITE") != NULL && TF_T2Status()->last_fr == FR_DENIED);
}
static void ScanTests(void)
{
  Reset(POOL, 0U); TF_T2Mounted();
  CHECK(TF_T2WriteVerify("T2", TF_T2_SPEED_BYTES, 11U, 1U));
  CHECK(TF_T2WriteVerify("TK", TF_T2_SPEED_BYTES, 12U, 1U));
  files[10].used = 1U; memcpy(files[10].name, "OTHER.TXT", 13U);   /* ignored, not ours */
  /* Simulate a power cycle: fresh state, re-numbering, then scan reads both files by header. */
  TF_T2Reset(Log, StopFn, Clock); TF_T2Mounted(); loglen = 0U;
  CHECK(TF_T2Scan()); CHECK(TF_T2Status()->scan_ok == 2U && TF_T2Status()->scan_bad == 0U);
  CHECK(TF_T2WriteVerify("T2", TF_T2_SPEED_BYTES, 13U, 1U)); CHECK(strstr(logbuf, "T2000002.BIN") != NULL);
  *Byte(files[0].start + 100U) ^= 1U;                               /* bit flip while powered off */
  loglen = 0U; CHECK(!TF_T2Scan()); CHECK(TF_T2Status()->scan_bad == 1U && strstr(logbuf, "[SCAN] FAIL") != NULL);
  *Byte(files[0].start + 100U) ^= 1U; *Byte(files[0].start + 9U) ^= 1U;   /* header damage */
  loglen = 0U; CHECK(!TF_T2Scan()); CHECK(strstr(logbuf, "FAIL HEADER") != NULL);
  *Byte(files[0].start + 9U) ^= 1U; files[1].length -= 4U;          /* truncated file */
  loglen = 0U; CHECK(!TF_T2Scan()); CHECK(strstr(logbuf, "FAIL SIZE") != NULL);
  files[1].length += 4U; stop_calls = 0U; stop_after = 1U; loglen = 0U;
  CHECK(!TF_T2Scan()); CHECK(strstr(logbuf, "STOPPED") != NULL && dir_open == 0U);
}
static void EndureTests(void)
{
  Reset(POOL, 0U); TF_T2Mounted(); stop_after = 4U;                 /* 3 rounds then a key */
  CHECK(TF_T2Endure(21U)); CHECK(TF_T2Status()->endure_rounds == 3U && TF_T2Status()->endure_fail == 0U);
  CHECK(files[0].length == TF_HDR_BYTES + 3U * TF_T2_ENDURE_BYTES && open_existing_writes == 0U);
  stop_after = 0U; loglen = 0U; CHECK(TF_T2Scan());                  /* open-ended file verifies by size */
  Reset(POOL, 0U); TF_T2Mounted(); fail_write_at_call = 4U;
  CHECK(!TF_T2Endure(22U)); CHECK(TF_T2Status()->endure_fail == 1U && strstr(logbuf, "FAIL ENDURE") != NULL);
  Reset(POOL, 0U); TF_T2Mounted();                                   /* stops at free-space reserve */
  CHECK(TF_T2Endure(23U)); CHECK(strstr(logbuf, "reserve reached") != NULL);
  CHECK((pool_limit - pool_used) / 1024U >= TF_T2_RESERVE_KIB);
}
static void CapacityTests(void)
{
  uint32_t i, tk = 0U;
  Reset(POOL, 0U); TF_T2Mounted();
  CHECK(TF_T2Capacity(31U)); CHECK(strstr(logbuf, "[CAP] PASS") != NULL);
  for (i = 0U; i < MAXF; ++i) if (files[i].used && files[i].name[1] == 'K') tk++;
  CHECK(tk >= 2U && TF_T2Status()->cap_files == tk);
  CHECK((pool_limit - pool_used) / 1024U >= TF_T2_RESERVE_KIB && (pool_limit - pool_used) / 1024U < TF_T2_RESERVE_KIB + TF_T2_CAP_MIN_KIB);
  /* Fake card: reports POOL bytes but stores only POOL/2, aliasing the upper half onto the lower. */
  Reset(POOL, POOL / 2U); TF_T2Mounted();
  /* Later files overwrite earlier ones' headers or data, so either failure type is a detection. */
  CHECK(!TF_T2Capacity(32U)); CHECK(strstr(logbuf, "[CAP] FAIL") != NULL);
  CHECK(strstr(logbuf, "FAIL DATA") != NULL || strstr(logbuf, "FAIL HEADER") != NULL);
  CHECK(strstr(logbuf, "tk_files_bad=0") == NULL);
  /* Fake card whose wrap point falls mid-file: data, not header, is what gets overwritten. */
  Reset(POOL, POOL / 2U + 4096U); TF_T2Mounted();
  CHECK(!TF_T2Capacity(35U)); CHECK(strstr(logbuf, "[CAP] FAIL") != NULL);
  /* Key during write phase still runs the full re-read. */
  Reset(POOL, 0U); TF_T2Mounted(); stop_after = 2U;
  CHECK(TF_T2Capacity(33U)); CHECK(strstr(logbuf, "stopped by key") != NULL && strstr(logbuf, "[CAP] PASS tk_files_ok=1") != NULL);
  /* A key during the re-read makes the result incomplete: STOPPED, never PASS. */
  Reset(POOL, 0U); TF_T2Mounted();
  { unsigned calls_before; CHECK(TF_T2Capacity(36U)); calls_before = stop_calls;
    Reset(POOL, 0U); TF_T2Mounted(); stop_after = calls_before - 1U; }
  CHECK(!TF_T2Capacity(37U)); CHECK(strstr(logbuf, "STOPPED (re-read incomplete)") != NULL && strstr(logbuf, "[CAP] PASS") == NULL);
  /* Nothing to do when already below the reserve. */
  Reset(POOL, 0U); TF_T2Mounted(); free_kib_reported = TF_T2_RESERVE_KIB;
  CHECK(TF_T2Capacity(34U)); CHECK(created == 0U);
}
int main(void)
{
  pool = (uint8_t *)malloc(POOL); if (!pool) return 2;
  LogicTests(); WriteVerifyTests(); ScanTests(); EndureTests(); CapacityTests();
  CHECK(dir_open == 0U);
  printf("T2 host checks=%u failures=%u\n", checks, failures);
  free(pool);
  return failures ? 1 : 0;
}

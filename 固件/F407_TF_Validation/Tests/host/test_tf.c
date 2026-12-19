/* Tests the actual tf_test.c/tf_logic.c with a fault-injecting FatFs boundary. */
#include "tf_test.h"
#include "tf_logic.h"
#include <stdio.h>
#include <string.h>
typedef struct { char name[13]; uint8_t data[TF_TEST_BYTES + 16U]; uint32_t length; uint8_t used; } MockFile;
static MockFile files[8];
static unsigned checks, failures, open_calls, close_calls, write_calls, read_calls, sync_calls;
static uint8_t short_write, short_read, fail_read, fail_sync, fail_close, fail_create, omit_write_count, omit_read_count;
static unsigned pass_logs;
#define CHECK(e) do { checks++; if (!(e)) { failures++; printf("FAIL line %u: %s\n", (unsigned)__LINE__, #e); } } while (0)
static void Log(const char *s) { if (strstr(s, "[TF] PASS ")) pass_logs++; }
static MockFile *Lookup(FIL *f) { return &files[f->obj.id - 1U]; }
FRESULT f_open(FIL *file, const TCHAR *name, BYTE mode)
{
  unsigned i, empty = 8U;
  open_calls++;
  CHECK((mode & (FA_CREATE_ALWAYS | FA_OPEN_ALWAYS | FA_OPEN_APPEND)) == 0U);
  for (i = 0U; i < 8U; ++i) {
    if (!files[i].used) { if (empty == 8U) empty = i; continue; }
    if (strcmp(name, files[i].name) == 0) {
      if (mode & FA_CREATE_NEW) return FR_EXIST;
      CHECK((mode & FA_WRITE) == 0U);
      if (files[i].length == TF_TEST_BYTES) CHECK(sync_calls != 0U && close_calls != 0U);
      memset(file, 0, sizeof(*file)); file->obj.id = (WORD)(i + 1U); file->obj.objsize = files[i].length; return FR_OK;
    }
  }
  if (!(mode & FA_CREATE_NEW)) return FR_NO_FILE;
  if (fail_create) return FR_DISK_ERR;
  if (empty == 8U) return FR_DENIED;
  files[empty].used = 1U; memcpy(files[empty].name, name, 13U);
  memset(file, 0, sizeof(*file)); file->obj.id = (WORD)(empty + 1U); return FR_OK;
}
FRESULT f_write(FIL *file, const void *data, UINT size, UINT *written)
{
  MockFile *f = Lookup(file); UINT n = short_write ? size / 2U : size;
  write_calls++; short_write = 0U;
  if (omit_write_count) return FR_DISK_ERR;
  CHECK(file->fptr + n <= sizeof(f->data));
  memcpy(f->data + file->fptr, data, n); file->fptr += n;
  f->length = file->fptr; file->obj.objsize = f->length; *written = n; return FR_OK;
}
FRESULT f_read(FIL *file, void *data, UINT size, UINT *read_count)
{
  MockFile *f = Lookup(file); UINT n = size;
  read_calls++;
  if (omit_read_count) return FR_DISK_ERR;
  if (fail_read) { *read_count = 0U; return FR_DISK_ERR; }
  if (short_read) { n /= 2U; short_read = 0U; }
  if (n > f->length - file->fptr) n = (UINT)(f->length - file->fptr);
  memcpy(data, f->data + file->fptr, n); file->fptr += n; *read_count = n; return FR_OK;
}
FRESULT f_sync(FIL *file) { (void)file; sync_calls++; return fail_sync ? FR_DISK_ERR : FR_OK; }
FRESULT f_close(FIL *file) { (void)file; close_calls++; return fail_close ? FR_DISK_ERR : FR_OK; }
static void Reset(void)
{
  memset(files, 0, sizeof(files)); open_calls = close_calls = write_calls = read_calls = sync_calls = 0U;
  short_write = short_read = fail_read = fail_sync = fail_close = fail_create = omit_write_count = omit_read_count = 0U; pass_logs = 0U;
  TF_TestReset(Log);
}
static void LogicTests(void)
{
  static const uint8_t reference[] = "123456789";
  uint32_t crc = TF_Crc32Update(0xFFFFFFFFUL, reference, 9U) ^ 0xFFFFFFFFUL;
  CHECK(crc == 0xCBF43926UL);
  crc = TF_Crc32Update(0xFFFFFFFFUL, reference, 4U);
  crc = TF_Crc32Update(crc, reference + 4U, 5U) ^ 0xFFFFFFFFUL; CHECK(crc == 0xCBF43926UL);
  CHECK(TF_RangeValid(0U, 1U, 1U)); CHECK(TF_RangeValid(999U, 1U, 1000U));
  CHECK(TF_RangeValid(872U, 128U, 1000U)); CHECK(!TF_RangeValid(872U, 129U, 1001U));
  CHECK(!TF_RangeValid(1000U, 1U, 1000U)); CHECK(!TF_RangeValid(0U, 0U, 1000U));
  CHECK(!TF_RangeValid(0U, 1U, 0U)); CHECK(!TF_RangeValid(999U, 2U, 1000U));
  CHECK(!TF_RangeValid(0xFFFFFFFEUL, 4U, 0xFFFFFFFFUL));
  CHECK(TF_RangeValid(0xFFFFFFFEUL, 1U, 0xFFFFFFFFUL));
  CHECK(!TF_RangeValid(1U, 0xFFFFFFFFUL, 0xFFFFFFFFUL));
}
static void HappyAndOwnership(void)
{
  unsigned old_reads;
  Reset(); CHECK(!TF_TestVerify()); CHECK(open_calls == 0U);
  files[0].used = 1U; memcpy(files[0].name, "TFV00000.BIN", 13U); memcpy(files[0].data, "KEEP", 4U); files[0].length = 4U;
  CHECK(TF_TestCreate(12345U)); CHECK(strcmp(TF_TestStatus()->name, "TFV00001.BIN") == 0);
  CHECK(TF_TestStatus()->passed && TF_TestStatus()->bytes == TF_TEST_BYTES);
  CHECK(files[0].length == 4U && memcmp(files[0].data, "KEEP", 4U) == 0);
  CHECK(write_calls == 33U && sync_calls == 1U && close_calls == 2U && read_calls == 33U);
  CHECK(TF_TestStatus()->actual_crc == TF_TestStatus()->expected_crc); CHECK(pass_logs == 1U);
  CHECK(TF_TestVerify()); CHECK(pass_logs == 2U);
  CHECK(TF_TestCreate(54321U)); CHECK(strcmp(TF_TestStatus()->name, "TFV00002.BIN") == 0);
  CHECK(TF_TestStatus()->created == 2U && pass_logs == 3U);
  CHECK(files[1].length == TF_TEST_BYTES); CHECK(files[1].data[0] == TF_Pattern(12345U, 0U));
  fail_create = 1U; CHECK(!TF_TestCreate(42U)); CHECK(!TF_TestStatus()->passed);
  CHECK(strcmp(TF_TestStatus()->name, "TFV00002.BIN") == 0); CHECK(TF_TestVerify());
  old_reads = read_calls; TF_TestReset(Log); CHECK(!TF_TestVerify()); CHECK(read_calls == old_reads);
}
static void Faults(void)
{
  Reset(); fail_create = 1U; CHECK(!TF_TestCreate(1U)); CHECK(!TF_TestStatus()->owned && write_calls == 0U && pass_logs == 0U);
  Reset(); short_write = 1U; CHECK(!TF_TestCreate(1U)); CHECK(TF_TestStatus()->owned && !TF_TestStatus()->passed);
  CHECK(TF_TestStatus()->bytes == 256U && close_calls == 1U && read_calls == 0U); CHECK(!TF_TestVerify());
  Reset(); fail_sync = 1U; CHECK(!TF_TestCreate(2U)); CHECK(close_calls == 1U && read_calls == 0U && pass_logs == 0U);
  Reset(); fail_close = 1U; CHECK(!TF_TestCreate(3U)); CHECK(sync_calls == 1U && read_calls == 0U && pass_logs == 0U);
  Reset(); fail_read = 1U; CHECK(!TF_TestCreate(4U)); CHECK(close_calls == 2U && pass_logs == 0U);
  Reset(); short_read = 1U; CHECK(!TF_TestCreate(5U)); CHECK(TF_TestStatus()->bytes == 256U && pass_logs == 0U);
  Reset(); omit_write_count = 1U; CHECK(!TF_TestCreate(5U)); CHECK(TF_TestStatus()->bytes == 0U);
  Reset(); omit_read_count = 1U; CHECK(!TF_TestCreate(5U)); CHECK(TF_TestStatus()->bytes == 0U);
  Reset(); CHECK(TF_TestCreate(6U)); files[0].data[TF_TEST_BYTES - 1U] ^= 0x80U;
  CHECK(!TF_TestVerify()); CHECK(!TF_TestStatus()->passed && TF_TestStatus()->actual_crc != TF_TestStatus()->expected_crc); CHECK(pass_logs == 1U);
  Reset(); CHECK(TF_TestCreate(7U)); files[0].length--; CHECK(!TF_TestVerify()); CHECK(!TF_TestStatus()->passed);
}
int main(void)
{
  LogicTests(); HappyAndOwnership(); Faults();
  printf("TF host checks=%u failures=%u\n", checks, failures);
  return failures ? 1 : 0;
}

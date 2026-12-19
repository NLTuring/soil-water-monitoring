#include "station_log.h"
#include "log_ram.h"

static void mount_image(int fresh)
{
    attach_image(fresh);
    assert(StationLog_Begin());
}

static void test_history(int fresh)
{
    StationRecord a = {0x89abcdefUL, 1, 0, 4270000000UL, -320, 490, 65535, 72, 0};
    StationRecord b = {0x89abcdefUL, 2, 1750000000UL, 4292000000UL, 0, 0, 0, 0, 3};
    StationRecord c = {0xbef01234UL, 1, 1750010000UL, 45000UL, 340, 492, 1234, 73, 0};
    StationRecord out;
    FIL file;
    FILINFO info;
    UINT done;
    BYTE checksum[4];
    mount_image(fresh);
    assert(!strcmp(StationLog_File(), FIRST));
    assert(!StationLog_ReadRecent(0, &out) && !strcmp(StationLog_Error(), "NO_DATA"));
    assert(StationLog_Write(&a));
    /* Fixed WSL1 vector, independently packed and checked by log_dump_test.py. */
    assert(f_open(&file, FIRST, FA_READ) == FR_OK);
    assert(f_lseek(&file, 508) == FR_OK);
    assert(f_read(&file, checksum, 4, &done) == FR_OK && done == 4);
    assert(!memcmp(checksum, "\xe1\x66\xcb\x68", 4));
    assert(f_close(&file) == FR_OK);
    assert(StationLog_Write(&b));
    mount_image(REMOUNT);
    assert(!strcmp(StationLog_File(), SECOND));
    assert(StationLog_Write(&b)); /* replay a write whose confirmation was lost */
    assert(f_stat(SECOND, &info) == FR_NO_FILE);
    assert(StationLog_Write(&c));
    assert(StationLog_ReadRecent(0, &out) && out.boot == c.boot && out.seq == c.seq);
    assert(StationLog_ReadRecent(1, &out) && out.error == 3 && out.utc == b.utc);
    assert(StationLog_ReadRecent(2, &out) && out.temp_x10 == -320 && out.water_x10 == 490 &&
           out.ec == 65535 && out.ph_x10 == 72 && out.uptime_ms == a.uptime_ms && !out.utc);
    assert(!StationLog_ReadRecent(3, &out) && !strcmp(StationLog_Error(), "NO_DATA"));
    c.error = 1;
    assert(!StationLog_Write(&c) && !strcmp(StationLog_Error(), "ID_CONFLICT"));

    /* Simulate a torn suffix on the test image. It must survive recovery. */
    assert(f_open(&file, SECOND, FA_WRITE | FA_OPEN_APPEND) == FR_OK);
    assert(f_write(&file, "TORN", 4, &done) == FR_OK && done == 4);
    assert(f_close(&file) == FR_OK);
    mount_image(REMOUNT);
    assert(StationLog_ReadRecent(0, &out) && out.boot == c.boot && StationLog_Skipped() == 1);
    c.seq++;
    corrupt_next = 1;
    assert(!StationLog_Write(&c) && !strcmp(StationLog_Error(), "VERIFY"));
    mount_image(REMOUNT);
    assert(StationLog_ReadRecent(0, &out) && out.boot == c.boot && out.seq == 1);
    assert(StationLog_Skipped() == 2);
    assert(StationLog_Write(&c));
    assert(f_stat(SECOND, &info) == FR_OK && info.fsize == 516);
    assert(f_stat(FIRST, &info) == FR_OK && info.fsize == 1024);
    fail_read = 1;
    assert(!StationLog_ReadRecent(0, &out) && strcmp(StationLog_Error(), "NO_DATA"));
    assert(!StationLog_Write(&c));
    mount_image(REMOUNT);
    assert(StationLog_ReadRecent(0, &out) && out.seq == c.seq);
    c.seq++;
    fail_sync = 1;
    assert(!StationLog_Write(&c) && !strcmp(StationLog_Error(), "WRITE_SYNC"));
    assert(!StationLog_Write(&c));
    mount_image(REMOUNT);
    assert(StationLog_Write(&c));
    assert(StationLog_ReadRecent(1, &out) && out.seq == c.seq - 1);
    printf("PASS FAT%d history, reboot, duplicate, conflict, torn tail, CRC, read and sync faults\n",
           fresh == FRESH_16 ? 16 : 32);
}

static void test_full_week(void)
{
    StationRecord r = {4, 0, 0, 0, 180, 234, 1270, 70, 0}, out;
    mount_image(FRESH_16);
    for (r.seq = 1; r.seq <= 20160U; r.seq++) {
        r.uptime_ms = r.seq * 30000U;
        assert(StationLog_Write(&r));
    }
    assert(!strcmp(StationLog_File(), "0:/WSLOG/SL000007.BIN"));
    mount_image(REMOUNT);
    assert(StationLog_ReadRecent(0, &out) && out.seq == 20160U);
    assert(StationLog_ReadRecent(2880, &out) && out.seq == 17280U);
    assert(StationLog_ReadRecent(20159, &out) && out.seq == 1U);
    assert(!StationLog_Skipped());
    puts("PASS seven days: 20160 records, seven segments, reboot and reverse history");
}

static void test_no_overwrite(void)
{
    StationRecord r = {4, 1, 0, 0, 180, 234, 1270, 70, 0}, out;
    FIL file;
    FILINFO info;
    UINT done;
    char value[4];
    mount_image(FRESH_16);
    /* Simulate a name collision after Begin. */
    assert(f_open(&file, FIRST, FA_WRITE | FA_CREATE_NEW) == FR_OK);
    assert(f_write(&file, "KEEP", 4, &done) == FR_OK && done == 4);
    assert(f_close(&file) == FR_OK);
    assert(!StationLog_Write(&r) && !strcmp(StationLog_Error(), "NAME_TAKEN"));
    mount_image(REMOUNT);
    assert(StationLog_Write(&r));
    assert(!strcmp(StationLog_File(), SECOND));
    assert(f_open(&file, FIRST, FA_READ) == FR_OK);
    assert(f_read(&file, value, 4, &done) == FR_OK && done == 4 && !memcmp(value, "KEEP", 4));
    assert(f_close(&file) == FR_OK);
    /* The file length changes while the current generation is active. */
    assert(f_open(&file, SECOND, FA_WRITE | FA_OPEN_APPEND) == FR_OK);
    assert(f_write(&file, "X", 1, &done) == FR_OK && done == 1);
    assert(f_close(&file) == FR_OK);
    r.seq++;
    assert(!StationLog_Write(&r) && !strcmp(StationLog_Error(), "TAIL_CHANGED"));
    assert(f_stat(SECOND, &info) == FR_OK && info.fsize == 513);
    mount_image(REMOUNT);
    /* Fill the in-memory filesystem, expect a reported short write. */
    assert(f_open(&file, "0:/FILL.BIN", FA_WRITE | FA_CREATE_NEW) == FR_OK);
    assert(f_lseek(&file, SECTORS * SECTOR_SIZE) == FR_OK);
    assert(f_close(&file) == FR_OK);
    assert(!StationLog_Write(&r) && !strcmp(StationLog_Error(), "SHORT_WRITE"));
    mount_image(REMOUNT);
    assert(StationLog_ReadRecent(0, &out) && out.seq == 1U);
    puts("PASS name collision, changed tail, disk full and prior data intact");
}

int main(void)
{
    test_history(FRESH_16);
    test_history(FRESH_32);
    test_no_overwrite();
    test_full_week();
    return 0;
}

/* Host test of the real station scheduler. From Station with MSVC:
 * cl /nologo /std:c11 /W4 /WX /TC /IInc Tests/integration.c Src/station.c
 * Uses fake peripherals only. No physical TF card or device is accessed. */
#include "station.h"
#include "station_probe.h"
#include "station_time.h"
#include "station_log.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define CHECK(expr) do { if (!(expr)) { \
    fprintf(stderr, "integration.c:%d at +%lu ms: %s\n", __LINE__, \
            (unsigned long)(now - base), #expr); exit(1); \
} } while (0)

static uint32_t now, base, boot, utc;
static unsigned starts, mounts, reads, attempts, writes, prints, error_lines;
static int busy, release_probe, media, mounted, ready, fail_write, corrupt_char;
static uint16_t fault;
static const char *input = "", *status = "NOT_READY";
static StationRecord disk[96], failed_write, last_read;
static char report[256];

uint32_t Board_Now(void) { return now; }
uint32_t Board_Boot(void) { return boot; }
const char *Board_Mount(void)
{
    CHECK(!busy);
    mounts++;
    ready = 0;
    mounted = media;
    return mounted ? NULL : "NO_CARD";
}
void Board_Print(const char *line)
{
    CHECK(line && !busy);
    prints++;
    if (!strncmp(line, "[STATUS]", 8U)) {
        CHECK(strlen(line) < sizeof(report));
        memcpy(report, line, strlen(line) + 1U);
    }
    if (!strncmp(line, "[ERR]", 5U)) error_lines++;
}
int Board_Char(void)
{
    if (corrupt_char) { corrupt_char = 0; return -2; }
    return *input ? (unsigned char)*input++ : -1;
}
void Board_Line(unsigned row, const char *text, int alert)
{
    (void)row;
    (void)alert;
    CHECK(text && !busy);
}

void StationProbe_Init(void) { busy = 0; }
int StationProbe_Start(uint32_t ms)
{
    CHECK(ms == now);
    if (busy) return 0;
    starts++;
    busy = 1;
    return 1;
}
int StationProbe_Poll(uint32_t ms, ProbeReading *out)
{
    CHECK(ms == now);
    if (!busy || !release_probe) return 0;
    memset(out, 0, sizeof(*out));
    out->error = fault;
    if (!fault) {
        out->temp_x10 = -93;
        out->water_x10 = (uint16_t)starts; /* trace each sample through the queue */
        out->ec = 2109U;
        out->ph_x10 = 64U;
    }
    busy = 0;
    return 1;
}
const char *StationProbe_Error(uint16_t code) { return code ? "CRC" : "OK"; }

void StationTime_Init(void) { utc = 0U; }
void StationTime_Poll(uint32_t ms) { CHECK(ms == now); }
uint32_t StationTime_Utc(void) { return utc; }
uint32_t StationTime_Capture(uint32_t ms) { CHECK(ms == now); return utc; }
const char *StationTime_Source(void) { return utc ? "RTC" : "UNSET"; }
int StationTime_SetLocal(const char *digits)
{
    if (strcmp(digits, "20261214150405")) return 0;
    utc = 1797231845U;
    return 1;
}
void StationTime_Format(uint32_t t, char out[20])
{
    memcpy(out, t ? "2026-12-14 15:04:05" : "---- -- -- --:--:--", 20U);
}

int StationLog_Begin(void)
{
    CHECK(!busy && mounted);
    status = "OK";
    ready = 1;
    return 1;
}
int StationLog_ReadRecent(uint32_t index, StationRecord *r)
{
    CHECK(!busy && ready && r);
    reads++;
    if (index >= writes) { status = "NO_DATA"; return 0; }
    last_read = *r = disk[writes - 1U - index];
    status = "OK";
    return 1;
}
int StationLog_Write(const StationRecord *r)
{
    CHECK(!busy && ready && r);
    attempts++;
    if (fail_write || !media) {
        failed_write = *r;
        ready = 0;
        status = "WRITE_SYNC";
        return 0;
    }
    CHECK(writes < sizeof(disk) / sizeof(disk[0]));
    disk[writes++] = *r;
    status = "OK";
    return 1;
}
const char *StationLog_File(void) { return "0:/WSLOG/SL000001.BIN"; }
const char *StationLog_Error(void) { return status; }
uint32_t StationLog_Skipped(void) { return 0U; }

/* Many polls at the same tick exercise fast main loops and give deferred
 * card operations time to run without accidentally advancing a deadline. */
static void poll_at(uint32_t offset)
{
    unsigned count;
    now = base + offset;
    for (count = 0U; count < 100U; ++count) Station_Poll();
}

static void command(const char *line)
{
    input = line;
    poll_at(now - base);
    CHECK(!*input);
}

static void begin(uint32_t start_tick, int have_card)
{
    base = now = start_tick;
    boot++;
    starts = mounts = reads = attempts = 0U;
    media = have_card;
    ready = mounted = release_probe = fail_write = 0;
    fault = SP_OK;
    Station_Init();
    poll_at(0);
    CHECK(mounts == 1U && !starts);
    CHECK(have_card ? reads > 0U : reads == 0U);
}

static void sample_at(uint32_t offset, unsigned number)
{
    release_probe = 0;
    poll_at(offset - 1U);
    CHECK(!busy && starts == number - 1U);
    poll_at(offset);
    CHECK(busy && starts == number);
    release_probe = 1;
    poll_at(offset + 50U);
    CHECK(!busy && starts == number);
}

static void test_schedule(void)
{
    unsigned before;
    begin(UINT32_MAX - 2000U, 0);
    sample_at(3000U, 1U);
    media = 1;
    poll_at(14999U);
    CHECK(mounts == 1U && writes == 0U);
    poll_at(15000U);
    CHECK(mounts == 2U && reads && writes == 1U);
    CHECK(disk[0].boot == boot && !disk[0].utc && !disk[0].error);
    CHECK(disk[0].temp_x10 == -93 && disk[0].water_x10 == 1U &&
          disk[0].ec == 2109U && disk[0].ph_x10 == 64U);

    fault = SP_CRC;
    release_probe = 0;
    poll_at(32999U);
    CHECK(starts == 1U);
    poll_at(33000U);
    CHECK(starts == 2U && busy);
    input = "R\r"; /* No disk access while the bus is busy. */
    poll_at(33001U);
    release_probe = 1;
    poll_at(33050U);
    CHECK(writes == 2U && disk[1].error == SP_CRC && !disk[1].water_x10);
    CHECK(disk[1].seq == disk[0].seq + 1U);
    fault = SP_OK;
    poll_at(47500U);
    command("TIME 20261214150405 EXTRA TOO LONG\r");
    command("TIME 20261335000000\r");
    corrupt_char = 1;
    command("TIME 20261214150405\r");
    CHECK(!utc && error_lines == 3U);
    command("TIME 20261214150405\r");
    CHECK(utc != 0U);
    before = prints;
    command("S\r");
    CHECK(prints > before);
    before = reads;
    command("R\r");
    CHECK(reads > before);

    fail_write = 1;
    sample_at(63000U, 3U); /* Wall-clock adjustment did not move the sample. */
    CHECK(attempts == 3U && writes == 2U && failed_write.utc == utc);
    command("S\r");
    CHECK(strstr(report, "saved=2 queued=1 "));
    fail_write = 0;
    poll_at(78049U);
    CHECK(mounts == 2U && attempts == 3U);
    poll_at(78050U);
    CHECK(mounts == 3U && attempts == 4U && writes == 3U);
    CHECK(disk[2].boot == failed_write.boot && disk[2].seq == failed_write.seq &&
          disk[2].uptime_ms == failed_write.uptime_ms && disk[2].utc == failed_write.utc &&
          disk[2].water_x10 == 3U && !disk[2].error);

    poll_at(183500U); /* Missed multiple periods. Do not manufacture samples. */
    poll_at(183550U);
    CHECK(starts == 4U && writes == 4U);
    CHECK(disk[3].seq == disk[2].seq + 4U && disk[3].uptime_ms == base + 183500U);
    command("S\r");
    CHECK(strstr(report, "missed=3 "));
    sample_at(213000U, 5U);
    CHECK(writes == 5U);
}

static void test_recovery(void)
{
    unsigned n, previous = writes;
    uint32_t offset = 0U;
    begin(0U, 1);
    CHECK(writes == previous && last_read.boot == boot - 1U &&
          last_read.seq == disk[previous - 1U].seq && last_read.water_x10 == 5U);
    media = 0;
    for (n = 1U; n <= 66U; ++n) {
        offset = 3000U + (n - 1U) * 30000U;
        sample_at(offset, n);
        if (n < 66U) poll_at(offset + 15050U);
        CHECK(writes == previous);
    }
    command("S\r");
    CHECK(strstr(report, "saved=0 queued=64 dropped=2 "));
    media = 1;
    /* Wait for a remount. Let the queue drain before the next new reading. */
    for (n = 0U; n <= 100U; ++n) poll_at(offset + 15050U + n * 100U);
    CHECK(writes == previous + 64U);
    for (n = 0; n < 64U; ++n) {
        CHECK(disk[previous + n].water_x10 == n + 1U);
        CHECK(disk[previous + n].boot == boot);
        CHECK(disk[previous + n].seq == disk[previous].seq + n);
    }
    previous = writes;
    sample_at(offset + 30000U, 67U);
    CHECK(writes == previous + 1U && disk[previous].water_x10 == 67U);
    command("S\r");
    CHECK(strstr(report, "saved=65 queued=0 dropped=2 "));

    /* A repeated hardware boot identifier must not alias the last session. */
    boot = disk[previous].boot - 1U;
    begin(123U, 1);
    sample_at(3000U, 1U);
    CHECK(writes == previous + 2U && disk[previous + 1U].boot != disk[previous].boot);
}

int main(void)
{
    test_schedule();
    test_recovery();
    puts("PASS: scheduler, wrap, probe fault, serial clock, missed periods, TF retry, restart, queue overflow");
    return 0;
}

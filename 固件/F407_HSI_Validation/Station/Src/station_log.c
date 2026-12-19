/* Append-only TF journal for a single FatFs owner. One complete logical
 * sector per sample avoids rewriting a previous sample's data sector.
 * A sync is not a guarantee against power loss in the SD card itself. */
#include "station_log.h"
#include "tf_logic.h"
#include "ff.h"
#include <string.h>

#define ROOT_DIR "0:/WSLOG"
#define PATH_BYTES (sizeof(ROOT_DIR "/") + 12U)
#define BLOCK_BYTES 512U
#define CHECK_OFFSET 508U
#define PART_ROWS 2880U
#define PREFIX "SL"

static FIL stream;
static uint8_t block[BLOCK_BYTES];
static char pathname[PATH_BYTES];
static uint32_t part, used, previous, skipped;
static StationRecord latest;
static int ready, have_latest;
static const char *status = "NOT_READY";

const char *StationLog_File(void) { return pathname; }
const char *StationLog_Error(void) { return status; }
uint32_t StationLog_Skipped(void) { return skipped; }

static int failed(const char *why)
{
    ready = 0; /* Never continue at a possibly ambiguous file offset. */
    status = why;
    return 0;
}

static void name_for(char *path, uint32_t id)
{
    memcpy(path, ROOT_DIR "/", sizeof(ROOT_DIR));
    TF_NameMake(path + sizeof(ROOT_DIR), PREFIX, id);
}

static void put16(uint8_t *p, uint16_t v)
{
    p[0] = (uint8_t)v;
    p[1] = (uint8_t)(v >> 8);
}

static uint16_t get16(const uint8_t *p)
{
    return (uint16_t)(p[0] | ((uint16_t)p[1] << 8));
}

static void put32(uint8_t *p, uint32_t v)
{
    put16(p, (uint16_t)v);
    put16(p + 2, (uint16_t)(v >> 16));
}

static uint32_t get32(const uint8_t *p)
{
    return (uint32_t)get16(p) | ((uint32_t)get16(p + 2) << 16);
}

static uint32_t checksum(void)
{
    return TF_Crc32Update(0xFFFFFFFFUL, block, CHECK_OFFSET) ^ 0xFFFFFFFFUL;
}

/* WSL1, little endian. Do not serialize compiler padding. */
static void encode(const StationRecord *r)
{
    memset(block, 0, sizeof(block));
    memcpy(block, "WSL1", 4);
    put32(block + 4, part);
    put32(block + 8, used); /* zero-based physical slot */
    put32(block + 12, r->boot);
    put32(block + 16, r->seq);
    put32(block + 20, r->utc);
    put32(block + 24, r->uptime_ms);
    put16(block + 28, (uint16_t)r->temp_x10);
    put16(block + 30, r->water_x10);
    put16(block + 32, r->ec);
    put16(block + 34, r->ph_x10);
    put16(block + 36, r->error);
    put32(block + CHECK_OFFSET, checksum());
}

static int same(const StationRecord *a, const StationRecord *b)
{
    return a->boot == b->boot && a->seq == b->seq && a->utc == b->utc &&
           a->uptime_ms == b->uptime_ms && a->temp_x10 == b->temp_x10 &&
           a->water_x10 == b->water_x10 && a->ec == b->ec &&
           a->ph_x10 == b->ph_x10 && a->error == b->error;
}

/* 1 valid, 0 damaged, -1 actual I/O failure. */
static int read_slot(uint32_t id, uint32_t index, StationRecord *r)
{
    UINT got = 0U;
    uint32_t pos = index * BLOCK_BYTES;
    if (pos + BLOCK_BYTES > f_size(&stream) || f_lseek(&stream, pos) != FR_OK ||
        f_tell(&stream) != pos || f_read(&stream, block, BLOCK_BYTES, &got) != FR_OK ||
        got != BLOCK_BYTES) return -1;
    if (memcmp(block, "WSL1", 4) != 0 || get32(block + 4) != id ||
        get32(block + 8) != index || get32(block + CHECK_OFFSET) != checksum()) return 0;
    r->boot = get32(block + 12);
    r->seq = get32(block + 16);
    r->utc = get32(block + 20);
    r->uptime_ms = get32(block + 24);
    r->temp_x10 = (int16_t)get16(block + 28);
    r->water_x10 = get16(block + 30);
    r->ec = get16(block + 32);
    r->ph_x10 = get16(block + 34);
    r->error = get16(block + 36);
    return 1;
}

/* Find the preceding part even if the user has archived older files.
 * Only used on mount and when history crosses a file boundary. */
static int predecessor(uint32_t before, uint32_t *found)
{
    DIR dir;
    FILINFO info;
    FRESULT fr;
    int32_t id;
    *found = 0U;
    fr = f_opendir(&dir, ROOT_DIR);
    if (fr != FR_OK) return failed("OPEN_DIR");
    for (;;) {
        fr = f_readdir(&dir, &info);
        if (fr != FR_OK || !info.fname[0]) break;
        if ((info.fattrib & AM_DIR) != 0U) continue;
        id = TF_NameIndex(info.fname, PREFIX);
        if (id > 0 && (uint32_t)id < before && (uint32_t)id > *found)
            *found = (uint32_t)id;
    }
    if (f_closedir(&dir) != FR_OK || fr != FR_OK) return failed("READ_DIR");
    return 1;
}

int StationLog_Begin(void)
{
    FRESULT fr;
    ready = have_latest = 0;
    used = skipped = 0U;
    pathname[0] = 0;
    fr = f_mkdir(ROOT_DIR);
    if (fr != FR_OK && fr != FR_EXIST) return failed("MKDIR");
    if (!predecessor(TF_NAME_MAX_INDEX + 1U, &previous)) return 0;
    if (previous >= TF_NAME_MAX_INDEX) return failed("NAME_LIMIT");
    part = previous + 1U;
    name_for(pathname, part);
    ready = 1;
    status = "OK";
    return 1;
}

int StationLog_ReadRecent(uint32_t reverse_index, StationRecord *r)
{
    uint32_t id = used ? part : previous;
    char path[PATH_BYTES];
    StationRecord row;
    int result;
    skipped = 0U;
    if (!ready || !r) return failed("NOT_READY");
    while (id) {
        uint32_t rows;
        name_for(path, id);
        if (f_open(&stream, path, FA_READ) != FR_OK) return failed("OPEN_HISTORY");
        rows = f_size(&stream) / BLOCK_BYTES;
        if ((f_size(&stream) % BLOCK_BYTES) != 0U) skipped++;
        if (rows > PART_ROWS) { skipped++; rows = PART_ROWS; }
        while (rows) {
            result = read_slot(id, --rows, &row);
            if (result < 0) {
                (void)f_close(&stream);
                return failed("READ_HISTORY");
            }
            if (!result) { skipped++; continue; }
            if (!have_latest) { latest = row; have_latest = 1; }
            if (reverse_index == 0U) {
                if (f_close(&stream) != FR_OK) return failed("CLOSE_HISTORY");
                *r = row;
                status = "OK";
                return 1;
            }
            reverse_index--;
        }
        if (f_close(&stream) != FR_OK) return failed("CLOSE_HISTORY");
        if (id == part) id = previous;
        else if (!predecessor(id, &id)) return 0;
    }
    status = "NO_DATA";
    return 0;
}

int StationLog_Write(const StationRecord *r)
{
    StationRecord check;
    UINT written = 0U;
    FRESULT fr;
    int verified;
    if (!ready || !r) return failed("NOT_READY");
    if (!have_latest && previous && !StationLog_ReadRecent(0, &check) && !ready) return 0;
    /* After a lost readback the last sector may already be durable. */
    if (have_latest && latest.boot == r->boot && latest.seq == r->seq) {
        if (!same(r, &latest)) return failed("ID_CONFLICT");
        status = "OK";
        return 1;
    }
    if (used == PART_ROWS) {
        if (part >= TF_NAME_MAX_INDEX) return failed("NAME_LIMIT");
        previous = part++;
        used = 0;
        name_for(pathname, part);
    }
    fr = f_open(&stream, pathname, used ? (FA_READ | FA_WRITE) : (FA_WRITE | FA_CREATE_NEW));
    if (fr != FR_OK) return failed(fr == FR_EXIST ? "NAME_TAKEN" : "OPEN_WRITE");
    /* Only append to a file created in this mount. Verify its length and
     * tail before writing even if the card was changed outside our control. */
    if (f_size(&stream) != used * BLOCK_BYTES ||
        (used && (read_slot(part, used - 1U, &check) != 1 || !same(&latest, &check))) ||
        f_tell(&stream) != f_size(&stream)) {
        (void)f_close(&stream);
        return failed("TAIL_CHANGED");
    }
    encode(r);
    fr = f_write(&stream, block, BLOCK_BYTES, &written);
    if (fr == FR_OK && written == BLOCK_BYTES) fr = f_sync(&stream);
    if (f_close(&stream) != FR_OK || fr != FR_OK) return failed("WRITE_SYNC");
    if (written != BLOCK_BYTES) return failed("SHORT_WRITE");
    if (f_open(&stream, pathname, FA_READ) != FR_OK) return failed("REOPEN");
    verified = f_size(&stream) == (used + 1U) * BLOCK_BYTES &&
               read_slot(part, used, &check) == 1 && same(&check, r);
    if (f_close(&stream) != FR_OK || !verified) return failed("VERIFY");
    used++;
    latest = *r;
    have_latest = 1;
    status = "OK";
    return 1;
}

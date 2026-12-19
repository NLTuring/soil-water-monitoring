/* A2 outbox. Only the owner of station_log.c may call this module.
 * Two identical 512-byte sectors per transition, append-only. All rows
 * are references to immutable WSL1 records, never copies of live readings.
 * An ACK is a new snapshot for the same list entry, including every slot.
 * Thus RAM only holds addresses, and reboot recovery reads the journal
 * sequentially, without opening a sample file for each acknowledged row. */
#include "a2_store.h"
#include "ff.h"
#include "tf_logic.h"
#include <stdio.h>
#include <string.h>

#define SAMPLES "0:/W2LOG"
#define JOURNAL "0:/W2ACK"
#define CAP 1024U
#define SECT 512U
#define PER_FILE 1024U
#define MAX_ROWS 2880U
#define OFFSET(i) (108U + 10U * (i))

/* Header: signature, 64-byte zero-terminated station, self and predecessor
 * addresses, queue index, prior item address (0 for seal), batch boot/seq,
 * cumulative mask, total, valid. Each 10-byte slot stores file number,
 * row index (bit 15 = invalid probe reading), and original WSL1 CRC.
 * Bytes 508..511: IEEE CRC32. A zero-total first event binds the card. */
static struct {
    uint32_t pending[CAP], count, last, part, used, source, row;
    char device[64];
    int ready;
} q;
static FIL job, src;
static uint8_t entry[SECT], block[SECT];
static const char *error = "NOT_READY";

const char *A2Store_Error(void) { return error; }
uint32_t A2Store_Count(void) { return q.ready ? q.count : 0U; }
static int fail(const char *why) { q.ready = 0; error = why; return 0; }
static int reject(const char *why) { error = why; return 0; }
static int ok(void) { error = "OK"; return 1; }

static uint32_t u16(const uint8_t *b) { return b[0] | ((uint32_t)b[1] << 8); }
static uint32_t u32(const uint8_t *b) { return u16(b) | (u16(b+2) << 16); }
static void put16(uint8_t *b, uint32_t x)
{
    b[0] = (uint8_t)x;
    b[1] = (uint8_t)(x >> 8);
}
static void put32(uint8_t *b, uint32_t x)
{
    put16(b, x);
    put16(b+2, x >> 16);
}
static uint32_t crc(const uint8_t *b)
{
    return TF_Crc32Update(0xffffffffUL, b, 508U) ^ 0xffffffffUL;
}
static uint64_t mask_of(const uint8_t *b)
{
    return u32(b+92) | ((uint64_t)u32(b+96) << 32);
}
static uint32_t valid_in(const uint8_t *b, uint64_t mask)
{
    unsigned i, n = 0;
    for (i = 0; i < b[100]; ++i)
        if ((mask & (1ULL << i)) && !(u16(b + OFFSET(i) + 4) & 0x8000U)) ++n;
    return n;
}
static void path_for(char *out, const char *dir, const char *prefix, uint32_t part)
{
    size_t n = strlen(dir);
    memcpy(out, dir, n);
    out[n] = '/';
    TF_NameMake(out+n+1, prefix, part);
}
/* Direct lookup for contiguous parts, directory scan only on a gap or EOF. */
static int next_part(const char *dir, const char *prefix, uint32_t after, uint32_t *found)
{
    DIR d;
    FILINFO info;
    char path[24];
    FRESULT fr;
    *found = 0;
    if (after >= TF_NAME_MAX_INDEX) return 1;
    path_for(path, dir, prefix, after+1U);
    fr = f_stat(path, &info);
    if (fr == FR_OK && !(info.fattrib & AM_DIR)) { *found = after+1U; return 1; }
    if (fr != FR_NO_FILE && fr != FR_OK) return fail("STAT");
    if (f_opendir(&d, dir) != FR_OK) return fail("DIR");
    for (;;) {
        int32_t id;
        fr = f_readdir(&d, &info);
        if (fr != FR_OK || !info.fname[0]) break;
        if (info.fattrib & AM_DIR) continue;
        id = TF_NameIndex(info.fname, prefix);
        if (id > 0 && (uint32_t)id > after && (!*found || (uint32_t)id < *found))
            *found = (uint32_t)id;
    }
    if (f_closedir(&d) != FR_OK || fr != FR_OK) return fail("READ_DIR");
    return 1;
}

static int read_sector(FIL *file, uint32_t slot, uint8_t *buf)
{
    UINT got = 0;
    uint32_t off = slot * SECT;
    return off + SECT <= f_size(file) &&
           (off == f_tell(file) || (f_lseek(file, off) == FR_OK && f_tell(file) == off)) &&
           f_read(file, buf, SECT, &got) == FR_OK && got == SECT;
}

/* Recover an intact half if its peer was torn or damaged. Both corrupt
 * or conflicting copies must stop replay, not silently regroup a batch
 * already sent with a different total. Never repair the original card. */
static int read_pair(uint32_t slot)
{
    int good;
    if (!read_sector(&job, 2U*slot, entry)) return 0;
    good = u32(entry+508) == crc(entry);
    if (f_size(&job) < (2U*slot+2U)*SECT) return good;
    if (!read_sector(&job, 2U*slot+1U, block)) return 0;
    if (u32(block+508) != crc(block)) return good;
    if (good) return !memcmp(block, entry, SECT);
    memcpy(entry, block, SECT);
    return 1;
}

/* Replaying the same transitions recreates the same compact queue.
 * The predecessor links detect a lost interior action before any upload. */
static int apply(uint32_t addr)
{
    uint32_t n = entry[100], index = u32(entry+76), prior = u32(entry+80);
    uint64_t mask = mask_of(entry);
    if (memcmp(entry, "W2Q1", 4) || u32(entry+68) != addr) return fail("BAD_ADDR");
    if (u32(entry+72) != q.last) return fail("BAD_CHAIN");
    if (n > 40U || (mask >> n) || entry[101] != valid_in(entry, mask)) return fail("BAD_MASK");
    if (memcmp(entry+4, q.device, 64)) return fail("DEVICE");
    if (!n) {
        if (q.last || index || prior) return fail("BAD_BIND");
    } else if (!prior) {
        const uint8_t *tail = entry + OFFSET(n-1U);
        if (!q.last || index != q.count || q.count >= CAP || mask) return fail("BAD_SEAL");
        q.source = u32(tail);
        q.row = (u16(tail+4) & 0x7fffU) + 1U;
        q.pending[q.count++] = addr;
    } else {
        if (index >= q.count || q.pending[index] != prior) return fail("BAD_LINK");
        if (mask == ((1ULL << n) - 1U)) {
            --q.count;
            memmove(q.pending+index, q.pending+index+1, (q.count-index)*sizeof(uint32_t));
        } else q.pending[index] = addr;
    }
    q.last = addr;
    return 1;
}

static void reset_entry(void)
{
    memset(entry, 0, sizeof(entry));
    memcpy(entry, "W2Q1", 4);
    memcpy(entry+4, q.device, 64);
    put32(entry+76, q.count);
}
static int append(void)
{
    uint32_t addr;
    UINT written = 0;
    char path[24];
    FRESULT fr;
    int good;
    if (q.used == PER_FILE) { ++q.part; q.used = 0; }
    if (q.part > TF_NAME_MAX_INDEX) return fail("NAME_LIMIT");
    addr = q.part * PER_FILE + q.used;
    put32(entry+68, addr);
    put32(entry+72, q.last);
    put32(entry+508, crc(entry));
    path_for(path, JOURNAL, "AQ", q.part);
    if (f_open(&job, path, q.used ? FA_READ | FA_WRITE : FA_CREATE_NEW | FA_WRITE) != FR_OK)
        return fail("OPEN_ACK");
    if (f_size(&job) != q.used * 2U * SECT ||
        (q.used && (!read_sector(&job, 2U*q.used-1U, block) || crc(block) != u32(block+508) ||
                    u32(block+68) != q.last || memcmp(block+4, q.device, 64))) ||
        f_tell(&job) != f_size(&job)) {
        (void)f_close(&job);
        return fail("TAIL_CHANGED");
    }
    fr = f_write(&job, entry, SECT, &written);
    if (fr == FR_OK && written == SECT) fr = f_write(&job, entry, SECT, &written);
    if (fr == FR_OK && written == SECT) fr = f_sync(&job);
    if (f_close(&job) != FR_OK || fr != FR_OK || written != SECT) return fail("SYNC_ACK");
    if (f_open(&job, path, FA_READ) != FR_OK) return fail("REOPEN_ACK");
    good = f_size(&job) == (q.used+1U)*2U*SECT &&
           read_sector(&job, 2U*q.used, block) && !memcmp(block, entry, SECT) &&
           read_sector(&job, 2U*q.used+1U, block) && !memcmp(block, entry, SECT);
    if (f_close(&job) != FR_OK || !good) return fail("VERIFY_ACK");
    q.used++;
    return apply(addr);
}

int A2Store_Begin(const char *device_id)
{
    uint32_t part = 0, next;
    char path[24];
    FRESULT fr;
    memset(&q, 0, sizeof(q));
    if (!device_id || !device_id[0] || strlen(device_id) >= sizeof(q.device)) return fail("DEVICE");
    memcpy(q.device, device_id, strlen(device_id));
    fr = f_mkdir(JOURNAL);
    if (fr != FR_OK && fr != FR_EXIST) return fail("MKDIR_ACK");
    for (;;) {
        uint32_t i, rows;
        if (!next_part(JOURNAL, "AQ", part, &next)) return 0;
        if (!next) break;
        part = next;
        path_for(path, JOURNAL, "AQ", part);
        if (f_open(&job, path, FA_READ) != FR_OK) return fail("OPEN_ACK");
        rows = (f_size(&job) / SECT + 1U) / 2U;
        if (f_size(&job) > 2U*SECT*PER_FILE) { (void)f_close(&job); return fail("SIZE_ACK"); }
        for (i = 0; i < rows; ++i) {
            if (!read_pair(i)) { (void)f_close(&job); return fail("READ_ACK"); }
            if (!apply(part*PER_FILE+i)) { (void)f_close(&job); return 0; }
        }
        if (f_close(&job) != FR_OK) return fail("CLOSE_ACK");
    }
    q.part = part+1U;
    if (!q.last) {
        reset_entry();
        if (!append()) return 0;
    }
    q.ready = 1;
    return ok();
}

static int sample_ok(uint32_t part, uint32_t row)
{
    return !memcmp(block, "WSL1", 4) && u32(block+4) == part &&
           u32(block+8) == row && u32(block+508) == crc(block);
}
int A2Store_Seal(void)
{
    uint32_t file = q.source, start = q.row, next;
    char path[24];
    if (!q.ready) return 0;
    reset_entry();
    if (!file && !next_part(SAMPLES, "SL", 0, &file)) return 0;
    while (file) {
        uint32_t i, rows;
        path_for(path, SAMPLES, "SL", file);
        if (f_open(&src, path, FA_READ) != FR_OK) return fail("OPEN_LOG");
        rows = f_size(&src)/SECT;
        if (rows < start || rows > MAX_ROWS) { (void)f_close(&src); return fail("SIZE_LOG"); }
        for (i = start; i < rows; ++i) {
            uint8_t *ref;
            uint32_t invalid;
            if (!read_sector(&src, i, block)) { (void)f_close(&src); return fail("READ_LOG"); }
            if (!sample_ok(file, i)) {
                if (i+1U == rows) break;
                (void)f_close(&src);
                return fail("CRC_LOG");
            }
            if (q.count == CAP) { (void)f_close(&src); return reject("FULL"); }
            if (!entry[100]) memcpy(entry+84, block+12, 8);
            invalid = u16(block+36) || u16(block+30) > 1000U || u16(block+34) > 140U;
            ref = entry + OFFSET(entry[100]);
            put32(ref, file);
            put16(ref+4, i | (invalid << 15));
            put32(ref+6, u32(block+508));
            if (++entry[100] == 40U) {
                if (!append()) { (void)f_close(&src); return 0; }
                reset_entry();
            }
        }
        if (f_close(&src) != FR_OK) return fail("CLOSE_LOG");
        if (!next_part(SAMPLES, "SL", file, &next)) return 0;
        file = next;
        start = 0;
    }
    if (entry[100] && !append()) return 0;
    return ok();
}

static int load(uint32_t index)
{
    uint32_t addr;
    char path[24];
    int good;
    if (!q.ready) return 0;
    if (index >= q.count) return reject("RANGE");
    addr = q.pending[index];
    path_for(path, JOURNAL, "AQ", addr/PER_FILE);
    if (f_open(&job, path, FA_READ) != FR_OK) return fail("OPEN_ACK");
    good = read_pair(addr%PER_FILE) && u32(entry+68) == addr &&
           !memcmp(entry, "W2Q1", 4) &&
           !memcmp(entry+4, q.device, 64) && entry[100] && entry[100] <= 40U;
    if (f_close(&job) != FR_OK || !good) return fail("BAD_ITEM");
    return 1;
}
int A2Store_Get(uint32_t index, A2Batch *out)
{
    uint32_t i, current = 0;
    char path[24];
    if (!out) return reject("RANGE");
    if (!load(index)) return 0;
    memset(out, 0, sizeof(*out));
    snprintf(out->id, sizeof(out->id), "%08lx%08lx",
             (unsigned long)u32(entry+84), (unsigned long)u32(entry+88));
    out->mask = mask_of(entry);
    out->valid = entry[101];
    out->total = entry[100];
    for (i = 0; i < out->total; ++i) {
        const uint8_t *ref = entry + OFFSET(i);
        uint32_t file = u32(ref), row = u16(ref+4) & 0x7fffU;
        StationRecord *r = &out->rows[i];
        if (file != current) {
            if (current && f_close(&src) != FR_OK) return fail("CLOSE_LOG");
            path_for(path, SAMPLES, "SL", file);
            if (f_open(&src, path, FA_READ) != FR_OK) return fail("OPEN_LOG");
            current = file;
        }
        if (!read_sector(&src, row, block) || !sample_ok(file, row) ||
            u32(block+508) != u32(ref+6) || (!i && memcmp(entry+84, block+12, 8))) {
            (void)f_close(&src);
            return fail("ROW_CHANGED");
        }
        r->boot = u32(block+12); r->seq = u32(block+16);
        r->utc = u32(block+20); r->uptime_ms = u32(block+24);
        r->temp_x10 = (int16_t)u16(block+28); r->water_x10 = (uint16_t)u16(block+30);
        r->ec = (uint16_t)u16(block+32); r->ph_x10 = (uint16_t)u16(block+34);
        r->error = (uint16_t)u16(block+36);
    }
    if (f_close(&src) != FR_OK) return fail("CLOSE_LOG");
    return ok();
}

int A2Store_Ack(uint32_t index, uint64_t mask, uint32_t valid)
{
    uint64_t old;
    if (!load(index)) return 0;
    if ((mask >> entry[100]) || valid != valid_in(entry, mask)) return reject("BAD_ACK");
    old = mask_of(entry);
    mask |= old; /* A late or partial receipt cannot remove confirmed slots. */
    if (mask == old) return ok();
    put32(entry+76, index);
    put32(entry+80, q.pending[index]);
    put32(entry+92, (uint32_t)mask);
    put32(entry+96, (uint32_t)(mask >> 32));
    entry[101] = (uint8_t)valid_in(entry, mask);
    if (!append()) return 0;
    return ok();
}

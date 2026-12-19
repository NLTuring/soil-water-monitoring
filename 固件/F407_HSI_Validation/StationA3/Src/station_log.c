/* Keep a single WSL1 encoder, append path and CRC implementation across A2/A3.
 * Like a3_gps_air.c, this is the sole translation unit for the included driver. */
#include "a3_history.h"
#include "station_time.h"
#include "../../StationA2/Src/station_log.c"

static struct {
    uint32_t id, rows, back, until;
    int size_known;
} search;

/* A2 creates the station binding before the first W2LOG append. Losing the
 * entire acknowledgement directory must not silently regroup old short batches. */
int A3History_CheckBinding(void)
{
    FILINFO info;
    if (!previous) return 1;
    if (f_stat("0:/W2ACK/AQ000001.BIN", &info) != FR_OK ||
        (info.fattrib & AM_DIR) || info.fsize < BLOCK_BYTES) return failed("ACK MISSING");
    return 1; /* the normal A2 replay verifies CRC, station and chain */
}

int A3History_Ready(void) { return ready; }

void A3History_Cancel(void) { memset(&search, 0, sizeof(search)); }

void A3History_Start(uint32_t back, uint32_t before_utc)
{
    A3History_Cancel();
    skipped = 0;
    search.id = used ? part : previous;
    search.rows = used;
    search.size_known = used != 0U;
    search.back = back;
    search.until = before_utc;
}

static int stop_search(const char *reason)
{
    A3History_Cancel();
    if (reason) (void)failed(reason);
    return -1;
}

/* No open FIL survives this call. A new sample can be appended between steps
 * without shifting the cursor, including when a segment rolls over. */
int A3History_Step(StationRecord *out)
{
    char path[PATH_BYTES];
    StationRecord row;
    unsigned budget = 4U;
    int result = 0;
    if (!ready || !out) return stop_search("NOT_READY");
    if (!search.id) { status = "NO_DATA"; return -1; }
    name_for(path, search.id);
    if (f_open(&stream, path, FA_READ) != FR_OK) return stop_search("OPEN_HISTORY");
    if (!search.size_known) {
        search.rows = f_size(&stream) / BLOCK_BYTES;
        if (f_size(&stream) % BLOCK_BYTES) ++skipped;
        if (search.rows > PART_ROWS) { ++skipped; search.rows = PART_ROWS; }
        search.size_known = 1;
    }
    while (search.rows && budget--) {
        int ok = read_slot(search.id, --search.rows, &row);
        if (ok < 0) { result = -1; break; }
        if (!ok) { ++skipped; continue; }
        if (search.until && (!row.utc || row.utc > search.until)) continue;
        if (search.back) { --search.back; continue; }
        result = 1;
        break;
    }
    if (f_close(&stream) != FR_OK) return stop_search("CLOSE_HISTORY");
    if (result < 0) return stop_search("READ_HISTORY");
    if (result) { *out = row; A3History_Cancel(); status = "OK"; return 1; }
    if (!search.rows) {
        if (!predecessor(search.id, &search.id)) return stop_search(NULL);
        search.size_known = 0;
        if (!search.id) { status = "NO_DATA"; return -1; }
    }
    return 0;
}

/* Reuse the canonical local-time formatter (including leap years and limits).
 * 32 comparisons at most, only on an explicit search; never set the RTC. */
int A3History_Parse(const char *digits, uint32_t *utc)
{
    char text[20], target[20] = "0000-00-00 00:00:00";
    uint32_t lo = 978307200U - 28800U, hi = 4102444800U - 28800U;
    unsigned i;
    if (!digits || !utc || strlen(digits) != 14U) return 0;
    for (i = 0; target[i]; ++i) if (target[i] == '0') {
        if (*digits < '0' || *digits > '9') return 0;
        target[i] = *digits++;
    }
    while (lo < hi) {
        uint32_t mid = lo + (hi - lo) / 2U;
        int diff;
        StationTime_Format(mid, text);
        diff = strcmp(text, target);
        if (!diff) { *utc = mid; return 1; }
        if (diff < 0) lo = mid + 1U;
        else hi = mid;
    }
    return 0;
}

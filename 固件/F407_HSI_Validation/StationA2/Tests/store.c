/* Test the production A2 store, sample journal and FatFs in RAM only. */
#include "a2_store.h"
#include "log_ram.h"

#define DEV "ws_dev_demo"
#define ALL40 0xffffffffffULL
#define PARTIAL 0x7fffffff7fULL
static A2Batch batch;

static void begin(int fresh)
{
    attach_image(fresh);
    assert(StationLog_Begin());
    if (!A2Store_Begin(DEV)) {
        printf("begin failed: %s\n", A2Store_Error());
        assert(0);
    }
}

static void write_row(unsigned seq)
{
    StationRecord row = {0xab120007U, seq, 0, seq * 30000U, -123, 0, 1430, 69, 0};
    if (seq == 43) row.error = 2;
    if (seq == 44) row.water_x10 = 1001;
    if (seq == 45) row.ph_x10 = 141;
    assert(StationLog_Write(&row));
}

static void check(unsigned index, unsigned start, unsigned total, uint64_t mask, unsigned valid)
{
    unsigned i;
    char id[17];
    snprintf(id, sizeof(id), "ab120007%08x", start);
    assert(A2Store_Get(index, &batch));
    assert(!strcmp(batch.id, id) && batch.total == total);
    assert(batch.mask == mask && batch.valid == valid);
    for (i = 0; i < total; ++i) {
        StationRecord *r = &batch.rows[i];
        assert(r->boot == 0xab120007U && r->seq == start+i);
        assert(!r->utc && r->uptime_ms == (start+i)*30000U);
        assert(r->temp_x10 == -123 && r->ec == 1430);
    }
}

static void windows(void)
{
    unsigned i;
    begin(FRESH_32);
    assert(!A2Store_Count() && A2Store_Seal() && !A2Store_Get(0, &batch));
    for (i = 1; i <= 40; ++i) write_row(i);
    assert(!A2Store_Count() && A2Store_Seal() && A2Store_Count() == 1);
    check(0, 1, 40, 0, 0);
    assert(A2Store_Ack(0, PARTIAL, 38) && A2Store_Ack(0, 1, 1));
    assert(!A2Store_Ack(0, 1ULL << 40, 1) && !strcmp(A2Store_Error(), "BAD_ACK"));
    assert(!A2Store_Ack(0, 3, 1));
    check(0, 1, 40, PARTIAL, 38);
    for (i = 41; i <= 47; ++i) write_row(i);
    begin(REMOUNT);
    check(0, 1, 40, PARTIAL, 38);
    for (i = 48; i <= 124; ++i) write_row(i);
    assert(A2Store_Seal() && A2Store_Seal() && A2Store_Count() == 4);
    check(1, 41, 40, 0, 0);
    check(2, 81, 40, 0, 0);
    check(3, 121, 4, 0, 0);
    assert(A2Store_Ack(2, ALL40, 40) && A2Store_Count() == 3);
    assert(A2Store_Ack(1, ALL40, 37) && A2Store_Count() == 2);
    assert(A2Store_Ack(1, 9, 2));
    assert(A2Store_Ack(0, ALL40 ^ PARTIAL, 2));
    assert(!A2Store_Begin("other_device") && !strcmp(A2Store_Error(), "DEVICE"));
    begin(REMOUNT);
    assert(A2Store_Seal() && A2Store_Count() == 1);
    check(0, 121, 4, 9, 2);
    assert(A2Store_Ack(0, 15, 4));
    begin(REMOUNT);
    assert(A2Store_Seal() && !A2Store_Count());
    puts("PASS 38/40 missing bits, stale ACK, 84 rows across files, 37 valid/40 stored, station binding");
}

static void faults(void)
{
    FIL file;
    FILINFO info;
    UINT done;
    unsigned i;
    begin(FRESH_16);
    write_row(1);
    write_row(2);
    fail_sync = 1;
    assert(!A2Store_Seal() && !strcmp(A2Store_Error(), "SYNC_ACK"));
    begin(REMOUNT);
    assert(A2Store_Seal() && A2Store_Count() == 1);
    check(0, 1, 2, 0, 0);
    fail_sync = 1;
    assert(!A2Store_Ack(0, 2, 1));
    begin(REMOUNT);
    check(0, 1, 2, 2, 1);
    /* Simulate an incomplete trailing event before the next reboot. */
    assert(f_open(&file, "0:/W2ACK/AQ000002.BIN", FA_WRITE | FA_OPEN_APPEND) == FR_OK);
    assert(f_write(&file, "TORN", 4, &done) == FR_OK && done == 4);
    assert(f_close(&file) == FR_OK);
    begin(REMOUNT);
    check(0, 1, 2, 2, 1);
    write_row(3);
    assert(A2Store_Seal() && A2Store_Count() == 2);
    check(1, 3, 1, 0, 0);
    assert(f_stat("0:/W2ACK/AQ000002.BIN", &info) == FR_OK && info.fsize == 1028);
    /* Alter an already sealed sample in memory. Never send the new data. */
    for (i = 0; i < sizeof(image); i += 512) {
        if (!memcmp(image+i, "WSL1", 4)) { image[i+32] ^= 1; break; }
    }
    assert(i < sizeof(image) && !A2Store_Get(0, &batch));
    assert(!strcmp(A2Store_Error(), "ROW_CHANGED"));
    puts("PASS lost seal/ACK confirmation, torn suffix, changed source rejected");
}

static void copies(void)
{
    unsigned i, hits = 0;
    begin(FRESH_32);
    write_row(1);
    assert(A2Store_Seal());
    write_row(2);
    /* Damage one copy of the final seal. Its original total must survive. */
    for (i=0; i<sizeof(image); i+=512) {
        if (!memcmp(image+i, "W2Q1", 4) && image[i+100] == 1) {
            image[i+88] ^= 1;
            ++hits;
            break;
        }
    }
    assert(hits == 1);
    begin(REMOUNT);
    assert(A2Store_Seal() && A2Store_Count() == 2);
    check(0, 1, 1, 0, 0);
    check(1, 2, 1, 0, 0);
    for (i+=512; i<sizeof(image); i+=512) {
        if (!memcmp(image+i, "W2Q1", 4) && image[i+100] == 1) {
            image[i+88] ^= 1;
            ++hits;
            break;
        }
    }
    assert(hits == 2);
    attach_image(REMOUNT);
    assert(StationLog_Begin() && !A2Store_Begin(DEV));
    assert(!strcmp(A2Store_Error(), "READ_ACK"));
    puts("PASS damaged seal restored from twin, two bad copies stop replay");
}

static void capacity(void)
{
    unsigned i;
    begin(FRESH_32);
    for (i = 1; i <= 1024; ++i) { write_row(i); assert(A2Store_Seal()); }
    write_row(1025);
    assert(!A2Store_Seal() && !strcmp(A2Store_Error(), "FULL"));
    assert(A2Store_Count() == 1024);
    begin(REMOUNT);
    check(0, 1, 1, 0, 0);
    check(1023, 1024, 1, 0, 0);
    assert(A2Store_Ack(0, 1, 1));
    assert(A2Store_Seal() && A2Store_Count() == 1024);
    begin(REMOUNT);
    assert(A2Store_Seal() && A2Store_Count() == 1024);
    check(0, 2, 1, 0, 0);
    check(1023, 1025, 1, 0, 0);
    puts("PASS journal rollover, 1024 pending batches, FULL recovery and no unsealed row lost");
}

int main(void)
{
    setvbuf(stdout, NULL, _IONBF, 0);
    windows();
    faults();
    copies();
    capacity();
    return 0;
}

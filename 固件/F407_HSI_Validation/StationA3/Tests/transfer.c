/* In-memory FAT32 only. Use the camera's own index format and file reader,
 * the application's A3_Uploaded and W3STATE save/reload. No modem or board. */
#include "log_ram.h"
#include "a3_transfer.h"
#include "a3_link.h"
#include "a3_power.h"
#include "a3_schedule.h"
#include "station.h"
#include "a2_air.h"
#include "a3_gps.h"
#include "a2_upload.h"
#include "station_time.h"
#define A3_CAM_HOST
#include "../Src/a3_camera.c"

static uint32_t now, off;
static A3Photo offered;
static uint8_t block[168], original[FRAME_BYTES], received[FRAME_BYTES];
static unsigned updates;

uint32_t Board_Now(void) { return now; }
void Board_Print(const char *s) { (void)s; }
const char *A2Air_Device(void) { return "ram-fixture"; }
void A3Power_Init(void) { }
void A3Link_Init(uint32_t boot) { (void)boot; }
void A3Link_Dirty(void) { ++updates; }
void A3Station_Reschedule(int changed) { (void)changed; }
void A3Link_Complete(uint32_t id, int ok) { (void)id; (void)ok; assert(0); }
int A3GPS_Request(uint32_t id, uint32_t t) { (void)id; (void)t; assert(0); return 0; }
int A3GPS_Busy(void) { assert(0); return 0; }
int A3GPS_Result(void) { assert(0); return 0; }
int A3Station_CanSeal(void) { assert(0); return 0; }
void A2Upload_Request(void) { assert(0); }
uint32_t StationTime_Utc(void) { assert(0); return 0; }

static void mount_test(int mode)
{
    A3Transfer_Reset();
    attach_image(mode);
    A3_Init(123);
    A3_Mount(1);
    assert(A3_Writable() && !A3Cam_Busy());
    if (mode == FRESH_32) assert(f_mkdir(DIR_NAME) == FR_OK);
    updates = 0;
}

static A3Photo add(uint32_t id, unsigned size, int bad_crc)
{
    A3Photo p = {123, 0, 1797260230U, size, 0, id};
    FIL f;
    UINT n;
    char path[32];
    p.slot = (id - 1U) % 4U;
    assert(size && size <= sizeof(original));
    p.crc = crc(original, size) ^ (uint32_t)bad_crc;
    A3Cam_Path(&p, path);
    assert(f_open(&f, path, FA_WRITE | FA_CREATE_NEW) == FR_OK);
    assert(f_write(&f, original, size, &n) == FR_OK && n == size && f_close(&f) == FR_OK);
    assert(index_file(&p, 1) == 1);
    return p;
}

static int step(void)
{
    return A3Transfer_Step(now, A3_Current()->uploaded, &offered, &off, block, sizeof(block));
}

static int ack(uint32_t next)
{
    return A3Transfer_Ack(now, offered.id, offered.crc, next);
}

static unsigned offer(const A3Photo *p, uint32_t pos)
{
    int n;
    unsigned loops = 0;
    do { assert(++loops < 150U); n = step(); } while (!n);
    assert(n > 0 && n <= 168 && off == pos && same(&offered, p));
    assert((unsigned)n == (p->bytes - off > 168U ? 168U : p->bytes - off));
    assert(!memcmp(block, original + pos, n));
    assert(!ack(pos + n)); /* No Sent yet. */
    A3Transfer_Sent(now);
    assert(!step());
    return (unsigned)n;
}

static void complete(unsigned size)
{
    uint32_t pos = 0;
    A3Photo p;
    mount_test(FRESH_32);
    p = add(1, size, 0);
    assert(!step() && !strcmp(A3Transfer_Status(), "CHECK"));
    assert(!step()); /* Even one block must pass a separate preflight. */
    if (size > 1008U) assert(!strcmp(A3Transfer_Status(), "CHECK"));
    memset(received, 0, sizeof(received));
    while (pos < p.bytes) {
        unsigned n = offer(&p, pos);
        assert(!updates && !A3_Current()->uploaded);
        memcpy(received + pos, block, n);
        pos += n;
        now += 700;
        assert(ack(pos) == 1 && ack(pos) == 0);
    }
    assert(!memcmp(received, original, size) && crc(received, size) == p.crc);
    assert(updates == 1 && A3_Current()->uploaded == p.id);
    mount_test(REMOUNT);
    assert(A3_Current()->uploaded == p.id && !step());
    assert(A3Cam_History(0, &offered) && same(&offered, &p));
    assert(A3Cam_Read(&p, 0, received, size) && !memcmp(received, original, size));
}

static void resume(void)
{
    A3Photo p, q;
    mount_test(FRESH_32);
    p = add(1, 844, 0);
    q = add(3, 504, 0); /* Unpublished attempts can leave ID gaps. */
    assert(A3Transfer_Step(now, 0, &offered, &off, block, 167) == -1);
    assert(!step() && !step() && step() == 168 && !off);
    assert(step() == 168 && !off && !ack(168));
    A3Transfer_Sent(now);
    assert(!A3Transfer_Ack(now, q.id, p.crc, 168));
    assert(!A3Transfer_Ack(now, p.id, p.crc ^ 1U, 168));
    assert(!ack(0) && !ack(1) && !ack(167) && !ack(169) && !ack(845) && !ack(UINT32_MAX));
    assert(ack(168) == 1 && !ack(336));
    offer(&p, 168);
    assert(!ack(0) && !ack(168) && !ack(335) && !ack(504) && !ack(p.bytes));
    assert(ack(336) == 1);
    offer(&p, 336);
    A3Transfer_Reset(); /* Peer stored the third block, P lost. */
    assert(!ack(504) && !A3_Current()->uploaded);
    offer(&p, 0);
    assert(ack(504) == 1 && !updates);
    offer(&p, 504);
    assert(ack(672) == 1);
    offer(&p, 672);
    assert(ack(840) == 1);
    assert(offer(&p, 840) == 4);
    mount_test(REMOUNT); /* Peer finished, final P lost. */
    assert(!A3_Current()->uploaded && !ack(p.bytes));
    offer(&p, 0);
    assert(ack(p.bytes) == 1 && !updates && !A3_Current()->uploaded);
    assert(offer(&p, 840) == 4 && ack(p.bytes) == 1 && updates == 1);
    offer(&q, 0);
    assert(!A3Transfer_Ack(now, p.id, p.crc, p.bytes));
    assert(ack(q.bytes) == 1 && A3_Current()->uploaded == p.id);
    assert(offer(&q, 336) == 168 && ack(q.bytes) == 1 && updates == 2);
    mount_test(REMOUNT);
    assert(A3_Current()->uploaded == q.id && !step());
}

static void timeouts(void)
{
    A3Photo p;
    unsigned i;
    now = UINT32_MAX - 5000U;
    mount_test(FRESH_32);
    p = add(1, 169, 0);
    offer(&p, 0);
    for (i = 0; i < 8U; ++i) {
        now += 9999U;
        A3Transfer_Sent(now); /* A spurious Sent must not renew the deadline. */
        assert(!step());
        ++now;
        if (i % 2U) assert(!step());
        assert(!ack(168) && !strcmp(A3Transfer_Status(), "TIMEOUT"));
        now += (1000U << (i > 5U ? 5U : i)) - 1U;
        assert(!step() && !ack(168));
        ++now;
        offer(&p, 0);
    }
    assert(ack(168) == 1);
    offer(&p, 168);
    now += 10000U;
    assert(!ack(169));
    now += 1000U;
    offer(&p, 168);
    assert(ack(169) == 1 && updates == 1);
}

static void changed_index(void)
{
    A3Photo p, replacement;
    char path[32];
    unsigned i;
    mount_test(FRESH_32);
    p = add(1, 168, 0);
    offer(&p, 0);
    /* A second valid index for a different capture under the same ID.
     * Model a torn original index in RAM to make the fallback visible. */
    replacement = p;
    replacement.group++;
    name_for(path, p.id, "I00");
    assert(create_meta(path, &replacement));
    for (i = 0; i < sizeof(image); i += 512U)
        if (!memcmp(image + i, "W3P1", 4) && get32(image + i + 4) == p.group) break;
    assert(i < sizeof(image));
    image[i] ^= 1;
    assert(A3Cam_Next(0, &offered) && same(&offered, &replacement));
    assert(ack(168) == -1 && !updates && !A3_Current()->uploaded);
    assert(!strcmp(A3Transfer_Status(), "INDEX ERR"));
}

static void faults(void)
{
    A3Photo p, q;
    unsigned i;
    mount_test(FRESH_32);
    add(1, 1009, 1);
    add(2, 168, 0);
    assert(!step() && !step() && step() == -1 && !strcmp(A3Transfer_Status(), "CRC ERR"));
    now += 1000U;
    assert(!step() && step() == -1 && !A3_Current()->uploaded && !updates);
    mount_test(FRESH_32);
    p = add(1, 337, 0);
    q = add(2, 168, 0);
    assert(!step());
    fail_read = 1;
    assert(step() == -1 && !strcmp(A3Transfer_Status(), "READ ERR"));
    now += 1000U;
    offer(&p, 0);
    assert(ack(168) == 1);
    /* Flip exactly one byte in the in-memory image after the CRC scan. */
    for (i = 0; i < sizeof(image); i += 512U)
        if (!memcmp(image + i, original, p.bytes)) break;
    assert(i < sizeof(image));
    image[i + 180] ^= 1;
    assert(step() == -1 && !strcmp(A3Transfer_Status(), "CHANGED"));
    image[i + 180] ^= 1;
    now += 1000U;
    offer(&p, 0);
    assert(ack(336) == 1);
    offer(&p, 336);
    fail_read = 1; /* Next-ID revalidation fails before any state write. */
    assert(ack(337) == -1 && !A3_Current()->uploaded && !updates && !ack(337));
    now += 1000U;
    offer(&p, 336);
    assert(ack(337) == 1 && updates == 1 && A3_Current()->uploaded == p.id);
    mount_test(REMOUNT);
    assert(A3_Current()->uploaded == p.id);
    offer(&q, 0);
    fail_sync = 1;
    assert(ack(168) == -1 && !A3_Writable() && !updates && A3_Current()->uploaded == 1);
}

int main(void)
{
    unsigned i;
    for (i = 0; i < sizeof(original); ++i) original[i] = TF_Pattern(5381U, i);
    assert(crc((const uint8_t *)"123456789", 9) == 0xcbf43926U);
    complete(1); complete(168); complete(169); complete(1008); complete(1009);
    complete(110204); complete(FRAME_BYTES);
    puts("PASS full CRC, 168-byte boundaries, 110204/110528 bytes, FAT32 reload and original bytes");
    resume();
    puts("PASS wrong/stale P, unsent, resume, duplicate first/tail, lost final P, two photos");
    timeouts();
    puts("PASS wraparound, ACK expiry, bounded backoff, same-block retry");
    changed_index();
    faults();
    puts("PASS read error, corrupt CRC, changed block/index, commit retry and failed state sync");
    return 0;
}

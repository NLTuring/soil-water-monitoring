/* Experimental permit-only GNSS owner. Reuse the unmodified G2.1 parser,
 * clock, selection, JSON status and modem power state machine. Compile this
 * unit INSTEAD of gps_v1.c, a3_gps.c or gnss_g2.c. Main-loop only. */
#include "gps.h"
#include "a3_schedule.h"
#include "gnss_g2.h"
#include "usart.h"
#include "app_config.h"
#if !defined(A3_LAB_CONFIG_H) && !(defined(A3_R2_SITE) && defined(R2_PRIVATE_CONFIG))
#error Isolated public R2 fixture required
#endif
static void R2_CoreInit(uint32_t now);
static void R2_CoreTick(uint32_t now);
#define G2_Init R2_CoreInit
#define G2_Tick R2_CoreTick
#include "../../../Core/Src/gnss_g2.c"
#undef G2_Init
#undef G2_Tick

/* Shared implementation in store.c. Keep this unit independent of FatFs. */
extern void R2_Sha256(const void *data, unsigned bytes, uint8_t out[32]);

#define STRIDE 28U
#define OFFSET(i) (4U + STRIDE * (i))
#define RETRY_MS 10000U
typedef char CheckObsLayout[(sizeof(R2Obs) == 416U && G2_SLOT_COUNT == 12U) ? 1 : -1];
typedef char CheckGpsReceipt[(sizeof("sample_saved:" CLOUD_DEVICE_ID ":ffffffff-1:12")
                             <= AIR780_MQTT_DOWNLINK_MAX) ? 1 : -1];

static int zeros(const void *bytes, unsigned count)
{
    const uint8_t *p = (const uint8_t *)bytes;
    while (count--) if (*p++) return 0;
    return 1;
}

static void pack32(uint8_t *p, uint32_t v)
{
    unsigned i;
    for (i = 0; i < 4; ++i) p[i] = (uint8_t)(v >> (8U * i));
}

static int32_t signed32(const uint8_t *p)
{
    uint32_t v = p[0] | ((uint32_t)p[1] << 8) |
        ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
    return v <= INT32_MAX ? (int32_t)v : -1 - (int32_t)~v;
}

/* The only retained sample representation is the lossless A3O1 record.
 * Never copy a stale Fix tail into a no_fix slot. */
static void pack_fix(uint8_t *p, const Fix *f)
{
    p[2] = R2_OBS_FIX;
    memcpy(p + 3, f->utc, 14);
    pack32(p + 17, (uint32_t)f->lat);
    pack32(p + 21, (uint32_t)f->lon);
    p[25] = (uint8_t)f->hdop;
    p[26] = (uint8_t)(f->hdop >> 8);
    p[27] = f->sats;
}

static void unpack_fix(const uint8_t *p, Fix *f)
{
    memset(f, 0, sizeof(*f));
    if (p[2] != R2_OBS_FIX) return;
    memcpy(f->utc, p + 3, 14);
    f->lat = signed32(p + 17);
    f->lon = signed32(p + 21);
    f->hdop = (uint16_t)(p[25] | (p[26] << 8));
    f->sats = p[27];
}

static int valid_fix(const uint8_t *p)
{
    char utc[15];
    Field text;
    Fix f;
    unpack_fix(p, &f);
    text.p = f.utc;
    text.n = 14;
    return Utc(text, utc) && f.lat >= -90000000 && f.lat <= 90000000 &&
        f.lon >= -180000000 && f.lon <= 180000000 &&
        f.hdop >= 1 && f.hdop <= 9990 && f.sats >= 4 && f.sats <= 99;
}

/* Recheck a restored terminal with the *same* G2.1 geometry (including
 * longitude wrap and ties). FinishWindow is synchronous. Save and restore
 * every core field it touches, even when validating a different snapshot. */
static int representative(const uint8_t *raw)
{
    Fix before[G2_SLOT_COUNT];
    unsigned count = closed, best = best_index, phase = result, cmd = action, i;
    int ok;
    memcpy(before, slots, sizeof(before));
    for (i = 0; i < G2_SLOT_COUNT; ++i)
        unpack_fix(raw + OFFSET(i), &slots[i]);
    closed = G2_SLOT_COUNT;
    FinishWindow();
    ok = result == FIX && !memcmp(raw + OFFSET(best_index) + 2,
                                  raw + OFFSET(G2_SLOT_COUNT) + 2, STRIDE - 2U);
    memcpy(slots, before, sizeof(before));
    closed = count;
    best_index = best;
    result = phase;
    action = cmd;
    return ok;
}

void R2_ObsInit(R2Obs *o, uint32_t local, uint32_t n, uint32_t cmd)
{
    unsigned i;
    memset(o, 0, sizeof(*o));
    o->local = local;
    o->n = n;
    o->cmd = cmd;
    memcpy(o->raw, "A3O1", 4);
    for (i = 0; i < G2_SLOT_COUNT; ++i) {
        o->raw[OFFSET(i)] = (uint8_t)(i + 1);
        o->raw[OFFSET(i) + 1] = (uint8_t)(10U * (i + 1));
    }
}

int R2_ObsValid(const R2Obs *o)
{
    const uint8_t *last = NULL, *end;
    unsigned i, fixes = 0;
    uint8_t check[32];
    if (!o) return 0;
    if (!o->local) return zeros(o, sizeof(*o));
    if (o->local == UINT32_MAX || !o->n || o->reserved ||
        o->closed > G2_SLOT_COUNT || memcmp(o->raw, "A3O1", 4)) return 0;
    for (i = 0; i < G2_SLOT_COUNT; ++i) {
        const uint8_t *p = o->raw + OFFSET(i);
        if (p[0] != i + 1 || p[1] != 10U * (i + 1)) return 0;
        if (i >= o->closed) {
            if (!zeros(p + 2, 26)) return 0;
        } else if (p[2] == R2_OBS_FIX) {
            if (!valid_fix(p) || (last && memcmp(last, p + 3, 14) >= 0)) return 0;
            last = p + 3;
            ++fixes;
        } else if (p[2] != 1 || !zeros(p + 3, 25)) return 0;
    }
    end = o->raw + OFFSET(G2_SLOT_COUNT);
    if (!o->tag) return !o->ack && zeros(end, STRIDE) && zeros(o->digest, 32);
    if (end[0] || end[1] || end[2] != o->tag || o->ack > o->closed + 1U) return 0;
    if (o->tag == R2_OBS_FIX) {
        if (o->closed != G2_SLOT_COUNT || fixes < MIN_FIXES || !representative(o->raw)) return 0;
    } else {
        if (!zeros(end + 3, 25)) return 0;
        if (o->tag == R2_OBS_SHORT) {
            if (o->closed != G2_SLOT_COUNT || fixes >= MIN_FIXES) return 0;
        } else if (o->closed || (o->tag != R2_OBS_TIMEOUT && o->tag != R2_OBS_ERROR)) return 0;
    }
    R2_Sha256(o->raw, sizeof(o->raw), check);
    return !memcmp(check, o->digest, sizeof(check));
}

int R2_ObsStep(const R2Obs *prev, const R2Obs *next)
{
    if (!R2_ObsValid(prev) || !prev->local || !R2_ObsValid(next) ||
        next->local != prev->local || next->n != prev->n || next->cmd != prev->cmd) return 0;
    if (prev->tag) return next->ack == prev->ack + 1U &&
        !memcmp(prev->raw, next->raw, sizeof(prev->raw));
    /* The terminal is a separate commit. A cut after the twelfth slot
     * without that commit remains INTERRUPTED, never a recomputed fix. */
    return next->closed == prev->closed + (next->tag ? 0U : 1U) && !next->ack &&
        !memcmp(prev->raw, next->raw, OFFSET(prev->closed));
}

static struct {
    uint32_t local, n, cmd;
    unsigned active;
    char high_water[15];
    Fix retained;
    struct {
        uint32_t local, n, cmd, sent_at;
        uint8_t digest[32], ack, sent, confirmed;
        char text[AIR780_MQTT_PAYLOAD_MAX + 1U];
        char expected[AIR780_MQTT_DOWNLINK_MAX];
    } tx;
} gps;

void G2_Init(uint32_t now)
{
    memset(&gps, 0, sizeof(gps));
    R2_CoreInit(now);
    result = TIMEOUT;
    action = G2_NONE; /* no acquisition at boot or from retained intent */
}

void R2_GPSDetach(void)
{
    memset(&gps.tx, 0, sizeof(gps.tx));
    if (gps.active) {
        gps.active = 0;
        memcpy(gps.high_water, previous_utc, sizeof(gps.high_water));
        /* No G2.1 terminal is invented for a power loss or storage error.
         * If the MCU is still running, use the normal bounded OFF path. */
        result = TIMEOUT;
        saved = 1;
        action = G2_DISABLE_URC;
    }
}

int A3GPS_Request(uint32_t task_id, uint32_t now)
{
    (void)task_id;
    (void)now;
    return -1; /* legacy local IDs are never permits */
}

int R2_GPSStart(uint32_t n, uint32_t now)
{
    const R2Obs *o = R2_CurrentObs();
    if (!n || !o || o->n != n || o->tag || o->closed || !R2_ObsValid(o) ||
        g_air_uart_init_status != (uint32_t)HAL_OK) return -1;
    if (gps.n == n) return 2;
    if (gps.active || action != G2_NONE) return 0;
    if (R2_SpendStart(n) != 1) return -1;
    gps.active = 1;
    gps.local = o->local;
    gps.n = o->n;
    gps.cmd = o->cmd;
    R2_CoreInit(now);
    memcpy(previous_utc, gps.high_water, sizeof(previous_utc));
    return 1;
}

static int save(const R2Obs *next)
{
    const R2Obs *readback;
    if (!R2_SaveObs(next)) return 0;
    readback = R2_CurrentObs();
    return readback && !memcmp(readback, next, sizeof(*next));
}

static void commit_ack(void);

void A3GPS_Tick(uint32_t now)
{
    R2Obs next;
    const R2Obs *o;
    uint8_t *end;
    if (!gps.active) {
        if (gps.tx.confirmed) commit_ack();
        return;
    }
    /* Air polls even during probe RX. Always advance the G2 clock first:
     * immutable closed slots stay in RAM until storage has headroom. */
    R2_CoreTick(now);
    o = R2_CurrentObs();
    if (!o || o->tag || gps.local != o->local || gps.n != o->n ||
        gps.cmd != o->cmd || o->closed > closed) {
        R2_GPSDetach();
        return;
    }
    if (o->closed == closed && (result == SEARCHING || result == WINDOW)) return;
    next = *o;
    if (next.closed < closed) {
        uint8_t *p = next.raw + OFFSET(next.closed);
        const Fix *f = &slots[next.closed];
        if (*f->utc) pack_fix(p, f);
        else p[2] = 1; /* actually elapsed, closed no_fix */
        ++next.closed;
        if (!A3Station_CanSeal()) return;
        if (!save(&next)) { R2_GPSDetach(); return; }
        if (next.closed < closed) return; /* catch up one slot per poll */
    }
    if (result == SEARCHING || result == WINDOW) return;
    if (!A3Station_CanSeal()) return; /* slot twelve may have used the budget */
    end = next.raw + OFFSET(G2_SLOT_COUNT);
    if (result == FIX) pack_fix(end, &slots[best_index]);
    else if (result == INSUFFICIENT) end[2] = R2_OBS_SHORT;
    else if (result == TIMEOUT) end[2] = R2_OBS_TIMEOUT;
    else if (result == GNSS_ERROR) end[2] = R2_OBS_ERROR;
    else { R2_GPSDetach(); return; }
    next.tag = end[2];
    R2_Sha256(next.raw, sizeof(next.raw), next.digest);
    if (!A3Station_CanSeal()) return;
    if (!save(&next)) { R2_GPSDetach(); return; }
    if (result == FIX) gps.retained = slots[best_index];
    memcpy(gps.high_water, previous_utc, sizeof(gps.high_water));
    gps.active = 0;
    /* Durable local result permits powering down independently of delivery.
     * Do not depend on the legacy boot-scoped JSON cache for replay. */
    saved = 1;
    action = G2_DISABLE_URC;
}

void G2_Tick(uint32_t now) { A3GPS_Tick(now); }

static int pending(const R2Obs *o)
{
    return o && o->tag && o->ack <= o->closed;
}

unsigned V1GPS_Progress(void)
{
    const R2Obs *o = R2_CurrentObs();
    return o ? o->closed : 0;
}

uint32_t A3GPS_Task(void)
{
    const R2Obs *o = R2_CurrentObs();
    return o ? o->n : 0;
}

unsigned A3GPS_Pending(void) { return gps.active || pending(R2_CurrentObs()); }
int A3GPS_Busy(void) { return action != G2_NONE || A3GPS_Pending(); }
int A3GPS_OffAlarm(void) { return G2_OffAlarm() ? 1 : 0; }

int A3GPS_Result(void)
{
    const R2Obs *o = R2_CurrentObs();
    if (!o || !o->tag) return 0;
    return o->tag == R2_OBS_FIX ? 1 : -1;
}

const char *A3GPS_State(void)
{
    const R2Obs *o = R2_CurrentObs();
    if (g_air_uart_init_status != (uint32_t)HAL_OK) return "NO UART";
    if (gps.active) return result == WINDOW ? "SAMPLING" : "SEARCH";
    if (G2_OffAlarm()) return "OFF WARN";
    if (!o || !o->n) return "IDLE";
    switch (o->tag) {
    case R2_OBS_FIX: return "FIX";
    case R2_OBS_TIMEOUT: return "TIMEOUT";
    case R2_OBS_ERROR: return "AIR ERR";
    case R2_OBS_SHORT: return "NO FIX";
    default: return "INTERRUPTED";
    }
}

int A3GPS_Fix(int32_t *lat_e6, int32_t *lon_e6)
{
    const R2Obs *o = R2_CurrentObs();
    if (!lat_e6 || !lon_e6) return 0;
    if (o && o->tag == R2_OBS_FIX && R2_ObsValid(o))
        unpack_fix(o->raw + OFFSET(G2_SLOT_COUNT), &gps.retained);
    if (!*gps.retained.utc) return 0;
    *lat_e6 = gps.retained.lat;
    *lon_e6 = gps.retained.lon;
    return 1;
}

/* Rebuild G2.1 from durable integer/ASCII fields, never from the latest
 * position or device clock. The final is an independent stored record. */
static int prepare(const R2Obs *o)
{
    unsigned index = o->ack + 1U;
    int sample = o->ack < o->closed;
    const uint8_t *p = o->raw + OFFSET(sample ? o->ack : G2_SLOT_COUNT);
    const char *reason = NULL;
    char *text = gps.tx.text;
    Fix f;
    int n, k;
    if (sample) {
        n = snprintf(text, sizeof(gps.tx.text),
            "{\"v\":1,\"type\":\"location_sample\",\"device_id\":\"" CLOUD_DEVICE_ID
            "\",\"event_id\":\"%08lx-1\",\"index\":%u,\"elapsed_s\":%u,",
            (unsigned long)o->n, index, index * 10U);
        k = snprintf(gps.tx.expected, sizeof(gps.tx.expected),
            "sample_saved:" CLOUD_DEVICE_ID ":%08lx-1:%u", (unsigned long)o->n, index);
    } else {
        n = snprintf(text, sizeof(gps.tx.text),
            "{\"v\":1,\"type\":\"location\",\"device_id\":\"" CLOUD_DEVICE_ID
            "\",\"event_id\":\"%08lx-1\",", (unsigned long)o->n);
        k = snprintf(gps.tx.expected, sizeof(gps.tx.expected),
            "saved:" CLOUD_DEVICE_ID ":%08lx-1", (unsigned long)o->n);
        if (o->tag == R2_OBS_TIMEOUT) reason = "timeout";
        if (o->tag == R2_OBS_ERROR) reason = "gnss_error";
        if (o->tag == R2_OBS_SHORT) reason = "insufficient_samples";
    }
    unpack_fix(p, &f);
    if (n <= 0 || (size_t)n >= sizeof(gps.tx.text) ||
        k <= 0 || (size_t)k >= sizeof(gps.tx.expected) ||
        !Status(text + n, sizeof(gps.tx.text) - (size_t)n, *f.utc ? &f : NULL, reason)) return 0;
    gps.tx.n = o->n;
    gps.tx.cmd = o->cmd;
    gps.tx.local = o->local;
    gps.tx.ack = o->ack;
    memcpy(gps.tx.digest, o->digest, 32);
    return 1;
}

static int same_offer(const R2Obs *o)
{
    return pending(o) && *gps.tx.text && o->local == gps.tx.local &&
        o->cmd == gps.tx.cmd && o->n == gps.tx.n && o->ack == gps.tx.ack &&
        !memcmp(o->digest, gps.tx.digest, 32);
}

const char *A3GPS_Next(uint32_t now)
{
    const R2Obs *o = R2_CurrentObs();
    if (*gps.tx.text && !same_offer(o)) memset(&gps.tx, 0, sizeof(gps.tx));
    if (!pending(o) || gps.tx.confirmed || (gps.tx.sent && now - gps.tx.sent_at < RETRY_MS)) return NULL;
    if (!R2_ObsValid(o) || (!*gps.tx.text && !prepare(o))) {
        memset(&gps.tx, 0, sizeof(gps.tx));
        return NULL;
    }
    return gps.tx.text;
}

void A3GPS_Sent(uint32_t now)
{
    if (!same_offer(R2_CurrentObs())) return;
    gps.tx.sent_at = now;
    gps.tx.sent = 1;
}

static void commit_ack(void)
{
    const R2Obs *o = R2_CurrentObs();
    R2Obs next;
    if (!same_offer(o)) { memset(&gps.tx, 0, sizeof(gps.tx)); return; }
    if (!A3Station_CanSeal()) return;
    if (!R2_ObsValid(o)) { memset(&gps.tx, 0, sizeof(gps.tx)); return; }
    next = *o;
    ++next.ack;
    if (!A3Station_CanSeal()) return;
    /* No volatile cursor. Re-read the committed cursor on the next offer.
     * Even after failure a late ACK cannot be applied to a new offer. */
    memset(&gps.tx, 0, sizeof(gps.tx));
    (void)save(&next);
}

int A3GPS_Ack(const char *msg)
{
    if (!msg || (strncmp(msg, "sample_saved:", 13) && strncmp(msg, "saved:", 6))) return 0;
    if (!gps.tx.sent || strcmp(msg, gps.tx.expected)) return 1;
    gps.tx.confirmed = 1; /* detach/reset discards a deferred ACK, never its record */
    commit_ack();
    return 1;
}

/* Bridge candidate only. r1 keeps its original link and production contract.
 * Never pair the public fixture codec with a deployed station. */
#if !defined(A3_BRIDGE_LAB) || !defined(A3_FIXTURE)
#error R2 requires an isolated Bridge lab build
#endif
#include "a3_link.h"
#include "a3_codec.h"
#include "a3_gps.h"
#include "a3_power.h"
#include "a3_schedule.h"
#include "a3_transfer.h"
#include "a2_air.h"
#include "station.h"
#include "station_time.h"
#include <stdio.h>
#include <string.h>

#define STATUS_MS 60000U
#define REPLY_MS 10000U
#define CHUNK_BYTES 168U

enum Report { NONE, GPS, STATUS, PHOTO };
enum Result { IDLE, ACCEPTED, DONE, FAILED, BUSY, CONFLICT, INVALID, INTERRUPTED };
static struct {
    uint32_t boot, session, up, down, request, task, version, sent_at;
    uint32_t group, revision;
    uint8_t salt[16], captured, op, result;
    int enabled, announced, dirty, waiting, synced, conflict;
    enum Report offer;
    char text[21], wire[321];
} link;

void A3Link_Init(uint32_t boot)
{
    memset(&link, 0, sizeof(link));
    link.boot = boot;
    A3Transfer_Reset();
}

void A3Link_Start(uint32_t session)
{
    /* A fresh salt retires the old Bridge session, including delayed P/K.
     * Already admitted photo jobs continue from W3STATE. Their old request
     * is interrupted at the bridge, never acknowledged under a new salt. */
    uint32_t boot = link.boot;
    A3Link_Init(boot);
    link.session = session;
    if (!session || strcmp(A2Air_Device(), "ws_dev_demo")) return;
    if (!Board_Salt(link.salt)) return;
    link.enabled = link.dirty = 1;
}

void A3Link_Dirty(void)
{
    link.dirty = 1;
    if (link.revision != A3_Config()->version) {
        link.synced = link.waiting = 0;
        link.revision = A3_Config()->version;
    }
}

const char *A3_Sync(void)
{
    const char *state;
    if (!A3_Writable()) return A3State_Error() ? A3State_Error() : "NO TF";
    if (!link.session) return "LOCAL OFFLINE";
    if (!link.enabled) return "BRIDGE OFF";
    state = link.conflict ? "CONFLICT" : !link.synced ? "PENDING" : "SYNCED";
    snprintf(link.text, sizeof(link.text), "%s V%lu", state, (unsigned long)A3_Config()->version);
    return link.text;
}

static int encode(const uint8_t *bytes, unsigned n)
{
    /* Reserve counters even when the Air driver is busy. Never encrypt
     * changed data with a previously offered nonce. */
    if (link.up == UINT32_MAX) { link.enabled = 0; return 0; }
    return A3_Encode(link.salt, ++link.up, bytes, n, link.wire);
}

static void fields(uint8_t *bytes)
{
    const A3State *s = A3_Current();
    uint32_t group = link.group;
    uint8_t captured = link.captured;
    unsigned i;
    memset(bytes, 0, 47);
    bytes[0] = 'S';
    A3_Put32(bytes+1, StationTime_Utc());
    A3_Put32(bytes+5, link.boot);
    A3_Pack(bytes+9, &s->cfg);
    A3_Put32(bytes+29, link.request);
    bytes[33] = link.result;
    if (!group && s->queued) group = s->jobs[0].id;
    for (i=0; i<s->queued; ++i)
        if (s->jobs[i].id == group) captured = s->jobs[i].slot;
    A3_Put32(bytes+34, group);
    bytes[38] = captured;
    A3_Put32(bytes+39, link.op == 'L' ? link.task : A3GPS_Task());
    A3_Put16(bytes+43, A3Power_MV());
    A3_Put16(bytes+45, (uint16_t)A3Power_MA());
}

int A3Link_Snapshot(const uint8_t salt[16], uint32_t seq, char out[321])
{
    uint8_t bytes[47];
    if (!salt || !out || !A3State_Valid(A3_Config())) return 0;
    fields(bytes);
    return A3_Encode(salt, seq, bytes, sizeof(bytes), out);
}

static const char *photo_frame(uint32_t now)
{
    uint8_t b[26U + CHUNK_BYTES];
    A3Photo p;
    uint32_t off;
    int n;
    if (A3Cam_Busy() || A3_Current()->queued) return NULL;
    n = A3Transfer_Step(now, A3_Current()->uploaded, &p, &off, b+26, CHUNK_BYTES);
    if (n <= 0) return NULL;
    b[0] = 'J';
    A3_Put32(b+1, p.id);
    A3_Put32(b+5, p.group);
    b[9] = (uint8_t)p.slot;
    A3_Put32(b+10, p.utc);
    A3_Put32(b+14, p.bytes);
    A3_Put32(b+18, p.crc);
    A3_Put32(b+22, off);
    if (!encode(b, 26U + (unsigned)n)) return NULL;
    link.offer = PHOTO;
    return link.wire;
}

const char *A3Link_Next(uint32_t now)
{
    const char *gps;
    uint8_t b[47];
    link.offer = NONE;
    if (!link.session) return NULL;
    gps = A3GPS_Next(now);
    if (gps) { link.offer = GPS; return gps; }
    if (!link.enabled || !A3_Writable() || !A3Station_CanSeal()) return NULL;
    if (link.dirty || now-link.sent_at >= (link.waiting ? REPLY_MS : STATUS_MS)) {
        fields(b);
        if (!encode(b, sizeof(b))) return NULL;
        link.offer = STATUS;
        return link.wire;
    }
    if (!link.synced || link.waiting) return NULL;
    return photo_frame(now);
}

void A3Link_Sent(uint32_t now)
{
    if (link.offer == GPS) A3GPS_Sent(now);
    if (link.offer == PHOTO) A3Transfer_Sent(now);
    if (link.offer == STATUS) {
        link.announced = 1;
        link.sent_at = now;
        link.waiting = 1;
        link.dirty = 0;
        link.version = A3_Config()->version;
    }
    link.offer = NONE;
}

static unsigned configure(const uint8_t *body)
{
    A3Config cfg;
    uint8_t canonical[20];
    const A3Config *local = A3_Config();
    A3_Unpack(&cfg, body);
    if (!A3State_Valid(&cfg) || cfg.version == UINT32_MAX) return INVALID;
    A3_Pack(canonical, &cfg);
    if (memcmp(canonical, body, sizeof(canonical))) return INVALID;
    if (local->version != cfg.version) { link.conflict = 1; return CONFLICT; }
    cfg.brightness = local->brightness;
    cfg.dark_s = local->dark_s;
    if (!A3_Apply(&cfg)) return FAILED;
    link.conflict = 0;
    return DONE;
}

static unsigned command(const uint8_t *b, unsigned n)
{
    uint32_t utc = StationTime_Utc();
    uint32_t id = A3_Current()->nextId;
    if (!utc || A3_Get32(b+1) <= utc) return INVALID;
    if (!A3_Writable() || !A3Station_CanSeal()) return BUSY;
    if (b[0] == 'C') return n == 25 ? configure(b+5) : INVALID;
    if (n != 5) return INVALID;
    if (b[0] == 'L') {
        if (A3GPS_Busy()) return BUSY;
        if (A3_Locate() != 1) return FAILED;
    } else if (b[0] == '1' || b[0] == '4') {
        if (A3_Current()->queued >= A3_JOBS) return BUSY;
        if (A3_Shoot(b[0]-'0') != 1) return FAILED;
        link.group = id;
    } else return INVALID;
    link.task = id;
    return ACCEPTED;
}

void A3Link_Input(const char *msg)
{
    uint8_t b[25];
    uint32_t seq, expiry, now;
    int n;
    if (!link.enabled || !link.session || !link.up || !msg) return;
    n = A3_Decode(link.salt, msg, &seq, b);
    if (n < 5) return;
    if (seq <= link.down) {
        /* A lost status can cause the bridge to repeat the same command. */
        if (seq == link.request) link.dirty = 1;
        return;
    }
    expiry = A3_Get32(b+1);
    now = Board_Now();
    if (b[0]=='K' || b[0]=='P') {
        if (expiry && (!StationTime_Utc() || expiry <= StationTime_Utc())) return;
        if (b[0]=='K') {
            if (n != 9 || !link.waiting || now-link.sent_at >= REPLY_MS ||
                A3_Get32(b+5) != link.version || link.version != A3_Config()->version) return;
            link.synced = 1;
            link.waiting = 0;
        } else {
            if (n != 17 || !link.synced || !A3_Writable() || A3Cam_Busy() || !A3Station_CanSeal()) return;
            (void)A3Transfer_Ack(now, A3_Get32(b+5), A3_Get32(b+9), A3_Get32(b+13));
        }
        link.down = seq;
        return;
    }
    /* The first S may receive an authenticated pending command instead of K.
     * Only one command may be outstanding per station in this protocol. */
    if (!link.announced) return;
    if (link.result == ACCEPTED) { link.dirty = 1; return; }
    link.down = link.request = seq;
    link.task = link.group = link.captured = 0;
    link.op = b[0];
    link.result = (uint8_t)command(b, (unsigned)n);
    link.dirty = 1;
}

void A3Link_Complete(uint32_t task, int success)
{
    if (link.result == ACCEPTED && task == link.task) {
        link.result = success ? DONE : FAILED;
        if (success && link.group) link.captured = (uint8_t)(link.op-'0');
    }
    link.dirty = 1;
}

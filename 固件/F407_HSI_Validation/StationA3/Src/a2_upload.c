/* A3. The RTC stamps measurements only. Scheduling, timeouts and pacing
 * use the wrap-safe HAL tick. Never mutate a batch while waiting on LTE. */
#include "station.h"
#include "a2_air.h"
#include "a2_store.h"
#include "a2_wire.h"
#include "a2_upload.h"
#include <stdio.h>
#include <string.h>

#include "a3_schedule.h"
#include "a3_app.h"
#include "a3_link.h"
#include "a3_gps.h"
#define GAP 700U             /* at most 86 application publishes / minute */
#define REPLY_MS 10000U
#define UL(x) ((unsigned long)(x))
enum Stage { CAP, PICK, ASK, SEND };
static struct {
    A2Batch b;
    uint32_t session, boundary, next, pace, limit, index, cap_delay, display;
    uint32_t complete, poor, ignored, timeout, window, open_rows;
    int auxiliary, yield_soil;
    unsigned slot, queries, rounds;
    enum Stage stage;
    int seal, full, tx, waiting, capable, preflight;
    char line[2][32], last[21], wire[321];
} u;

static int due(uint32_t now, uint32_t t) { return now - t < 0x80000000U; }
static const char *phase(void)
{
    if (!u.session) return A2Air_State();
    if (!u.capable) return u.cap_delay > 15000U && !u.waiting && !u.tx ? "NO CAP" : "CAP?";
    if (u.stage == ASK) return "QUERY";
    if (u.stage == SEND) return "SEND";
    return "S1 READY";
}

static void show(uint32_t now, int mounted)
{
    char text[32];
    unsigned i;
    if (!due(now, u.display)) return;
    u.display = now + 400U;
    for (i = 0; i < 2U; i++) {
        if (!i) {
            if (!mounted) snprintf(text, sizeof(text), "NET %s NO TF", phase());
            else if (u.full) snprintf(text, sizeof(text), "Q%lu OPEN +", UL(A2Store_Count()));
            else snprintf(text, sizeof(text), "%s Q%lu O%lu", phase(), UL(A2Store_Count()), UL(u.open_rows));
        } else if (u.full) snprintf(text, sizeof(text), "QUEUE FULL");
        else if (u.stage == SEND && u.slot < u.b.total)
            snprintf(text, sizeof(text), "TX %u/%lu", u.slot + 1U, UL(u.b.total));
        else snprintf(text, sizeof(text), "%s", u.last);
        if (strcmp(u.line[i], text)) {
            memcpy(u.line[i], text, strlen(text) + 1U);
            Board_Line(10U + i, text, i ? (u.full || !strncmp(text, "LOW", 3)) : !u.capable);
        }
    }
}

void A2Upload_Status(void)
{
    char text[190];
    snprintf(text, sizeof(text),
        "[A3] air=%s stage=%s pending=%lu open=%lu last=%s done=%lu low_quality=%lu ignored=%lu timeouts=%lu store=%s\r\n",
        A2Air_State(), phase(), UL(A2Store_Count()), UL(A3Upload_Unsealed()), u.last, UL(u.complete), UL(u.poor),
        UL(u.ignored), UL(u.timeout), A2Store_Error());
    Board_Print(text);
}

static void reset_link(uint32_t now, uint32_t session)
{
    u.stage = CAP;
    u.session = session;
    if (due(now, u.pace)) u.pace = now;
    u.next = now;
    u.cap_delay = 15000U;
    u.capable = u.tx = u.waiting = u.auxiliary = u.yield_soil = 0;
    A3Link_Start(session);
    u.queries = 0;
    u.display = now;
}

void A3Upload_Window(uint32_t now, uint16_t minutes)
{
    u.window = (uint32_t)minutes * 60000U;
    u.boundary = now + u.window;
}

void A3Upload_Appended(void) { ++u.open_rows; }
uint32_t A3Upload_Unsealed(void) { return u.full ? UINT32_MAX : u.open_rows; }

void A2Upload_Init(uint32_t now)
{
    memset(&u, 0, sizeof(u));
    A3Upload_Window(now, A3_Config()->upload_min);
    u.pace = now;
    memcpy(u.last, "ACK --", sizeof("ACK --"));
    reset_link(now, 0);
    if (!A2Air_Init()) Board_Print("[A3] UART4 unavailable, local logging continues\r\n");
}

static int seal(void)
{
    char msg[64];
    u.seal = u.full = 0;
    if (!A2Store_Seal()) {
        if (strcmp(A2Store_Error(), "FULL")) return 0;
        u.full = 1;
    } else u.open_rows = 0;
    snprintf(msg, sizeof(msg), "[SEAL] pending=%lu full=%d\r\n", UL(A2Store_Count()), u.full);
    Board_Print(msg);
    return 1;
}

static void check_window(uint32_t now)
{
    if (!due(now, u.boundary)) return;
    u.boundary += ((now - u.boundary) / u.window + 1U) * u.window;
    u.seal = 1;
}

/* The boundary can fall in the probe guard. Do not place a new-window row
 * in the old batch, or seal an old-window row early because RX was slow. */
int A3Upload_BeforeAppend(uint32_t sample_tick)
{
    check_window(sample_tick);
    return !u.seal || seal();
}

int A2Upload_Mount(void)
{
    /* Invalidate in-flight references even if the same card was reinserted.
     * A pending UART result is drained before any new request is accepted. */
    u.index = 0;
    reset_link(Board_Now(), 0);
    return A2Store_Begin(A2Air_Device()) && seal();
}

void A2Upload_Request(void) { u.seal = 1; }

/* Missing data and missing replies have different remedies. Query first
 * after any ambiguous send, reboot or reconnect. Give other batches a turn
 * if a batch has no reply, including a server-side identity conflict. */
static void defer(uint32_t now)
{
    if (!u.capable) {
        u.stage = CAP;
        u.next = now + u.cap_delay;
        if (u.cap_delay < 240000U) u.cap_delay *= 2U;
        Board_Print("[S1] no capability reply, retaining local data\r\n");
    } else {
        ++u.index;
        u.stage = PICK;
        u.next = now + (A2Store_Count() > 1U ? 3000U : 30000U);
        Board_Print("[S1] pending, will query again\r\n");
    }
    u.queries = 0;
    u.waiting = 0;
}

static void uncertain(uint32_t now)
{
    ++u.timeout;
    u.waiting = 0;
    if (u.capable && u.queries++ < 2U) {
        u.stage = ASK;
        u.next = now + 2000U;
    } else defer(now);
}

static int accept(uint32_t now, uint64_t mask, uint32_t good)
{
    unsigned i, n = 0;
    uint32_t threshold = (u.b.total * 95U + 99U) / 100U;
    char msg[120];
    if (!A2Store_Ack(u.index, mask, good)) {
        if (strcmp(A2Store_Error(), "BAD_ACK")) return 0;
        ++u.ignored;
        return 1;
    }
    u.waiting = 0;
    u.queries = 0;
    u.b.mask |= mask;
    /* Recount the union, so an older partial S1 cannot undo progress. */
    good = 0;
    for (i = 0; i < u.b.total; ++i) if ((u.b.mask >> i) & 1U) {
        const StationRecord *r = &u.b.rows[i];
        ++n;
        if (!r->error && r->water_x10 <= 1000U && r->ph_x10 <= 140U) ++good;
    }
    snprintf(msg, sizeof(msg), "[S1] %s stored=%u/%lu valid=%lu need=%lu %s\r\n",
             u.b.id, n, UL(u.b.total), UL(good), UL(threshold),
             n == u.b.total ? (good >= threshold ? "DONE" : "PROBE_LOW") :
             (good >= threshold ? "PASS_REPAIR" : "MISSING"));
    Board_Print(msg);
    snprintf(u.last, sizeof(u.last), "%s %u/%lu V%lu",
             n == u.b.total && good < threshold ? "LOW" : "ACK", n, UL(u.b.total), UL(good));
    u.next = now;
    if (n == u.b.total) {
        ++u.complete;
        if (good < threshold) ++u.poor;
        if (u.full) u.seal = 1;
        u.stage = PICK; /* just-removed entry shifted its successor into this index */
    } else if (u.preflight || (good < threshold && u.rounds < 2U)) {
        u.preflight = 0;
        ++u.rounds;
        u.slot = 0;
        u.stage = SEND;
    } else {
        /* 38/40 is good enough to let later batches through, never to
         * discard slots 38 and 39 (or any other missing positions). */
        ++u.index;
        u.stage = PICK;
        if (A2Store_Count() <= 1U) u.next = now + (good >= threshold ? 10000U : 30000U);
    }
    return 1;
}

static int network(uint32_t now)
{
    char inbound[64];
    int ok, result;
    uint64_t mask;
    uint32_t valid;
    if (!u.session) return 1;
    result = A2Air_Result();
    if (u.auxiliary && result) {
        /* GNSS delivery is decided by its own /ack and retry clock. */
        u.auxiliary = 0;
    } else if (u.tx && result) {
        u.tx = 0;
        if (result < 0) uncertain(now);
        else if (u.stage == SEND) ++u.slot;
        else {
            u.waiting = 1;
            u.limit = now + REPLY_MS;
        }
    }
    /* An application receipt may precede PUBACK. Leave it queued until
     * transport completion. Only a validated S1 changes the durable queue. */
    if (u.tx || u.auxiliary) return 1;
    while (A2Air_Read(inbound)) {
        if (A3GPS_Ack(inbound)) continue;
        if (u.waiting && u.stage == CAP && A2Wire_HasCap(inbound, A2Air_Device())) {
            u.waiting = 0;
            u.capable = 1;
            u.stage = PICK;
            u.next = now;
            Board_Print("[S1] READY\r\n");
        } else if (u.waiting && u.stage == ASK &&
                   A2Wire_Ack(inbound, u.b.id, u.b.total, &mask, &valid)) {
            if (!accept(now, mask, valid)) return 0;
        } else ++u.ignored;
    }
    if (u.waiting) {
        if (due(now, u.limit)) uncertain(now);
        return 1;
    }
    if (!due(now, u.pace)) return 1;
    if (!u.yield_soil || !due(now, u.next) || (u.stage == PICK && !A2Store_Count())) {
        const char *frame = A3Link_Next(now);
        if (frame && A2Air_Send(frame) > 0) {
            A3Link_Sent(now);
            u.auxiliary = u.yield_soil = 1;
            u.pace = now + GAP;
            return 1;
        }
    }
    if (!due(now, u.next)) return 1;
    if (u.stage == PICK) {
        if (!A2Store_Count()) { u.next = u.pace = now; return 1; }
        if (u.index >= A2Store_Count()) u.index = 0;
        if (!A2Store_Get(u.index, &u.b)) return 0;
        u.rounds = u.queries = 0;
        u.preflight = 1;
        u.stage = ASK;
    }
    if (u.stage == SEND) {
        while (u.slot < u.b.total && ((u.b.mask >> u.slot) & 1U)) ++u.slot;
        if (u.slot == u.b.total) u.stage = ASK;
    }
    if (u.stage == CAP) ok = A2Wire_Cap(u.wire, A2Air_Device());
    else if (u.stage == ASK) ok = A2Wire_End(u.wire, A2Air_Device(), u.b.id, u.b.total);
    else ok = A2Wire_Sample(u.wire, A2Air_Device(), u.b.id, u.slot, u.b.total, &u.b.rows[u.slot]);
    result = ok ? A2Air_Send(u.wire) : -1;
    if (result > 0) {
        u.yield_soil = 0;
        u.tx = 1;
        u.pace = now + GAP;
    } else if (result < 0) defer(now);
    return 1;
}

int A2Upload_Poll(uint32_t now, int mounted, int can_io)
{
    uint32_t id;
    A2Air_Poll(now);
    id = A2Air_Session();
    if (id != u.session) reset_link(now, id);
    if (!id) u.pace = now; /* no stale deadline after a long outage */
    /* Do not even open a batch during the guard interval for CN4. */
    if (!can_io) return 1;
    if (id) {
        char down[64];
        if (A3Air_Down(down)) A3Link_Input(down);
    }
    check_window(now);
    if (mounted && u.seal) {
        if (!seal()) return 0;
        show(Board_Now(), mounted);
        return 1; /* pump Air and recheck CN4 before opening another file */
    }
    if (mounted && !network(now)) return 0;
    show(now, mounted);
    return 1;
}

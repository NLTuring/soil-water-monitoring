/* Host process only. The authoritative storage/permit integration is a
 * separate test. Here a failed commit can leave either old or new media. */
#if !defined(R8_HAL_HOST_STUB_H) || !defined(A3_FIXTURE) || !defined(A3_BRIDGE_LAB)
#error Synthetic host required
#endif
#include "app_config.h"
#include "gps.h"
#include "a3_schedule.h"
#include "gnss_g2.h"
#include "usart.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifndef A3_LAB_CONFIG_H
#error Wrong build identity
#endif
extern void R2_Sha256(const void *data, unsigned bytes, uint8_t out[32]);

volatile uint32_t g_air_uart_init_status = HAL_OK;
static R2Obs durable, current;
static uint32_t permit;
static unsigned blocked, commits, fail_at, after, expected_closed, expected_tag;
static unsigned rx_active, queued, protect_after;
static uint32_t remaining;
static char name[32], fields[12][128], expected[13][321];
static uint8_t raw[368], digest[32];
static const uint32_t origin = 0xffff0000U;
static const char first[] = "1,1,20261216010000.000,0,0,10,0,0,3,,1.0,2,1,,15,8,0,,44,,";
#define CHECK(x) do { if (!(x)) { fprintf(stderr, \
    "FAIL line %d %s, commit %u, fault %u/%u: %s\n", \
    __LINE__, name, commits, fail_at, after, #x); exit(1); } } while (0)

const R2Obs *R2_CurrentObs(void) { return blocked ? NULL : &current; }
int A3Station_CanSeal(void)
{
    return !blocked && !rx_active && !queued && remaining > 2000U && remaining < 0x80000000U;
}
int R2_SpendStart(uint32_t n)
{
    if (!n || n != permit) return 0;
    permit = 0;
    return 1;
}
int R2_SaveObs(const R2Obs *next)
{
    CHECK(A3Station_CanSeal() && R2_ObsStep(&current, next));
    ++commits;
    if (next->tag) {
        CHECK(next->tag == expected_tag && next->closed == expected_closed);
        CHECK(!memcmp(next->raw, raw, sizeof(raw)) && !memcmp(next->digest, digest, 32));
    } else {
        CHECK(next->closed && next->closed <= expected_closed);
        CHECK(!memcmp(next->raw, raw, 4U + next->closed * 28U));
    }
    if (commits == fail_at) {
        blocked = 1;
        if (after) durable = *next; /* written but not verified to the caller */
        return 0;
    }
    durable = current = *next;
    if (commits == protect_after) remaining = 2000U;
    return 1;
}

static void reboot(void)
{
    permit = 0;
    G2_Init(origin);
    blocked = fail_at = commits = 0;
    rx_active = queued = protect_after = 0;
    remaining = 10000U;
    current = durable;
    CHECK(R2_ObsValid(&current));
    G2_ModemRestart();
    CHECK(G2_NextCommand(origin) == G2_NONE);
    CHECK(A3GPS_Request(current.n, origin) < 0);
    CHECK(R2_GPSStart(current.n, origin) < 0 && G2_NextCommand(origin) == G2_NONE);
}

static void line(char *buf, int size)
{
    size_t len;
    CHECK(fgets(buf, size, stdin));
    len = strcspn(buf, "\r\n");
    CHECK(buf[len] == '\n' && !buf[len+1]);
    buf[len] = 0;
}

static void unhex(uint8_t *out, unsigned length)
{
    char buf[740];
    const char hex[] = "0123456789abcdef";
    unsigned i;
    line(buf, sizeof(buf));
    CHECK(strlen(buf) == 2U * length);
    for (i = 0; i < length; ++i) {
        const char *a = strchr(hex, buf[2*i]), *b = strchr(hex, buf[2*i+1]);
        CHECK(a && b);
        out[i] = (uint8_t)((a - hex) * 16 + (b - hex));
    }
}

static void read_case(void)
{
    unsigned i;
    line(name, sizeof(name));
    unhex(raw, 368);
    unhex(digest, 32);
    expected_tag = raw[342];
    expected_closed = raw[6] ? 12U : 0U;
    for (i = 0; i < expected_closed; ++i) {
        line(fields[i], sizeof(fields[i]));
        line(expected[i], sizeof(expected[i]));
    }
    line(expected[expected_closed], sizeof(expected[0]));
}

static void acquire(unsigned n, unsigned failure)
{
    unsigned i;
    uint32_t t = origin;
    char id[9], json[321];
    R2_ObsInit(&durable, 459, n, 105);
    reboot();
    fail_at = failure;
    permit = n;
    CHECK(R2_GPSStart(n+1, t) < 0 && R2_GPSStart(459, t) < 0);
    g_air_uart_init_status = HAL_ERROR;
    CHECK(R2_GPSStart(n, t) < 0);
    g_air_uart_init_status = HAL_OK;
    CHECK(R2_GPSStart(n, t) == 1 && !permit && R2_GPSStart(n, t) == 2);
    CHECK(A3GPS_Task() == n && A3GPS_Busy() && A3GPS_Pending() == 1);
    CHECK(G2_NextCommand(t) == G2_POWER_ON);
    G2_CommandResult(G2_POWER_ON, expected_tag != R2_OBS_ERROR, t);
    CHECK(snprintf(id, sizeof(id), "%08x", n) == 8);
    if (expected_tag == R2_OBS_ERROR) G2_Tick(t);
    else {
        CHECK(G2_NextCommand(t) == G2_ENABLE_URC);
        G2_CommandResult(G2_ENABLE_URC, 1, t);
        if (expected_tag == R2_OBS_TIMEOUT) {
            G2_Tick(t + 599999U);
            CHECK(!commits && !A3GPS_Next(t));
            G2_Tick(t + 600000U);
        } else {
            G2_Observe(first);
            for (i = 0; i < expected_closed; ++i) {
                t = origin + (i + 1U) * 10000U; /* wrap the 32-bit clock */
                G2_Tick(t - 1000U);
                G2_Observe(fields[i]);
                if (!i && expected_tag == R2_OBS_FIX)
                    G2_Observe("1,1,20261216010009.900,12,13,10,0,0,3,,0.90,2,1,,15,9,0,,44,,");
                G2_Tick(t - 1U);
                CHECK(commits == i && !A3GPS_Next(t) && !A3GPS_Result());
                CHECK(!G2_SamplePayload(id, i+1, json, sizeof(json)));
                G2_Tick(t);
                if (blocked) return;
                CHECK(current.closed == i + 1 && V1GPS_Progress() == i + 1);
                CHECK(G2_SamplePayload(id, i+1, json, sizeof(json)) && !strcmp(json, expected[i]));
                if (i == 3) {
                    G2_ModemRestart();
                    G2_CommandResult(G2_POWER_ON, 1, t);
                    G2_CommandResult(G2_ENABLE_URC, 1, t);
                }
            }
        }
    }
    if (blocked) return;
    CHECK(G2_LocationPayload(id) && !strcmp(G2_LocationPayload(id), expected[expected_closed]));
    CHECK(G2_NextCommand(t) == G2_DISABLE_URC);
    G2_CommandResult(G2_DISABLE_URC, 1, t);
    G2_CommandResult(G2_POWER_OFF, 1, t);
    CHECK(G2_NextCommand(t) == G2_NONE);
    CHECK(commits == expected_closed + 1 && current.tag == expected_tag);
    CHECK(A3GPS_Result() == (expected_tag == R2_OBS_FIX ? 1 : -1));
    CHECK(A3GPS_Next(t) && !strcmp(A3GPS_Next(t), expected[0]));
}

static void receipt(char ack[64], unsigned pos)
{
    int k;
    if (pos < expected_closed)
        k = snprintf(ack, 64, "sample_saved:" CLOUD_DEVICE_ID ":%08lx-1:%u",
                     (unsigned long)current.n, pos + 1U);
    else k = snprintf(ack, 64, "saved:" CLOUD_DEVICE_ID ":%08lx-1",
                      (unsigned long)current.n);
    CHECK(k > 0 && k < 64);
}

static void drain(void)
{
    unsigned i;
    uint32_t t = 0xfffffe00U;
    char ack[64], bad[80];
    for (i = 0; i <= expected_closed; ++i) {
        const char *p = A3GPS_Next(t);
        CHECK(p && !strcmp(p, expected[i]));
        receipt(ack, i);
        CHECK(A3GPS_Ack(ack) && current.ack == i); /* offered but not sent */
        A3GPS_Sent(t);
        CHECK(!A3GPS_Ack("S1_CAP:ws_dev_demo:40:320"));
        CHECK(A3GPS_Ack("sample_saved:ws_other:000001ce-1:1"));
        CHECK(A3GPS_Ack("saved:ws_dev_demo:000001cd-1"));
        if (i < expected_closed) {
            receipt(bad, i + 1);
            CHECK(A3GPS_Ack(bad)); /* later slot or premature final */
        }
        CHECK(snprintf(bad, sizeof(bad), "%s ", ack) > 0 && A3GPS_Ack(bad));
        CHECK(!A3GPS_Next(t + 9999U) && current.ack == i);
        CHECK(!strcmp(A3GPS_Next(t + 10000U), expected[i]));
        reboot(); /* discard pending offer, retransmit exactly */
        CHECK(A3GPS_Ack(ack) && current.ack == i);
        CHECK(!strcmp(A3GPS_Next(t), expected[i]));
        A3GPS_Sent(t);
        CHECK(A3GPS_Ack(ack) && durable.ack == i + 1 && commits == 1);
        CHECK(A3GPS_Ack(ack) && commits == 1);
        reboot();
        CHECK(current.ack == i + 1 && R2_GPSStart(current.n, t) < 0);
    }
    CHECK(!A3GPS_Next(t) && !A3GPS_Busy() && !A3GPS_Pending());
}

static void faults(unsigned n, R2Obs complete)
{
    unsigned i, boundary, total = expected_closed + 1U;
    for (boundary = 0; boundary < 2; ++boundary) {
        after = boundary;
        for (i = 1; i <= total; ++i) {
            unsigned accepted = i - 1U + after;
            acquire(n, i);
            CHECK(blocked && !A3GPS_Next(origin) && !A3GPS_Result());
            G2_Tick(origin + 900000U);
            CHECK(commits == i && G2_NextCommand(origin) == G2_DISABLE_URC);
            reboot();
            if (accepted == total) {
                CHECK(!memcmp(&current, &complete, sizeof(current)));
                CHECK(!strcmp(A3GPS_Next(origin), expected[0]));
            } else {
                CHECK(!current.tag && current.closed == accepted);
                CHECK(!A3GPS_Next(origin) && !A3GPS_Pending());
                CHECK(!strcmp(A3GPS_State(), "INTERRUPTED"));
                G2_Observe(first);
                G2_Tick(origin + 900000U);
                CHECK(!commits && !A3GPS_Next(origin));
            }
        }
        for (i = 0; i < total; ++i) {
            char ack[64];
            durable = complete;
            durable.ack = (uint8_t)i;
            reboot();
            fail_at = 1;
            receipt(ack, i);
            CHECK(!strcmp(A3GPS_Next(origin), expected[i]));
            A3GPS_Sent(origin);
            CHECK(A3GPS_Ack(ack) && blocked && !A3GPS_Next(origin));
            reboot();
            CHECK(current.ack == i + after && !commits);
            CHECK(A3GPS_Ack(ack) && !commits);
            if (current.ack < total) CHECK(!strcmp(A3GPS_Next(origin), expected[current.ack]));
            else CHECK(!A3GPS_Next(origin));
        }
    }
}

static void negatives(R2Obs complete)
{
    R2Obs bad, partial, step;
    unsigned i;
    /* Flip every canonical byte with an unchanged digest. */
    for (i = 0; i < sizeof(complete.raw); ++i) {
        bad = complete;
        bad.raw[i] ^= 1;
        CHECK(!R2_ObsValid(&bad));
    }
    bad = complete;
    bad.ack = (uint8_t)(complete.closed + 2);
    CHECK(!R2_ObsValid(&bad));
    bad = complete;
    bad.digest[0] ^= 1;
    CHECK(!R2_ObsValid(&bad));
    bad = complete;
    bad.ack = 1;
    CHECK(R2_ObsStep(&complete, &bad) && !R2_ObsStep(&bad, &complete));
    ++bad.local;
    CHECK(!R2_ObsStep(&complete, &bad));
    if (!strcmp(name, "fix6")) {
        /* Even if someone re-hashes an invalid fixed point, its sample
         * timing, order, coordinates and representative must be valid. */
        bad = complete;
        memcpy(bad.raw + 343, bad.raw + 35, 25); /* second fix loses a tie */
        R2_Sha256(bad.raw, 368, bad.digest);
        CHECK(!R2_ObsValid(&bad));
        bad = complete;
        memcpy(bad.raw + 35, bad.raw + 7, 14); /* two fixes same second */
        R2_Sha256(bad.raw, 368, bad.digest);
        CHECK(!R2_ObsValid(&bad));
        bad = complete;
        bad.raw[7 + 4] = '3'; /* month 32 */
        R2_Sha256(bad.raw, 368, bad.digest);
        CHECK(!R2_ObsValid(&bad));
        bad = complete;
        bad.raw[24] = 0x60; /* out of range */
        R2_Sha256(bad.raw, 368, bad.digest);
        CHECK(!R2_ObsValid(&bad));
        bad = complete;
        bad.ack = 2;
        CHECK(R2_ObsValid(&bad) && !R2_ObsStep(&complete, &bad));
        R2_ObsInit(&partial, complete.local, complete.n, complete.cmd);
        step = partial;
        step.closed = 2;
        memcpy(step.raw + 4, raw + 4, 56);
        CHECK(R2_ObsValid(&step) && !R2_ObsStep(&partial, &step));
        partial.closed = 1;
        memcpy(partial.raw + 4, raw + 4, 28);
        CHECK(R2_ObsStep(&partial, &step));
        ++step.raw[31];
        CHECK(R2_ObsValid(&step) && !R2_ObsStep(&partial, &step));
        CHECK(!R2_ObsStep(&partial, &complete));
        durable = complete;
        reboot();
        CHECK(A3GPS_Next(origin));
        A3GPS_Sent(origin);
        R2_GPSDetach();
        CHECK(A3GPS_Ack("sample_saved:ws_dev_demo:000001ce-1:1") && !commits);
        CHECK(!strcmp(A3GPS_Next(origin), expected[0]));
    }
}

static void interrupted(void)
{
    R2Obs saved;
    uint32_t t = origin;
    R2_ObsInit(&durable, UINT32_MAX - 1U, UINT32_MAX, 0);
    reboot();
    permit = current.n;
    CHECK(R2_GPSStart(current.n, t) == 1);
    G2_CommandResult(G2_POWER_ON, 1, t);
    G2_CommandResult(G2_ENABLE_URC, 1, t);
    G2_Observe(first);
    G2_Observe(fields[0]);
    G2_Tick(t + 10000U);
    CHECK(current.closed == 1 && !current.tag && !memcmp(current.raw, raw, 32));
    saved = durable;
    G2_Observe(fields[1]); /* not closed at detach */
    R2_GPSDetach();
    G2_ModemRestart();
    G2_Tick(t + 130000U);
    CHECK(G2_NextCommand(t) == G2_DISABLE_URC);
    CHECK(!memcmp(&saved, &durable, sizeof(saved)) && !A3GPS_Next(t));
    reboot();
    CHECK(!A3GPS_Next(t) && !A3GPS_Pending() && current.closed == 1);
    CHECK(!memcmp(&saved, &current, sizeof(saved)));
    puts("PASS detach mid-slot, prior real sample retained, no later slots or fabricated terminal");
}

static void guarded(unsigned n, R2Obs complete)
{
    unsigned i;
    char id[9], json[321], ack[64];
    uint32_t t = origin;
    R2_ObsInit(&durable, complete.local, n, complete.cmd);
    reboot();
    permit = n;
    CHECK(R2_GPSStart(n, t) == 1);
    CHECK(snprintf(id, sizeof(id), "%08x", n) == 8);
    G2_CommandResult(G2_POWER_ON, expected_tag != R2_OBS_ERROR, t);
    if (expected_tag != R2_OBS_ERROR) G2_CommandResult(G2_ENABLE_URC, 1, t);
    rx_active = 1;
    if (expected_closed) {
        G2_Observe(first);
        for (i = 0; i < expected_closed; ++i) {
            t += 10000U;
            G2_Tick(t - 1000U);
            G2_Observe(fields[i]);
            G2_Tick(t);
            CHECK(G2_SamplePayload(id, i+1, json, sizeof(json)) && !strcmp(json, expected[i]));
            CHECK(!commits && !current.closed && !A3GPS_Next(t));
        }
    } else {
        t += 600000U;
        G2_Tick(t);
    }
    CHECK(G2_LocationPayload(id) && !strcmp(G2_LocationPayload(id), expected[expected_closed]));
    CHECK(!commits && !A3GPS_Result() && G2_NextCommand(t) == G2_NONE);
    rx_active = 0;
    queued = 1;
    G2_Tick(++t);
    queued = 0;
    remaining = 2000U;
    G2_Tick(++t);
    CHECK(!commits && !A3GPS_Next(t));
    remaining = 2001U;
    protect_after = expected_closed; /* enter guard immediately after last slot */
    for (i = 1; i <= expected_closed; ++i) {
        G2_Tick(++t);
        CHECK(commits == i && current.closed == i && !current.tag && !A3GPS_Next(t));
    }
    if (expected_closed) {
        G2_Tick(++t);
        CHECK(!current.tag && !A3GPS_Result() && commits == expected_closed);
        remaining = 2001U;
    }
    G2_Tick(++t);
    CHECK(!memcmp(&complete, &durable, sizeof(complete)));
    CHECK(G2_NextCommand(t) == G2_DISABLE_URC);
    /* The exact ACK is volatile until committed. A reset drops it and
     * reoffers the same bytes. A deferred ACK must also survive a schedule
     * guard without being applied to another record or cursor. */
    receipt(ack, 0);
    CHECK(!strcmp(A3GPS_Next(t), expected[0]));
    A3GPS_Sent(t);
    remaining = 2000U;
    CHECK(A3GPS_Ack(ack) && !durable.ack && !A3GPS_Next(t + 11000U));
    reboot();
    G2_Tick(t);
    CHECK(!commits && !durable.ack && !strcmp(A3GPS_Next(t), expected[0]));
    A3GPS_Sent(t);
    rx_active = 1;
    CHECK(A3GPS_Ack(ack) && !durable.ack);
    R2_GPSDetach();
    rx_active = 0;
    G2_Tick(++t);
    CHECK(!commits && !durable.ack && !strcmp(A3GPS_Next(t), expected[0]));
    A3GPS_Sent(t);
    remaining = 2000U;
    CHECK(A3GPS_Ack(ack) && !durable.ack);
    G2_Tick(++t);
    CHECK(!commits && !durable.ack);
    remaining = 2001U;
    G2_Tick(++t);
    G2_Tick(++t);
    CHECK(commits == 1 && durable.ack == 1);
}

int main(void)
{
    unsigned i, frames = 0;
    CHECK(!strcmp(CLOUD_DEVICE_ID, "ws_dev_demo"));
    CHECK(sizeof(R2Obs) == 416 && R2_ObsValid(&durable) && !R2_ObsValid(NULL));
    reboot();
    CHECK(!A3GPS_Task() && !A3GPS_Pending() && !A3GPS_Next(origin));
    CHECK(R2_GPSStart(1, origin) < 0);
    for (i = 0; i < 6; ++i) {
        R2Obs complete;
        read_case();
        acquire(462 + i, 0);
        complete = durable;
        drain();
        faults(462 + i, complete);
        negatives(complete);
        if (!i) interrupted();
        guarded(462 + i, complete);
        frames += expected_closed + 1;
        printf("PASS %s n=%u A3O1=368 bytes tag=%u samples=%u final=1 replay=%u write faults=%u\n",
               name, 462 + i, expected_tag, expected_closed, expected_closed + 1, (expected_closed + 1)*4);
    }
    CHECK(frames == 54 && getchar() == EOF && !ferror(stdin));
    puts("PASS public vectors 6/6 raw+SHA-256, G2.1 originals 54/54 and restart replays 54/54");
    puts("PASS 108 acquisition + 108 ACK commit faults (pre-write / persisted before failure)");
    puts("PASS 2208 A3O1 byte flips, re-hashed semantic errors, prefix mutation, cursor jump/rollback");
    puts("PASS early/wrong/duplicate ACK, retry timer wrap, modem restart, cold boot, legacy call refused");
    puts("PASS one-shot start spent only on valid ID + UART, cold zero-slot intent cannot start");
    puts("PASS sampling guards 6/6: no writes during RX, queued sample or 2000 ms, resume at 2001 ms");
    puts("PASS protected 48 slots, 6 finals, one slot/poll, 12th-slot budget recheck; A3O1 and bytes unchanged");
    puts("PASS deferred ACK 6/6: no early cursor, reset/detach forces replay, resume commits exactly once");
    puts("LIMIT synthetic GNSS fields, RAM commit callbacks and simulated reboot, no hardware, I/O link or network");
    return 0;
}

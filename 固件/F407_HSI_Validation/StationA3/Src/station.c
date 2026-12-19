/* A3 single owner of probe, clock, TF and S1. No work in timer callbacks. */
#include "station.h"
#include "a2_upload.h"
#include "a2_store.h"
#include "station_time.h"
#include "station_probe.h"
#include "station_log.h"
#include <string.h>
#include <stdio.h>

#include "a3_app.h"
#include "a3_history.h"
#include "a3_schedule.h"
#include "a3_ui.h"
#include "a3_power.h"
#define PERIOD_MS ((uint32_t)A3_Config()->sample_s * 1000U)
#define RETRY_MS 15000U
#define CAPACITY 64U
#define UL(x) ((unsigned long)(x))

static struct {
    StationRecord queue[CAPACITY], sample;
    A3Stats stats;
    uint32_t last_air;
    unsigned head, count, input_len, turn;
    uint32_t boot, due, retry, missed, lost, saved, shown, skipped;
    int active, mounted, bad_input, have_prev, started;
    char input[32], failure[24], clock_name[8];
} state;

const A3Stats *A3Station_Stats(void)
{
    state.stats.boot = state.boot;
    state.stats.missed = state.missed;
    state.stats.lost = state.lost;
    A3Air_Errors(&state.stats.overflow, &state.stats.uart_errors);
    return &state.stats;
}

static void peak(uint32_t *value, uint32_t elapsed)
{
    if (elapsed > *value) *value = elapsed;
}

static int service_air(uint32_t now, int can_io)
{
    peak(&state.stats.air_gap_ms, now - state.last_air);
    state.last_air = now;
    return A2Upload_Poll(now, state.mounted, can_io);
}

static void show_time(void)
{
    char text[36];
    uint32_t utc = StationTime_Utc();
    const char *source = StationTime_Source();
    StationTime_Format(utc, text);
    Board_Line(1, text, !utc);
    snprintf(text, sizeof(text), "%s %us / %um", source, (unsigned)A3_Config()->sample_s, (unsigned)A3_Config()->upload_min);
    Board_Line(2, text, !utc);
    state.shown = utc;
    snprintf(state.clock_name, sizeof(state.clock_name), "%s", source);
}

static void status(void)
{
    char text[196], date[20];
    StationTime_Format(StationTime_Utc(), date);
    snprintf(text, sizeof(text),
             "[STATUS] boot=%08lX time=%s %s tf=%s saved=%lu queued=%u dropped=%lu missed=%lu skip=%lu\r\n",
             UL(state.boot), date, StationTime_Source(), state.mounted ? "OK" : state.failure,
             UL(state.saved), state.count, UL(state.lost), UL(state.missed), UL(state.skipped));
    Board_Print(text);
    A2Upload_Status();
}

static void print_record(const char *tag, const StationRecord *r)
{
    char text[190], date[20], fields[76];
    StationTime_Format(r->utc, date);
    if (r->error) {
        snprintf(fields, sizeof(fields), "error=%u %s", (unsigned)r->error, StationProbe_Error(r->error));
    } else {
        snprintf(fields, sizeof(fields), "temp_x10=%d water_x10=%u ec=%u ph_x10=%u",
                 (int)r->temp_x10, (unsigned)r->water_x10, (unsigned)r->ec, (unsigned)r->ph_x10);
    }
    snprintf(text, sizeof(text), "[%s] %08lX/%lu ms=%lu utc=%lu %s %s\r\n",
             tag, UL(r->boot), UL(r->seq), UL(r->uptime_ms), UL(r->utc), date, fields);
    Board_Print(text);
}

static void show_storage(void)
{
    char text[48];
    if (state.mounted)
        snprintf(text, sizeof(text), "TF %s %lu", state.saved ? "SAVED" : "READY", UL(state.saved));
    else
        snprintf(text, sizeof(text), "TF %s", state.failure);
    Board_Line(7, text, !state.mounted);
    snprintf(text, sizeof(text), "RAM %u  LOST %lu", state.count, UL(state.lost));
    Board_Line(8, text, state.count || state.lost);
    if (state.missed || state.skipped) {
        snprintf(text, sizeof(text), "MISS %lu SKIP %lu", UL(state.missed), UL(state.skipped));
        Board_Line(9, text, 1);
    }
}

static void offline(const char *cause)
{
    state.mounted = 0;
    A3History_Cancel();
    A3_Mount(0);
    snprintf(state.failure, sizeof(state.failure), "%s", cause);
    state.retry = Board_Now() + RETRY_MS;
    show_storage();
    status();
}

/* Keep the last pre-boot record on screen after new measurements arrive. */
static void mount_once(void)
{
    StationRecord previous;
    char text[56];
    int found;
    const char *err = Board_Mount();
    if (err) { offline(err); return; }
#ifdef A3_R2_ENROLLMENT
    /* One-time local bootstrap runs before StationLog/A2Store create any TF
     * paths. It succeeds only on a completely blank sector 7 and virgin card. */
    if (!A3_R2_EnrollIfBlank()) { offline("R2 ENROLL"); return; }
#endif
    if (!StationLog_Begin()) { offline(StationLog_Error()); return; }
    if (!A3History_CheckBinding()) { offline(StationLog_Error()); return; }
    found = StationLog_ReadRecent(0U, &previous);
    if (!found && strcmp(StationLog_Error(), "NO_DATA")) { offline(StationLog_Error()); return; }
    if (!A2Upload_Mount()) { offline(A2Store_Error()); return; }
    state.mounted = 1;
    state.skipped = StationLog_Skipped();
    if (found) {
        print_record("PREV", &previous);
        if (!state.started && state.boot == previous.boot) {
            state.boot = previous.boot == 0xFFFFFFFFU ? 1U : previous.boot + 1U;
            A3_Init(state.boot);
        }
        if (!state.have_prev && previous.boot != state.boot) {
            snprintf(text, sizeof(text), "PREV %lu %s", UL(previous.seq), previous.error ? "ERR" : "OK");
            Board_Line(9, text, previous.error != 0U);
            state.have_prev = 1;
        }
    } else if (!state.have_prev) {
        Board_Line(9, "PREV NONE", 0);
        Board_Print("[PREV] NO_DATA\r\n");
    }
    A3_Mount(1);
    show_time();
    show_storage();
    status();
}

static void mount_card(void)
{
    uint32_t start = Board_Now();
    mount_once();
    peak(&state.stats.mount_ms, Board_Now() - start);
}

static void commit_once(void)
{
    char text[80];
    StationRecord *row = &state.queue[state.head];
    if (!A3Upload_BeforeAppend(row->uptime_ms)) { offline(A2Store_Error()); return; }
    if (!StationLog_Write(row)) { offline(StationLog_Error()); return; }
    state.saved++;
    A3Upload_Appended();
    snprintf(text, sizeof(text), "[SAVED] %08lX/%lu total=%lu\r\n",
             UL(row->boot), UL(row->seq), UL(state.saved));
    Board_Print(text);
    state.head = (state.head + 1U) % CAPACITY;
    state.count--;
    show_storage();
}

static void commit(void)
{
    uint32_t start = Board_Now();
    commit_once();
    peak(&state.stats.save_ms, Board_Now() - start);
}

static void complete(const ProbeReading *probe)
{
    StationRecord *r = &state.sample;
    char text[48];
    int t = probe->temp_x10;
    r->error = probe->error;
    r->temp_x10 = probe->temp_x10;
    r->water_x10 = probe->water_x10;
    r->ec = probe->ec;
    r->ph_x10 = probe->ph_x10;
    if (state.count < CAPACITY) {
        state.queue[(state.head + state.count) % CAPACITY] = *r;
        state.count++;
    } else {
        state.lost++;
        Board_Print("[DROP] RAM FULL, newest sample lost\r\n");
    }
    /* Commit first. Never report a queued or failed write as durable. */
    if (state.mounted) commit();
    else show_storage();
    print_record("SAMPLE", r);
    snprintf(text, sizeof(text), "RS485 %s", StationProbe_Error(r->error));
    Board_Line(3, text, r->error != 0U);
    snprintf(text, sizeof(text), "SEQ %lu", UL(r->seq));
    Board_Line(4, text, 0);
    if (r->error) {
        Board_Line(5, "NO VALID READING", 1);
        Board_Line(6, "", 0);
    } else {
        if (t < 0) t = -t;
        snprintf(text, sizeof(text), "T %s%d.%d W %u.%u", r->temp_x10 < 0 ? "-" : "",
                 t / 10, t % 10, r->water_x10 / 10U, r->water_x10 % 10U);
        Board_Line(5, text, 0);
        snprintf(text, sizeof(text), "EC %u PH %u.%u", (unsigned)r->ec, r->ph_x10 / 10U, r->ph_x10 % 10U);
        Board_Line(6, text, 0);
    }
}

static void command(void)
{
    StationRecord row;
    state.input[state.input_len] = 0;
    if (state.bad_input) Board_Print("[ERR] invalid or overlong command\r\n");
    else if (!strcmp(state.input, "S")) status();
    else if (!strcmp(state.input, "U")) {
        if (A3_Upload()) Board_Print("[SEAL] REQUESTED\r\n");
        else Board_Print("[SEAL] BUSY OR OFFLINE\r\n");
    }
    else if (!strcmp(state.input, "R")) {
        if (!state.mounted) Board_Print("[READ] OFFLINE\r\n");
        else if (StationLog_ReadRecent(0, &row)) print_record("READ", &row);
        else if (!strcmp(StationLog_Error(), "NO_DATA")) Board_Print("[READ] NO_DATA\r\n");
        else offline(StationLog_Error());
    } else if (!strncmp(state.input, "TIME ", 5U)) {
        if (StationTime_SetLocal(state.input + 5)) { show_time(); status(); }
        else Board_Print("[ERR] invalid Beijing time\r\n");
    } else if (state.input_len) Board_Print("S | R | U | TIME YYYYMMDDhhmmss\r\n");
    state.input_len = 0;
    state.bad_input = 0;
}

static void console(void)
{
    unsigned n;
    for (n = 0; n < 32U; ++n) {
        int ch = Board_Char();
        if (ch == -1) return;
        if (ch == '\n' || ch == '\r') { command(); return; }
        if (ch < 32 || ch > 126 || state.input_len >= sizeof(state.input)-1U)
            state.bad_input = 1;
        else state.input[state.input_len++] = (char)((ch >= 'a' && ch <= 'z') ? ch - 32 : ch);
    }
}

void Station_Init(void)
{
    memset(&state, 0, sizeof(state));
    state.due = Board_Now() + 3000U;
    StationTime_Init();
    StationProbe_Init();
    state.boot = Board_Boot();
    A3_Init(state.boot);
    state.last_air = Board_Now();
    A2Upload_Init(state.due - 3000U);
    Board_Print("\r\n[A3] CN4 4800 8N1 | WATCH: S | R | U | TIME YYYYMMDDhhmmss (UTC+8)\r\n");
    Board_Line(0, "SOIL STATION   A3", 0);
    show_time();
    Board_Line(3, "RS485 WAIT", 0);
    mount_card();
}

int A3Station_CanSeal(void)
{
    uint32_t remaining = state.due - Board_Now();
    return state.mounted && !state.count && !state.active &&
           remaining > 2000U && remaining < 0x80000000U;
}

void A3Station_Reschedule(int sample_changed)
{
    uint32_t now = Board_Now();
    /* Keep the 3 second first shot on boot. Never apply an elapsed interval
     * from an old period as a missed slot in the new period. */
    if (sample_changed && state.started) {
        uint32_t candidate = state.sample.uptime_ms + PERIOD_MS;
        state.due = (candidate - now < 0x80000000U && candidate - now > 2000U) ?
                    candidate : now + PERIOD_MS;
    }
    A3Upload_Window(now, A3_Config()->upload_min);
    show_time();
}

void Station_Poll(void)
{
    ProbeReading probe;
    uint32_t now = Board_Now();
    if (state.active) {
        /* Nothing slow (SDIO, display, UART log, RTC configuration) during RX. */
        (void)service_air(now, 0);
        if (StationProbe_Poll(Board_Now(), &probe)) {
            state.active = 0;
            complete(&probe);
        }
        return;
    }
    StationTime_Poll(now);
    now = Board_Now();
    if (now - state.due < 0x80000000U) {
        uint32_t late = (now - state.due) / PERIOD_MS;
        uint32_t utc = StationTime_Capture(now);
        if (StationProbe_Start(now)) {
            peak(&state.stats.late_ms, now - state.due);
            state.missed += late;
            state.due += (late + 1U) * PERIOD_MS;
            state.sample.boot = state.boot;
            state.sample.seq += late + 1U;
            state.sample.utc = utc;
            state.sample.uptime_ms = now;
            state.active = 1;
            state.started = 1;
        }
        return;
    }
    /* Leave headroom for the scheduled request, including after HAL tick wrap. */
    if (!service_air(now, state.due - now > 2000U && !state.count)) {
        offline(A2Store_Error());
        return;
    }
    now = Board_Now();
    if (now - state.due < 0x80000000U) return;
    if (state.due - now <= 150U) return;
    if (!state.mounted && now - state.retry < 0x80000000U && state.due - now > 2000U)
        mount_card();
    else if (state.mounted && state.count && state.due - now > 2000U) commit();
    else if (state.shown != StationTime_Utc() || strcmp(state.clock_name, StationTime_Source())) show_time();
    else {
        int can_io = state.due - now > 2000U;
        /* One client per turn. Return via the probe and Air deadlines before
         * another client may touch SPI, I2C or the non-reentrant filesystem. */
        switch (state.turn++ % 5U) {
        case 0: A3_Poll(now, can_io); break;
        case 1:
            A3Ui_Poll(now, state.mounted, can_io);
            peak(&state.stats.ui_ms, Board_Now() - now);
            if (state.mounted && !A3History_Ready()) offline(StationLog_Error());
            break;
        case 2: if (can_io) A3Power_Poll(now); break;
        case 3: if (can_io) Board_ServiceBus(now); break;
        default: if (can_io) console(); break;
        }
    }
}

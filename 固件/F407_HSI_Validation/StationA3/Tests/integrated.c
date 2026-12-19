/* Build the actual A3 scheduler, journals, RTC, probe, camera and S1 over
 * A2's RAM-only fixture. UI and GNSS have separate HAL simulations. */
#include "a3_app.h"
#include "a3_history.h"
#include "a3_link.h"
#include "a3_gps.h"
#include "a3_schedule.h"
#include "a3_ui.h"
#include "a3_camera.h"
#define A2Air_Send fixture_send
#define A2Air_Poll fixture_poll
#define main original_sampler_scenario
#include "../../StationA2/Tests/e2e.c"
#undef main
#undef A2Air_Poll
#undef A2Air_Send

void Board_ServiceBus(uint32_t now) { assert(tick == now); idle(); }
void A3Air_Errors(uint32_t *overflow, uint32_t *uart_errors)
{
    *overflow = 2;
    *uart_errors = 3;
}
static unsigned displays, gps_sent, gps_ack;
static int gps_pending;
static unsigned disconnected, rechecked;
static uint32_t reconnect_at;

void A2Air_Poll(uint32_t now)
{
    fixture_poll(now);
    if (!disconnected && partial && !*reply && !tx) {
        /* Server's 38-bit receipt was consumed. Drop this MQTT session. */
        connect_mock(0);
        disconnected = 1;
        reconnect_at = now + 3500U;
    } else if (disconnected == 1U && now >= reconnect_at) {
        disconnected = 2;
        connect_mock(99);
    }
}

int A2Air_Send(const char *payload)
{
    if (!strcmp(payload, "fixture:g2")) {
        assert(!tx && !*reply && session && negotiated);
        memcpy(reply, "saved:demo", sizeof("saved:demo"));
        ready_at = tick + 40U;
        tx = 1;
        return 1;
    }
    if (session == 99U && strstr(payload, expected[0].id)) {
        if (strstr(payload, "soil_end")) ++rechecked;
        else assert(rechecked != 0);
    }
    return fixture_send(payload);
}
void A3Ui_Poll(uint32_t now, int mounted, int can_io)
{
    idle();
    assert(now == tick);
    if (mounted && can_io) ++displays;
    if (session == 1U && negotiated && !gps_sent && !gps_pending)
        assert(A3_Locate());
}
int A3GPS_Busy(void) { return gps_pending; }
int A3GPS_Result(void) { return gps_ack ? 1 : 0; }
int A3GPS_Request(uint32_t task, uint32_t now)
{
    assert(task && tick == now && !gps_pending);
    return gps_pending = 1;
}
uint32_t A3GPS_Task(void) { return gps_pending ? 123U : 0U; }
const char *A3GPS_Next(uint32_t now)
{
    assert(tick == now);
    return gps_pending && !gps_sent ? "fixture:g2" : NULL;
}
void A3GPS_Sent(uint32_t now) { assert(tick == now && gps_pending); ++gps_sent; }
int A3GPS_Ack(const char *s)
{
    if (strcmp(s,"saved:demo")) return 0;
    assert(gps_pending && gps_sent);
    ++gps_ack;
    gps_pending = 0;
    return 1;
}
int A3Air_Down(char text[64]) { (void)text; return 0; }

static void history_and_settings(void)
{
    StationRecord out, appended;
    A2Batch frozen;
    A3Config cfg = *A3_Config();
    uint32_t utc;
    unsigned steps = 0;
    int rc;
    assert(displays && cfg.sample_s == 30 && cfg.upload_min == 20 && cfg.dark_s == 120);
    assert(A3History_Parse("20261214080000", &utc) && utc == START_UTC);
    assert(!A3History_Parse("20260229080000", &utc));
    assert(!A3History_Parse("20261214086000", &utc));
    assert(A3History_Parse("20240229080000", &utc));
    assert(A3History_Parse("20261214080003", &utc));
    A3History_Start(0, utc);
    while (!(rc = A3History_Step(&out))) assert(++steps < 40U);
    assert(rc == 1 && out.utc == utc && out.seq == 1 && out.boot == FIRST_BOOT);
    assert(steps >= 20 && StationTime_Utc() == START_UTC + 2579U);
    A3History_Start(5, 0);
    assert(A3History_Step(&out) == 0);
    memset(&appended, 0, sizeof(appended));
    appended.boot = boot; appended.seq = 2; appended.error = SP_TIMEOUT;
    appended.uptime_ms = 33000U;
    assert(StationLog_Write(&appended));
    A3Upload_Appended();
    /* One row in the newest segment, four in the previous, then the target. */
    assert(A3History_Step(&out) == 0);
    assert(A3History_Step(&out) == 1 && out.seq == 2 && out.boot == FIRST_BOOT + 1U);
    A3History_Start(0, 0);
    assert(A3History_Step(&out) == 1 && !out.utc && out.error == SP_TIMEOUT);
    A3History_Start(0, START_UTC);
    while (!(rc = A3History_Step(&out))) assert(++steps < 80U);
    assert(rc < 0 && !strcmp(StationLog_Error(), "NO_DATA"));
    puts("PASS A3 history date, leap year, snapshot during append, fault and unset, end of data");

    connect_mock(0);
    assert(A3Upload_Unsealed() == 2U);
    cfg.brightness = 0;
    assert(!A3_Apply(&cfg));
    cfg.brightness = 45;
    cfg.dark_s = 45;
    assert(A3_Apply(&cfg));
    assert(!A3_Apply(&cfg)); /* stale edit */
    run_to(tick + 10U);
    assert(!A2Store_Count() && A3Upload_Unsealed() == 2U);
    cfg = *A3_Config();
    cfg.sample_s = 10;
    cfg.upload_min = 1;
    cfg.count = 0;
    assert(A3_Apply(&cfg));
    run_to(tick + 10U);
    assert(A2Store_Count() == 1 && !A3Upload_Unsealed());
    assert(A2Store_Get(0, &frozen) && frozen.total == 2 && frozen.rows[1].error == SP_TIMEOUT);
    cfg = *A3_Config();
    assert(cfg.version == 3U);
    memset(&time_rtc, 0, sizeof(time_rtc)); /* no backup rail */
    time_rtc.ISR = RTC_ISR_INITF;
    tick = elapsed_before_boot = 0;
    ++boot;
    Station_Init();
    assert(!StationTime_Utc() && !strcmp(StationTime_Source(), "UNSET"));
    assert(A3_Config()->version == 3 && A3_Config()->brightness == 45 && A3_Config()->dark_s == 45);
    assert(A3_Config()->sample_s == 10 && A3_Config()->upload_min == 1);
    assert(A2Store_Get(0, &expected[0]) && !strcmp(expected[0].id, frozen.id));
    assert(expected[0].total == frozen.total && expected[0].rows[0].utc == frozen.rows[0].utc);
    assert(A3History_Parse("20261214080003", &utc));
    A3History_Start(0, utc);
    while (!(rc = A3History_Step(&out))) assert(++steps < 120U);
    assert(rc == 1 && out.utc == utc && out.boot == FIRST_BOOT);
    puts("PASS A3 reject stale/invalid, display-only no seal, period switch, frozen identity, config and history survive RTC loss");
    /* Use real probe timeout handling. Verify a 1 min / 10 s window and
     * the active 10 s period, not just the persisted config structure. */
    run_to(59999U);
    assert(A2Store_Count() == 1U && A3Upload_Unsealed() == 6U);
    run_to(60010U);
    assert(A2Store_Count() == 2U && A3Upload_Unsealed() == 0U);
    assert(A2Store_Get(1, &frozen) && frozen.total == 6U);
    for (steps = 0; steps < 6U; ++steps) {
        assert(frozen.rows[steps].uptime_ms == 3000U + steps * 10000U);
        assert(!frozen.rows[steps].utc && frozen.rows[steps].error == SP_TX_TIMEOUT);
    }
    puts("PASS A3 10 s / 1 min, six timed requests and six durable probe faults without UTC");
    cfg.brightness = 60;
    fail_sync = 1;
    assert(!A3_Apply(&cfg));
    assert(!A3_Writable() && A3_Config()->brightness == 45 && A3_Config()->version == 3);
    assert(!A3_Apply(&cfg));
    puts("PASS A3 failed sync never reported applied, ambiguous state append blocked");
}

static void orphan(void)
{
    StationRecord r;
    FILINFO info;
    memset(&r, 0, sizeof(r));
    r.boot = 100; r.seq = 1;
    attach_image(FRESH_16);
    assert(StationLog_Begin() && A3History_CheckBinding());
    assert(StationLog_Write(&r));
    attach_image(REMOUNT);
    assert(StationLog_Begin() && !A3History_CheckBinding());
    assert(!strcmp(StationLog_Error(), "ACK MISSING"));
    assert(f_stat("0:/W2ACK", &info) != FR_OK);
    puts("PASS A3 orphan W2LOG detected without creating replacement binding");
}

/* A2's request() assumes a fixed 30 s schedule. Here the actual station
 * drives each edge after a live edit, using one known valid Modbus reply. */
static void timed_probe(uint32_t at)
{
    static const uint8_t frame[] = {1,3,8,0,0,1,2,0,0,0,0x46,0x6c,0x34};
    unsigned i, before = requests;
    run_to(at - 1U);
    assert(!de && requests == before);
    run_to(at);
    assert(de && requests == before + 1U);
    run_to(at + 2U);
    uart.SR = USART_SR_TXE;
    for (i=0; i<8; ++i) {
        assert(uart.CR1 & USART_CR1_TXEIE);
        USART2_IRQHandler();
        run_to(tick + 2U);
    }
    uart.SR = USART_SR_TC;
    USART2_IRQHandler();
    for (i=0; i<sizeof(frame); ++i) {
        run_to(tick + 2U);
        uart.SR = USART_SR_RXNE;
        uart.DR = frame[i];
        USART2_IRQHandler();
    }
    run_to(tick + 12U);
    idle();
    assert(saved == requests && responses == saved);
}

static void live_schedule(void)
{
    A3Config cfg;
    A2Batch check;
    A3Photo one, shot;
    StationRecord row;
    unsigned i, j;
    const uint32_t start = 1060000U;
    connect_mock(0);
    tick = mounts = requests = responses = saved = 0;
    gps_sent = gps_ack = gps_pending = 0;
    elapsed_before_boot = 300U; /* avoid the default 08:00 photo alarm */
    ++boot;
    memset(&time_rtc, 0, sizeof(time_rtc));
    time_rtc.ISR = RTC_ISR_INITF;
    memset(expected, 0, sizeof(expected));
    memset(received, 0, sizeof(received));
    memset(attempts, 0, sizeof(attempts));
    memset(done, 0, sizeof(done));
    Station_Init();
    command("TIME 20261214080500\r");
    assert(!strcmp(StationTime_Source(), "RTC"));
    for (i=0; i<36; ++i) request(i+1U);
    assert(A3Upload_Unsealed()==36 && !A2Store_Count());
    /* The two screen editors commit one parameter at a time. */
    run_to(start-5000U);
    cfg = *A3_Config();
    cfg.upload_min = 1;
    assert(A3_Apply(&cfg));
    run_to(tick+2U);
    assert(A2Store_Count()==1 && !A3Upload_Unsealed());
    /* Slot zero in the A2 fixture deliberately loses two packets; the
     * baseline already tests that case. Use clean deliveries here. */
    assert(A2Store_Get(0, &expected[1]) && expected[1].total==36);
    connect_mock(4);
    run_to(start);
    assert(attempts[1][0] && !done[1]);
    cfg = *A3_Config();
    cfg.sample_s = 10;
    assert(A3_Apply(&cfg));
    run_to(tick+10U);
    assert(A2Store_Get(0, &check) && !strcmp(check.id,expected[1].id) && check.total==36);
    assert(A3_Locate() && A3_Shoot(1));
    for (i=0; i<2; ++i) {
        uint32_t edge = start + i*60000U;
        for (j=0; j<6; ++j) {
            timed_probe(edge + 3000U + j*10000U);
            if (!i && j==1) {
                assert(!A3Cam_Busy() && !A3_Current()->queued && A3Cam_History(0,&one));
                assert(one.utc && one.slot==0 && A3_Shoot(4));
            }
        }
        run_to(edge+59999U);
        assert(done[1] && !A2Store_Count() && A3Upload_Unsealed()==6);
        run_to(edge+60000U);
        assert(A2Store_Count()==1 && A2Store_Get(0,&expected[i+2]));
        assert(expected[i+2].total==6 && !A3Upload_Unsealed());
        for (j=0; j<6; ++j) {
            row = expected[i+2].rows[j];
            assert(row.boot==boot && row.seq==37+i*6+j && !row.error);
            assert(row.uptime_ms==edge+3000U+j*10000U);
            assert(row.utc==START_UTC+300U+row.uptime_ms/1000U);
        }
    }
    timed_probe(start+123000U);
    run_to(start+127000U);
    assert(done[2] && done[3] && !A2Store_Count() && A3Upload_Unsealed()==1);
    for (i=1; i<4; ++i) for (j=0; j<expected[i].total; ++j) assert(attempts[i][j]==1);
    assert(!A3_Current()->queued && !A3Cam_Busy() && gps_ack==1 && gps_sent==1);
    for (i=0; i<4; ++i) {
        assert(A3Cam_History(i,&shot) && shot.group==one.group+1 && shot.slot==3-i);
        assert(shot.id==one.id+4-i && shot.utc && shot.bytes==59001);
    }
    assert(A3Cam_History(4,&shot) && shot.id==one.id && !A3Cam_History(5,&shot));
    assert(!A3Station_Stats()->missed && !A3Station_Stats()->lost);
    puts("PASS A3 live edits 30s/20m -> 30s/1m -> 10s/1m, O36 preserved, 36+6+6 valid S1 deliveries, O1");
    puts("PASS A3 timed sampling with GNSS fixture receipt and 1+4 indexed synthetic frames on RAM FAT32");
    cfg = *A3_Config();
    cfg.sample_s = 30;
    assert(A3_Apply(&cfg));
    connect_mock(0);
    run_to(tick+10U);
    cfg = *A3_Config();
    cfg.upload_min = 20;
    assert(A3_Apply(&cfg));
    run_to(tick+10U);
    assert(A2Store_Count()==1 && A2Store_Get(0,&check) && check.total==1 && check.rows[0].seq==49);
    timed_probe(start+153000U);
    assert(StationLog_ReadRecent(0,&row) && row.seq==50 && !row.error);
    reboot(300U+tick/1000U,50U);
    assert(A3_Config()->sample_s==30 && A3_Config()->upload_min==20 && A3_Config()->version==5);
    assert(A2Store_Count()==2 && A2Store_Get(0,&check) && check.total==1 && check.rows[0].seq==49);
    assert(A2Store_Get(1,&check) && check.total==1 && check.rows[0].seq==50);
    assert(A3Cam_History(4,&shot) && shot.id==one.id && !A3_Current()->queued);
    puts("PASS A3 restore 30s/20m, next request at 30s, config, tail and album survive remount");
}

/* Export only simulated records into an empty temporary directory supplied
 * by the host harness. All directory enumeration is on the in-memory FAT. */
static void export_fixture(const char *folder)
{
    DIR dir;
    FILINFO info;
    char name[64], dest[64];
    snprintf(name, sizeof(name), "0:/%s", folder);
    assert(f_opendir(&dir, name) == FR_OK);
    for (;;) {
        FILE *fp;
        FIL file;
        BYTE block[512];
        UINT n;
        assert(f_readdir(&dir, &info) == FR_OK);
        if (!info.fname[0]) break;
        snprintf(name, sizeof(name), "0:/%s/%s", folder, info.fname);
        snprintf(dest, sizeof(dest), "%s/%s", folder, info.fname);
        assert(f_open(&file, name, FA_READ) == FR_OK);
        assert(fopen_s(&fp, dest, "wbx") == 0);
        for (;;) {
            assert(f_read(&file, block, sizeof(block), &n) == FR_OK);
            if (!n) break;
            assert(fwrite(block, 1, n, fp) == n);
        }
        assert(!fclose(fp));
        assert(f_close(&file) == FR_OK);
    }
    assert(f_closedir(&dir) == FR_OK);
}

int main(int argc, char **argv)
{
    assert(original_sampler_scenario() == 0);
    puts("PASS A3 scheduler running A2 baseline, air boundary simulated");
    assert(disconnected == 2U && rechecked >= 2U && gps_sent == 1U && gps_ack == 1U);
    puts("PASS A3 reconnect after 38/40, query before repair, independent GNSS receipt during S1");
    if (argc == 2 && !strcmp(argv[1], "--fixture")) {
        unsigned slot;
        FILE *frames;
        char text[321];
        assert(fopen_s(&frames, "samples.jsonl", "wbx") == 0);
        for (slot = 0; slot < 40; ++slot) {
            assert(A2Wire_Sample(text, A2Air_Device(), expected[0].id, slot, 40, &expected[0].rows[slot]));
            assert(fputs(text, frames) >= 0 && fputc(10, frames) == 10);
        }
        assert(!fclose(frames));
        export_fixture("W2LOG");
        export_fixture("W2ACK");
    }
    history_and_settings();
    tick = 63007U; /* inject a late main-loop turn at a known request */
    Station_Poll();
    run_to(63120U);
    assert(A3Station_Stats()->late_ms == 7 && A3Station_Stats()->missed == 0);
    assert(A3Station_Stats()->boot == boot && A3Station_Stats()->air_gap_ms >= 2997U);
    assert(A3Station_Stats()->overflow == 2 && A3Station_Stats()->uart_errors == 3);
    puts("PASS A3 injected 7 ms lateness, Air service gap and diagnostic counters");
    orphan();
    live_schedule();
    return 0;
}

/* Simulated UART, RTC and RAM FAT32 based on the Station A1 test fixture.
 * The entire sampler, queue, journal, upload and wire path is production C.
 * Replace the Air boundary only; no ports, cards or MQTT sockets opened. */
#include "a2_air.h"
#include "a2_store.h"
#include "a2_wire.h"
#include "station.h"
#include "station_log.h"
#include "station_time.h"
#include "station_probe.h"
#include "log_ram.h"
#include "time_fake.h"
#include "probe/stm32f4xx_hal.h"
#undef HAL_GetTick

#define FIRST_BOOT 0xA1000001U
#define START_UTC 1797206400U /* Beijing 2026-12-14 08:00:00 */

TimeRcc time_rcc;
TimePwr time_pwr;
TimeRtc time_rtc;
FakeUsart uart;
uint32_t tick, mask_state, enabled_clocks;
static uint32_t boot = FIRST_BOOT, elapsed_before_boot;
static unsigned mounts, requests, responses, saved;
static int de;
static const char *input = "";
static char previous[256];

uint32_t HAL_GetTick(void) { return tick; }
uint32_t Board_Now(void) { return tick; }
uint32_t Board_Boot(void) { return boot; }
int Board_Char(void) { return *input ? (unsigned char)*input++ : -1; }

static void idle(void)
{
    assert(!de && !mask_state);
    assert(!(uart.CR1 & (USART_CR1_TXEIE | USART_CR1_TCIE | USART_CR1_RXNEIE)));
}

const char *Board_Mount(void)
{
    idle();
    attach_image(mounts++ ? REMOUNT : FRESH_32);
    return NULL;
}

void Board_Print(const char *line)
{
    idle();
    if (!strncmp(line, "[PREV]", 6)) snprintf(previous, sizeof(previous), "%s", line);
    if (!strncmp(line, "[SAMPLE]", 8)) ++responses;
    if (!strncmp(line, "[SAVED]", 7)) ++saved;
}

void Board_Line(unsigned row, const char *text, int alert)
{
    idle();
    assert(row < 12 && strlen(text) < 64U);
    (void)alert;
}

void HAL_GPIO_Init(int port, GPIO_InitTypeDef *pin)
{
    assert(enabled_clocks == 7);
    assert((port == GPIOD && pin->Pin == GPIO_PIN_4) ||
           (port == GPIOA && pin->Pin == (GPIO_PIN_2 | GPIO_PIN_3)));
}
void HAL_GPIO_WritePin(int port, int pin, int state)
{
    assert(port == GPIOD && pin == GPIO_PIN_4);
    if (state) { assert(!de); requests++; }
    de = state;
}
void HAL_NVIC_SetPriority(int irq, unsigned priority, unsigned sub_priority)
{
    assert(irq == USART2_IRQn && priority == 5 && !sub_priority);
}
void HAL_NVIC_EnableIRQ(int irq) { assert(irq == USART2_IRQn); }

static unsigned bcd(unsigned number) { return (number / 10U) * 16U + number % 10U; }

static void run_to(uint32_t end)
{
    assert(tick <= end);
    do {
        unsigned elapsed;
        if (tick < end) tick++;
        /* The independent simulated RTC stays powered through the reboot.
         * This scenario starts at UTC midnight and lasts less than an hour. */
        elapsed = elapsed_before_boot + tick / 1000U;
        assert(elapsed < 3600U);
        if (time_rtc.BKP18R) time_rtc.TR = bcd(elapsed / 60U) * 256U + bcd(elapsed % 60U);
        Station_Poll();
    } while (tick < end);
}

static void command(const char *text)
{
    int i;
    input = text;
    for (i = 0; i < 16 && *input; ++i) Station_Poll();
    assert(!*input);
}

static void request(unsigned seq)
{
    static const uint8_t expected[] = {1, 3, 0, 0, 0, 4, 0x44, 0x09};
    /* Two known Modbus vectors alternate, so a stale reading cannot pass. */
    static const uint8_t frames[][13] = {
        {1,3,8,1,0x73,0xff,0x85,3,0xe9,0,0x47,0x5e,0x8f},
        {1,3,8,0,0,1,2,0,0,0,0x46,0x6c,0x34}
    };
    unsigned i, before = responses;
    uint32_t due = 3000U + (seq - 1U) * 30000U;
    run_to(due - 1U);
    assert(!de && requests == before);
    run_to(due);
    assert(de && requests == before + 1U);
    run_to(due + 2U);
    uart.SR = USART_SR_TXE;
    for (i = 0; i < sizeof(expected); i++) {
        assert(!mask_state && (uart.CR1 & USART_CR1_TXEIE));
        USART2_IRQHandler();
        assert(uart.DR == expected[i] && de);
        run_to(tick + 2U);
    }
    assert(uart.CR1 & USART_CR1_TCIE);
    uart.SR |= USART_SR_TC;
    USART2_IRQHandler();
    assert(!de && (uart.CR1 & USART_CR1_RXNEIE));
    for (i = 0; i < sizeof(frames[0]); i++) {
        run_to(tick + 2U);
        assert(!mask_state && (uart.CR1 & USART_CR1_RXNEIE));
        uart.SR = USART_SR_RXNE;
        uart.DR = frames[seq % 2U][i];
        USART2_IRQHandler();
    }
    run_to(tick + 12U);
    idle();
    assert(responses == before + 1U && saved == responses);
}

/* The mock server loses slots 7 and 39 on the first pass despite giving
 * PUBACK for both. S1 reflects committed slots only. */
static A2Batch expected[4];
static unsigned attempts[4][40], negotiated, round_number, partial, done[4];
static uint64_t received[4];
static uint32_t session, ready_at;
static char reply[64];
static int tx;

int A2Air_Init(void) { return 1; }
void A2Air_Poll(uint32_t now) { (void)now; }
uint32_t A2Air_Session(void) { return session; }
const char *A2Air_Device(void) { return "ws_dev_demo"; }
const char *A2Air_State(void) { return session ? "ONLINE" : "CONNECT"; }

static void connect_mock(unsigned number)
{
    session = number;
    negotiated = 0;
    *reply = 0;
    tx = 0;
}

int A2Air_Send(const char *payload)
{
    char frame[321];
    unsigned i, slot;
    assert(session && strlen(payload) <= 320U && !*reply && !tx);
    ready_at = tick + 40U;
    tx = 1;
    assert(A2Wire_Cap(frame, A2Air_Device()));
    if (!strcmp(payload, frame)) {
        ++round_number;
        snprintf(reply, sizeof(reply), "S1_CAP:ws_dev_demo:40:320");
        return 1;
    }
    assert(negotiated);
    for (i = 0; i < 4; ++i) {
        const A2Batch *b = &expected[i];
        if (!b->total || !strstr(payload, b->id)) continue;
        assert(A2Wire_End(frame, A2Air_Device(), b->id, b->total));
        if (!strcmp(payload, frame)) {
            unsigned count = 0;
            for (slot = 0; slot < b->total; ++slot)
                if ((received[i] >> slot) & 1U) ++count;
            snprintf(reply, sizeof(reply), "S1:%s:%u:%u:%u:%02lx%08lx", b->id,
                (unsigned)b->total, count, count, (unsigned long)(received[i] >> 32),
                (unsigned long)(uint32_t)received[i]);
            if (!i && count == 38U) partial = 1;
            if (count == b->total) done[i] = 1;
            return 1;
        }
        for (slot = 0; slot < b->total; ++slot) {
            assert(A2Wire_Sample(frame, A2Air_Device(), b->id, slot, b->total, &b->rows[slot]));
            if (strcmp(frame, payload)) continue;
            assert(!((received[i] >> slot) & 1U)); /* never resend a confirmed row */
            ++attempts[i][slot];
            if (i || (slot != 7U && slot != 39U) || attempts[i][slot] > 1U)
                received[i] |= (uint64_t)1 << slot;
            return 1;
        }
    }
    fprintf(stderr, "Unexpected A2 payload: %s\n", payload);
    assert(0);
    return -1;
}

int A2Air_Result(void)
{
    if (!tx || tick < ready_at) return 0;
    tx = 0;
    return 1;
}

int A2Air_Read(char out[64])
{
    if (!*reply || tick < ready_at + 10U) return 0;
    if (!strncmp(reply, "S1_CAP:", 7)) negotiated = 1;
    memcpy(out, reply, strlen(reply) + 1U);
    *reply = 0;
    return 1;
}

static void reboot(unsigned elapsed, unsigned last)
{
    char key[40];
    snprintf(key, sizeof(key), "%08lX/%u ", (unsigned long)boot, last);
    connect_mock(0);
    *previous = 0;
    elapsed_before_boot = elapsed;
    tick = 0;
    ++boot;
    Station_Init();
    assert(strstr(previous, key));
    assert(StationTime_Utc() == START_UTC + elapsed);
}

static void history(unsigned n)
{
    StationRecord row;
    unsigned i;
    for (i = 0; i < n; ++i) {
        unsigned seq = i < 80 ? i + 1U : i - 79U;
        assert(StationLog_ReadRecent(n - 1U - i, &row));
        assert(!StationLog_Skipped());
        assert(row.boot == FIRST_BOOT + (i >= 80U) && row.seq == seq && !row.error);
        assert(row.uptime_ms == 3000U + (seq - 1U) * 30000U);
        assert(row.utc == START_UTC + i * 30U + 3U);
        if (seq % 2U) assert(row.temp_x10 == 258 && !row.water_x10 && !row.ec && row.ph_x10 == 70);
        else assert(row.temp_x10 == -123 && row.water_x10 == 371 && row.ec == 1001 && row.ph_x10 == 71);
    }
    assert(!StationLog_ReadRecent(n, &row));
}

int main(void)
{
    unsigned seq, slot;
    A2Batch pending;
    setvbuf(stdout, NULL, _IONBF, 0);
    time_rcc.BDCR = RCC_BDCR_LSEON | RCC_BDCR_LSERDY;
    time_rtc.ISR = RTC_ISR_INITF;
    Station_Init();
    command("TIME 20261214080000\r");
    assert(StationTime_Utc() == START_UTC && !strcmp(StationTime_Source(), "RTC"));
    for (seq = 1; seq <= 80U; ++seq) {
        request(seq);
        if (seq % 40U == 0) {
            unsigned n = seq / 40U;
            run_to(n * 1200000U - 1U);
            assert(A2Store_Count() == n - 1U);
            run_to(n * 1200000U + 20U);
            assert(A2Store_Count() == n);
            assert(A2Store_Get(n - 1U, &expected[n - 1U]));
            assert(expected[n - 1U].total == 40U && expected[n - 1U].rows[0].seq == seq - 39U);
        }
    }
    assert(!round_number && requests == 80U && saved == 80U);
    history(80U);
    puts("PASS A2 two offline 20-minute windows, 80/80, RTC and RAM FAT32 readback");

    reboot(2400U, 80U);
    assert(A2Store_Count() == 2U && A2Store_Get(0, &pending));
    assert(!strcmp(pending.id, expected[0].id));
    connect_mock(1);
    for (seq = 1; seq <= 5U; ++seq) request(seq);
    run_to(145000U);
    assert(partial && done[0] && done[1] && !A2Store_Count());
    for (slot = 0; slot < 40; ++slot) {
        assert(attempts[0][slot] == ((slot == 7 || slot == 39) ? 2U : 1U));
        assert(attempts[1][slot] == 1U);
    }
    history(85U);
    puts("PASS A2 reboot, S1 capability, 38/40 then only slots 7+39, 40/40, sampling during LTE");

    connect_mock(0);
    command("U\r");
    run_to(145100U);
    assert(A2Store_Count() == 1U && A2Store_Get(0, &expected[2]) && expected[2].total == 5U);
    connect_mock(2);
    request(6);
    run_to(165000U);
    assert(done[2] && !A2Store_Count());
    reboot(2565U, 6U);
    run_to(100U);
    assert(A2Store_Count() == 1U && A2Store_Get(0, &expected[3]));
    assert(expected[3].total == 1U && expected[3].rows[0].seq == 6U);
    connect_mock(3);
    request(1);
    run_to(14000U);
    assert(done[3] && !A2Store_Count() && round_number >= 3U);
    assert(mounts == 3 && saved == 87U && requests == saved);
    puts("PASS A2 manual 5-slot batch, recovery of unsealed tail, no replay of completed batches");
    return 0;
}

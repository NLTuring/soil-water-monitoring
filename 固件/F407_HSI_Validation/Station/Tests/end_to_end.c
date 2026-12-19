/* A1 host test. Only the board, STM32 registers, probe wire and in-memory
 * disk are simulated. All scheduler, protocol, time, journal and FatFs
 * logic are the same compilation units used by the firmware. */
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
static char screen[12][64], status[256], readback[256];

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

/* Print a compact trace of the actual serial messages. */
void Board_Print(const char *line)
{
    idle();
    if (!strncmp(line, "[STATUS]", 8)) snprintf(status, sizeof(status), "%s", line);
    if (!strncmp(line, "[READ]", 6)) snprintf(readback, sizeof(readback), "%s", line);
    if (!strncmp(line, "[SAMPLE]", 8)) {
        ++responses;
        if (responses > 1 && responses < 40) return;
    }
    if (!strncmp(line, "[SAVED]", 7)) {
        ++saved;
        if (saved > 1 && saved < 40) return;
    }
    for (; *line; line++) if (*line != '\r') putchar(*line);
}

void Board_Line(unsigned row, const char *text, int alert)
{
    idle();
    assert(row < 12 && strlen(text) < sizeof(screen[row]));
    (void)alert;
    snprintf(screen[row], sizeof(screen[row]), "%s", text);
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

static void request(unsigned seq, unsigned fault, int sync_fault)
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
    if (fault == SP_TIMEOUT) {
        run_to(tick + 500U);
    } else {
        for (i = 0; i < sizeof(frames[0]); i++) {
            run_to(tick + 2U);
            assert(!mask_state && (uart.CR1 & USART_CR1_RXNEIE));
            uart.SR = USART_SR_RXNE;
            uart.DR = frames[seq % 2U][i];
            if (fault == SP_CRC && i == 8U) uart.DR ^= 1U;
            USART2_IRQHandler();
        }
        run_to(tick + 11U);
        assert(responses == before);
        fail_sync = sync_fault;
        run_to(tick + 1U);
    }
    idle();
    assert(responses == before + 1U && !fail_sync);
    if (fault) assert(!strcmp(screen[5], "NO VALID READING") && !*screen[6]);
}

static void verify_history(unsigned later)
{
    unsigned i;
    StationRecord row;
    for (i = 0; i < 40 + later; i++) {
        unsigned after = i >= 40;
        unsigned seq = after ? i - 39 : i + 1;
        unsigned error = after && seq == 1 ? SP_CRC : after && seq == 2 ? SP_TIMEOUT : SP_OK;
        assert(StationLog_ReadRecent(39 + later - i, &row));
        assert(!StationLog_Skipped());
        assert(row.boot == FIRST_BOOT + after && row.seq == seq && row.error == error);
        assert(row.uptime_ms == 3000U + 30000U * (seq - 1U));
        /* The acquisition timestamp must remain exact after a 500 ms timeout. */
        assert(START_UTC + 3U + i * 30U == row.utc);
        if (error) assert(!row.temp_x10 && !row.water_x10 && !row.ec && !row.ph_x10);
        else if (seq % 2U) assert(row.temp_x10 == 258 && !row.water_x10 && !row.ec && row.ph_x10 == 70);
        else assert(row.temp_x10 == -123 && row.water_x10 == 371 && row.ec == 1001 && row.ph_x10 == 71);
    }
    assert(!StationLog_ReadRecent(i, &row) && !strcmp(StationLog_Error(), "NO_DATA"));
}

int main(void)
{
    unsigned seq;
    setvbuf(stdout, NULL, _IONBF, 0);
    time_rcc.BDCR = RCC_BDCR_LSEON | RCC_BDCR_LSERDY;
    time_rtc.ISR = RTC_ISR_INITF;
    Station_Init();
    assert(!strcmp(StationTime_Source(), "UNSET") && uart.BRR == 7500U);
    command("TIME 20261214080000\r");
    assert(StationTime_Utc() == START_UTC && !strcmp(StationTime_Source(), "RTC"));
    for (seq = 1; seq <= 40U; ++seq) request(seq, SP_OK, 0);
    run_to(1200000U);
    command("S\rR\r");
    assert(strstr(status, "saved=40 queued=0 dropped=0 missed=0"));
    assert(strstr(readback, "A1000001/40") && strstr(readback, "2026-12-14 08:19:33"));
    assert(saved == 40 && requests == 40 && mounts == 1);
    assert(!strcmp(screen[5], "T -12.3 W 37.1") && !strcmp(screen[6], "EC 1001 PH 7.1"));
    verify_history(0);

    /* Reinitialize the application, remount the same image and restore RTC. */
    elapsed_before_boot = 1200U;
    tick = 0;
    boot++;
    memset(screen, 0, sizeof(screen));
    Station_Init();
    assert(StationTime_Utc() == START_UTC + 1200U && !strcmp(StationTime_Source(), "RTC"));
    assert(!strcmp(screen[10], "PREV 40 OK") && !strcmp(screen[11], "2026-12-14 08:19:33"));
    assert(!strcmp(StationLog_File(), SECOND));
    verify_history(0);
    request(1U, SP_CRC, 0);
    request(2U, SP_TIMEOUT, 0);
    request(3U, SP_OK, 1); /* lose sync confirmation, wait for the 15 second retry */
    assert(saved == 42 && strstr(status, "tf=WRITE_SYNC") && strstr(status, "queued=1"));
    run_to(tick + 14999U);
    assert(mounts == 2 && saved == 42);
    run_to(tick + 1U);
    run_to(tick);
    assert(mounts == 3 && saved == 43);
    request(4U, SP_OK, 0);
    command("S\rR\r");
    assert(saved == 44 && requests == 44 && responses == 44);
    assert(strstr(status, "saved=4 queued=0 dropped=0 missed=0"));
    assert(strstr(readback, "A1000002/4") && strstr(readback, "2026-12-14 08:21:33"));
    verify_history(4);
    puts("PASS A1 simulated FAT32: 40/40 in 20 min, reboot, CRC and timeout records, "
         "sync retry, 44 distinct records verified");

    /* V2.0 ties VBAT to +3V3. Cut that supply AFTER a confirmed write.
     * Keep the card, but clear all emulated backup-domain registers. */
    tick = elapsed_before_boot = 0;
    boot++;
    memset(&time_rtc, 0, sizeof(time_rtc));
    memset(&time_rcc, 0, sizeof(time_rcc));
    memset(&time_pwr, 0, sizeof(time_pwr));
    memset(screen, 0, sizeof(screen));
    Station_Init();
    assert(!strcmp(StationTime_Source(), "UNSET") && !StationTime_Utc());
    assert(!strcmp(screen[10], "PREV 4 OK") && !strcmp(screen[11], "2026-12-14 08:21:33"));
    verify_history(4);
    request(1U, SP_OK, 0);
    command("R\r");
    assert(strstr(readback, "A1000003/1") && strstr(readback, "utc=0 "));
    command("TIME 20261214090000\r");
    assert(!strcmp(StationTime_Source(), "SOFT"));
    request(2U, SP_OK, 0);
    {
        StationRecord r;
        assert(StationLog_ReadRecent(0, &r) && r.boot == boot && r.seq == 2 && r.utc > START_UTC);
        assert(StationLog_ReadRecent(1, &r) && r.boot == boot && r.seq == 1 && !r.utc);
        assert(StationLog_ReadRecent(2, &r) && r.boot == boot - 1U && r.seq == 4 && r.utc == START_UTC + 1293U);
        assert(StationLog_ReadRecent(45, &r) && r.boot == FIRST_BOOT && r.seq == 1);
        assert(!StationLog_ReadRecent(46, &r) && !strcmp(StationLog_Error(), "NO_DATA"));
    }
    puts("PASS cold boot: previous 44 retained, UNSET sample, manual time, 46 total");
    return 0;
}

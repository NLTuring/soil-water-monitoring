/* Host test. Compile together with station_time.c and -DSTATION_TIME_TEST.
 * Tests emulate register state, not the physical oscillator or battery. */
#include "station_time.h"
#include "time_fake.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>

TimeRcc time_rcc;
TimePwr time_pwr;
TimeRtc time_rtc;
static uint32_t tick, step;

uint32_t HAL_GetTick(void)
{
    uint32_t now = tick;
    tick += step;
    return now;
}

static void wait_ms(uint32_t ms)
{
    tick += ms;
    StationTime_Poll(tick);
}

static void check(const char *source, const char *local)
{
    char out[20];
    StationTime_Format(StationTime_Utc(), out);
    assert(strcmp(StationTime_Source(), source) == 0);
    assert(strcmp(out, local) == 0);
}

static void software(void)
{
    static const char *const invalid[] = {
        NULL, "", "2026121407450", "202612140745010", "20261A14074500",
        "20001231235959", "21000101000000", "20260001010000", "20261301010000",
        "20260229000000", "20260431000000", "20261200000000", "20261201240000",
        "20261201016000", "20261201010060"
    };
    size_t i;
    tick = 0xffffff00U;
    StationTime_Init();
    check("UNSET", "---------- --:--:--");
    assert(StationTime_Utc() == 0U && RCC->BDCR == RCC_BDCR_LSEON);
    assert(StationTime_SetLocal("20261214084500"));
    for (i = 0; i < sizeof(invalid) / sizeof(invalid[0]); ++i)
        assert(!StationTime_SetLocal(invalid[i]));
    assert(StationTime_Utc() == 1797209100U);
    StationTime_Poll(tick - 1U);
    wait_ms(999);
    check("SOFT", "2026-12-14 08:45:00");
    wait_ms(1);
    check("SOFT", "2026-12-14 08:45:01");
    assert(StationTime_SetLocal("20240228235959"));
    wait_ms(1000);
    check("SOFT", "2024-02-29 00:00:00");
    wait_ms(86400000);
    check("SOFT", "2024-03-01 00:00:00");
    assert(StationTime_SetLocal("20991231235959"));
    wait_ms(1000);
    check("UNSET", "---------- --:--:--");
    assert(StationTime_SetLocal("20261231235959"));
    wait_ms(1000);
    check("SOFT", "2027-01-01 00:00:00");
    StationTime_Init();
    assert(StationTime_Utc() == 0U);
}

/* Independent day-by-day sequence, including UTC 2000-12-31. */
static void calendar(void)
{
    static const unsigned days[] = {31,28,31,30,31,30,31,31,30,31,30,31};
    unsigned y, m, d;
    uint32_t utc = 978278400U;
    char input[15], output[20];
    for (y = 2001; y < 2100; ++y) {
        for (m = 1; m <= 12; ++m) {
            unsigned n = days[m - 1] + ((m == 2 && y % 4 == 0) ? 1U : 0U);
            for (d = 1; d <= n; ++d) {
                snprintf(input, sizeof input, "%04u%02u%02u000000", y, m, d);
                snprintf(output, sizeof output, "%04u-%02u-%02u 00:00:00", y, m, d);
                assert(StationTime_SetLocal(input));
                assert(StationTime_Utc() == utc);
                check("SOFT", output);
                utc += 86400U;
            }
        }
    }
    assert(utc == 4102416000U);
}

static void hardware(void)
{
    uint32_t signature;
    RTC->ISR = RTC_ISR_INITF;
    assert(StationTime_SetLocal("20261214074500"));
    RCC->BDCR |= RCC_BDCR_LSERDY;
    wait_ms(1000);
    check("RTC", "2026-12-14 07:45:01");
    assert(RTC->TR == 0x234501U && RTC->DR == 0x26f213U);
    assert(RTC->PRER == 0x007f00ffU && RTC->WPR == 0xffU);
    assert(!(PWR->CR & PWR_CR_DBP) && !(RTC->ISR & RTC_ISR_INIT));
    assert(RTC->BKP18R && RTC->BKP19R == ~RTC->BKP18R);
    ++RTC->TR;
    wait_ms(1000);
    check("RTC", "2026-12-14 07:45:02");
    StationTime_Init();
    check("RTC", "2026-12-14 07:45:02");
    wait_ms(3000);
    check("SOFT", "2026-12-14 07:45:05");

    RTC->TR = 0x23451aU; /* malformed BCD */
    StationTime_Init();
    assert(StationTime_Utc() == 0U);
    RTC->TR = 0x234502U;
    RTC->BKP19R ^= 1U;
    signature = RTC->BKP19R;
    StationTime_Init();
    assert(StationTime_Utc() == 0U);
    assert(StationTime_SetLocal("20261214074500"));
    check("SOFT", "2026-12-14 07:45:00");
    assert(RTC->BKP19R == signature && RTC->TR == 0x234502U);
    RTC->BKP19R ^= 1U;
    RTC->BKP18R = 0;
    StationTime_Init();
    assert(StationTime_Utc() == 0U);
    assert(StationTime_SetLocal("20010101000000"));
    check("RTC", "2001-01-01 00:00:00");
    StationTime_Init();
    check("RTC", "2001-01-01 00:00:00");
    RCC->BDCR &= ~RCC_BDCR_LSERDY;
    wait_ms(1000);
    check("SOFT", "2001-01-01 00:00:01");

    RCC->BDCR |= RCC_BDCR_LSERDY;
    RTC->ISR = 0U;
    step = 1;
    assert(StationTime_SetLocal("20261214084500"));
    step = 0;
    check("SOFT", "2026-12-14 08:45:00");
    assert(RTC->BKP18R == 0U && !(PWR->CR & PWR_CR_DBP));
    assert(!(RTC->ISR & RTC_ISR_INIT) && RTC->WPR == 0xffU);
    RCC->BDCR = 0x8200U; /* LSI already selected */
    StationTime_Init();
    assert(StationTime_SetLocal("20261214084500"));
    check("SOFT", "2026-12-14 08:45:00");
    assert(RCC->BDCR == 0x8200U);
}

int main(void)
{
    software();
    calendar();
    hardware();
    puts("station_time PASS: 36159 local dates, rollover, invalid input, RTC restore and fallback");
    return 0;
}

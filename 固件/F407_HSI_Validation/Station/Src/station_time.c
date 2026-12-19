#include "station_time.h"
#ifdef STATION_TIME_TEST
#include "time_fake.h"
#else
#include "stm32f4xx_hal.h"
#endif
#include <string.h>

/* UTC calendar in the LSE powered RTC. SysTick only bridges missing hardware
 * during this boot; never derive a date from a build time or a FAT timestamp. */
#define DAY_SECONDS 86400U
#define BEIJING (8U * 3600U)
#define Y2000 946684800U
#define MIN_UTC (978307200U - BEIJING)   /* local 2001-01-01 */
#define END_UTC (4102444800U - BEIJING)  /* local 2100-01-01 (exclusive) */
#define TAG 0x53545531U                  /* STU1: station calendar UTC v1 */
#define DIVIDERS ((127U << 16) | 255U)

typedef struct { unsigned y, mo, d, h, mi, s; } Calendar;
typedef enum { UNKNOWN, SOFTWARE, HARDWARE } Source;
static Source source;
static uint32_t seconds, tick_anchor, checked_ms, advanced_ms;
static int pending_write, restore;

static unsigned month_days(unsigned y, unsigned m)
{
    static const unsigned char days[12] = {31,28,31,30,31,30,31,31,30,31,30,31};
    return days[m - 1U] + ((m == 2U && y % 4U == 0U) ? 1U : 0U);
}

static uint32_t encode(const Calendar *c)
{
    unsigned n, days = 0;
    if (c->y < 2000U || c->y >= 2100U || c->mo < 1U || c->mo > 12U ||
        c->d < 1U || c->d > month_days(c->y, c->mo) ||
        c->h >= 24U || c->mi >= 60U || c->s >= 60U) return 0;
    for (n = 2000U; n < c->y; ++n) days += (n % 4U == 0U) ? 366U : 365U;
    for (n = 1U; n < c->mo; ++n) days += month_days(c->y, n);
    return Y2000 + (days + c->d - 1U) * DAY_SECONDS +
           c->h * 3600U + c->mi * 60U + c->s;
}

static void decode(uint32_t t, Calendar *c)
{
    uint32_t days = (t - Y2000) / DAY_SECONDS;
    unsigned n;
    for (c->y = 2000U; ; ++c->y) {
        n = (c->y % 4U == 0U) ? 366U : 365U;
        if (days < n) break;
        days -= n;
    }
    for (c->mo = 1U; days >= month_days(c->y, c->mo); ++c->mo)
        days -= month_days(c->y, c->mo);
    c->d = days + 1U;
    c->h = t / 3600U % 24U;
    c->mi = t / 60U % 60U;
    c->s = t % 60U;
}

static void put_pair(char *out, unsigned n)
{
    out[0] = (char)('0' + n / 10U);
    out[1] = (char)('0' + n % 10U);
}

void StationTime_Format(uint32_t utc, char out[20])
{
    Calendar c;
    memcpy(out, "---------- --:--:--", 20U);
    if (utc < MIN_UTC || utc >= END_UTC) return;
    decode(utc + BEIJING, &c);
    put_pair(out, c.y / 100U);
    put_pair(out + 2, c.y % 100U);
    put_pair(out + 5, c.mo);
    put_pair(out + 8, c.d);
    put_pair(out + 11, c.h);
    put_pair(out + 14, c.mi);
    put_pair(out + 17, c.s);
}

static int valid(uint32_t t) { return t >= MIN_UTC && t < END_UTC; }
static unsigned bcd(unsigned n) { return ((n / 10U) << 4) | (n % 10U); }
static unsigned binary(unsigned v)
{
    if ((v & 15U) > 9U || (v >> 4) > 9U) return 100U;
    return (v >> 4) * 10U + (v & 15U);
}

static int unlock_domain(void)
{
    uint32_t start = HAL_GetTick();
    PWR->CR |= PWR_CR_DBP;
    while (!(PWR->CR & PWR_CR_DBP))
        if (HAL_GetTick() - start >= 5U) return 0;
    return 1;
}

/* No backup domain reset. An existing LSI/HSE selection or external bypass
 * is left alone. Never wait for the slow crystal in the probe service loop. */
static int rtc_ready(void)
{
    uint32_t bd = RCC->BDCR;
    uint32_t sel = bd & RCC_BDCR_RTCSEL;
    if ((sel && sel != RCC_BDCR_RTCSEL_0) || (bd & RCC_BDCR_LSEBYP)) return 0;
    if (!(bd & RCC_BDCR_LSEON)) {
        if (unlock_domain()) {
            RCC->BDCR |= RCC_BDCR_LSEON;
            PWR->CR &= ~PWR_CR_DBP;
        }
        return 0;
    }
    if (!(bd & RCC_BDCR_LSERDY)) return 0;
    if (!sel || !(bd & RCC_BDCR_RTCEN)) {
        if (!unlock_domain()) return 0;
        RCC->BDCR |= RCC_BDCR_RTCSEL_0 | RCC_BDCR_RTCEN;
        PWR->CR &= ~PWR_CR_DBP;
    }
    return (RCC->BDCR & (RCC_BDCR_RTCSEL | RCC_BDCR_RTCEN)) ==
           (RCC_BDCR_RTCSEL_0 | RCC_BDCR_RTCEN);
}

static int owned(void) { return RTC->BKP18R == TAG && RTC->BKP19R == ~TAG; }

static uint32_t rtc_read(void)
{
    Calendar c;
    uint32_t tr, dr;
    unsigned attempt;
    if (!owned() || (RTC->ISR & RTC_ISR_INIT) || RTC->PRER != DIVIDERS ||
        (RTC->CR & (RTC_CR_FMT | RTC_CR_BYPSHAD)) != RTC_CR_BYPSHAD) return 0;
    /* ES0182 2.9.2: bypass shadow, and reject an unstable pair at rollover. */
    for (attempt = 0U; attempt < 3U; ++attempt) {
        tr = RTC->TR;
        dr = RTC->DR;
        if (tr != RTC->TR || dr != RTC->DR) continue;
        c.y = 2000U + binary((dr >> 16) & 255U);
        c.mo = binary((dr >> 8) & 31U);
        c.d = binary(dr & 63U);
        c.h = binary((tr >> 16) & 63U);
        c.mi = binary((tr >> 8) & 127U);
        c.s = binary(tr & 127U);
        return encode(&c);
    }
    return 0;
}

static int rtc_write(uint32_t t)
{
    Calendar c;
    uint32_t start;
    unsigned weekday;
    int ok = 0;
    /* Reserve only BKP18/19 for this calendar. Preserve foreign signatures. */
    if (!owned() && (RTC->BKP18R != 0U ||
        (RTC->BKP19R != 0U && RTC->BKP19R != ~TAG))) return 0;
    if (!unlock_domain()) return 0;
    RTC->BKP18R = 0U;
    RTC->BKP19R = 0U;
    RTC->WPR = 0xCAU;
    RTC->WPR = 0x53U;
    RTC->ISR |= RTC_ISR_INIT;
    start = HAL_GetTick();
    while (!(RTC->ISR & RTC_ISR_INITF))
        if (HAL_GetTick() - start >= 10U) goto done;
    decode(t, &c);
    weekday = (t / DAY_SECONDS + 3U) % 7U + 1U;  /* Monday=1 */
    RTC->CR = (RTC->CR & ~RTC_CR_FMT) | RTC_CR_BYPSHAD;
    RTC->PRER = 255U;
    RTC->PRER = DIVIDERS;
    RTC->TR = (bcd(c.h) << 16) | (bcd(c.mi) << 8) | bcd(c.s);
    RTC->DR = (bcd(c.y - 2000U) << 16) | (weekday << 13) | (bcd(c.mo) << 8) | bcd(c.d);
    ok = 1;
done:
    RTC->ISR &= ~RTC_ISR_INIT;
    RTC->WPR = 0xFFU;
    if (ok) {
        RTC->BKP19R = ~TAG;
        RTC->BKP18R = TAG;
        ok = owned();
    }
    PWR->CR &= ~PWR_CR_DBP;
    return ok;
}

void StationTime_Init(void)
{
    RCC->APB1ENR |= RCC_APB1ENR_PWREN;
    (void)RCC->APB1ENR;
    source = UNKNOWN;
    seconds = 0;
    pending_write = 0;
    restore = 1;
    checked_ms = HAL_GetTick() - 250U;
    StationTime_Poll(HAL_GetTick());
}

static void advance_soft(uint32_t now_ms)
{
    uint32_t age, elapsed;
    if (source == HARDWARE) {
        source = SOFTWARE;
        tick_anchor = advanced_ms;
    }
    age = now_ms - tick_anchor;
    if (age < 0x80000000U && age >= 1000U) {
        elapsed = age / 1000U;
        tick_anchor += elapsed * 1000U;
        seconds += elapsed;
        if (!valid(seconds)) { source = UNKNOWN; seconds = 0; pending_write = 0; }
    }
}

void StationTime_Poll(uint32_t now_ms)
{
    uint32_t age, t;
    if (source == SOFTWARE) advance_soft(now_ms);
    age = now_ms - checked_ms;
    if (age < 250U || age >= 0x80000000U) return;
    checked_ms = now_ms;
    if (!rtc_ready()) {
        if (source == HARDWARE) advance_soft(now_ms);
        return;
    }
    if (pending_write) {
        pending_write = 0;
        if (!rtc_write(seconds)) return;
        source = HARDWARE;
        advanced_ms = now_ms;
        return;
    }
    if (!restore && source != HARDWARE) return;
    restore = 0;
    t = rtc_read();
    if (valid(t) && (source != HARDWARE || t > seconds)) {
        seconds = t;
        source = HARDWARE;
        advanced_ms = now_ms;
    } else if (source == HARDWARE && now_ms - advanced_ms >= 3000U) {
        /* No calendar progress: continue the known time on this boot only. */
        advance_soft(now_ms);
    }
}

int StationTime_SetLocal(const char *digits)
{
    unsigned n, fields[7];
    Calendar c;
    uint32_t local, now;
    if (!digits || strlen(digits) != 14U) return 0;
    for (n = 0; n < 14U; ++n)
        if (digits[n] < '0' || digits[n] > '9') return 0;
    for (n = 0; n < 7U; ++n)
        fields[n] = (unsigned)(digits[2U*n]-'0') * 10U + (unsigned)(digits[2U*n+1U]-'0');
    c.y = fields[0] * 100U + fields[1];
    c.mo = fields[2]; c.d = fields[3]; c.h = fields[4]; c.mi = fields[5]; c.s = fields[6];
    local = encode(&c);
    if (local < MIN_UTC + BEIJING || local >= END_UTC + BEIJING) return 0;
    now = HAL_GetTick();
    seconds = local - BEIJING;
    tick_anchor = now;
    source = SOFTWARE;
    restore = 0;
    pending_write = 1;
    checked_ms = now - 250U;
    StationTime_Poll(now);
    return 1;
}

uint32_t StationTime_Utc(void) { return seconds; }

uint32_t StationTime_Capture(uint32_t now_ms)
{
    /* Slow operations such as timeout recovery can move the polling phase.
     * Re-read the live calendar before the request, even inside a 250 ms slot. */
    if (source == HARDWARE) {
        checked_ms = now_ms - 250U;
        StationTime_Poll(now_ms);
    } else if (source == SOFTWARE) advance_soft(now_ms);
    return seconds;
}

const char *StationTime_Source(void)
{
    return source == HARDWARE ? "RTC" : (source == SOFTWARE ? "SOFT" : "UNSET");
}

#ifndef STATION_TIME_FAKE_H
#define STATION_TIME_FAKE_H
#include <stdint.h>

typedef struct { uint32_t APB1ENR, BDCR; } TimeRcc;
typedef struct { uint32_t CR; } TimePwr;
typedef struct { uint32_t TR, DR, CR, ISR, PRER, WPR, BKP18R, BKP19R; } TimeRtc;
extern TimeRcc time_rcc;
extern TimePwr time_pwr;
extern TimeRtc time_rtc;
#define RCC (&time_rcc)
#define RTC (&time_rtc)
#define PWR (&time_pwr)
#define RCC_APB1ENR_PWREN (1U << 28)
#define PWR_CR_DBP (1U << 8)
#define RCC_BDCR_LSEON 1U
#define RCC_BDCR_LSERDY 2U
#define RCC_BDCR_LSEBYP 4U
#define RCC_BDCR_RTCSEL (3U << 8)
#define RCC_BDCR_RTCSEL_0 (1U << 8)
#define RCC_BDCR_RTCEN (1U << 15)
#define RTC_CR_FMT (1U << 6)
#define RTC_CR_BYPSHAD (1U << 5)
#define RTC_ISR_INIT (1U << 7)
#define RTC_ISR_INITF (1U << 6)
uint32_t HAL_GetTick(void);

#endif

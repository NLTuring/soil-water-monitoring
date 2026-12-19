#ifndef STATION_TIME_H
#define STATION_TIME_H

#include <stdint.h>

/* Main loop only. Init after HAL_Init and clock setup. Call Poll at least
 * once per second. A valid timestamp is UTC in whole Unix seconds. */
void StationTime_Init(void);
void StationTime_Poll(uint32_t now_ms);
uint32_t StationTime_Utc(void);                   /* 0 until set */
uint32_t StationTime_Capture(uint32_t now_ms);    /* refresh at the acquisition edge */
const char *StationTime_Source(void);            /* UNSET, SOFT, RTC */
int StationTime_SetLocal(const char *digits);    /* Beijing YYYYMMDDhhmmss, 1 if accepted */
void StationTime_Format(uint32_t utc, char out[20]); /* Beijing YYYY-MM-DD HH:MM:SS */

#endif

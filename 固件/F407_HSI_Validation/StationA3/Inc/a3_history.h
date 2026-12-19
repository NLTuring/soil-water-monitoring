#ifndef A3_HISTORY_H
#define A3_HISTORY_H
#include "station_log.h"
/* Serialized main-loop cursor. Zero cutoff includes unset records. Otherwise
 * count only dated rows <= cutoff, newest physical record first. */
void A3History_Start(uint32_t back, uint32_t before_utc);
int A3History_Step(StationRecord *out); /* 0 busy, 1 found, -1 NO_DATA / I/O */
void A3History_Cancel(void);
int A3History_CheckBinding(void);
int A3History_Ready(void);
int A3History_Parse(const char *digits, uint32_t *utc); /* Beijing, no RTC writes */
#endif

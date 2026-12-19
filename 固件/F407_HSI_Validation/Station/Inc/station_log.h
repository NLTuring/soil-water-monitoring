#ifndef STATION_LOG_H
#define STATION_LOG_H
#include <stdint.h>

typedef struct {
    uint32_t boot, seq, utc, uptime_ms; /* utc = Unix seconds, 0 = clock not set */
    int16_t temp_x10;
    uint16_t water_x10, ec, ph_x10, error; /* error = 0 for a valid reading */
} StationRecord;

/* Serialize all calls in the main loop. Begin after mounting drive 0.
 * File creation is deferred until the first write. Never reuses a name.
 * Remount and Begin after an I/O failure, then retry the same record.
 * reverse_index = 0 means the latest CRC-valid record on this card. */
int StationLog_Begin(void);
int StationLog_Write(const StationRecord *r);
int StationLog_ReadRecent(uint32_t reverse_index, StationRecord *r);
const char *StationLog_File(void);
const char *StationLog_Error(void);
uint32_t StationLog_Skipped(void); /* bad / partial records in last history query */

#endif

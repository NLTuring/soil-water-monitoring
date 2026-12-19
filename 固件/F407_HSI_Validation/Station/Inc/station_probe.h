#ifndef STATION_PROBE_H
#define STATION_PROBE_H

#include <stdint.h>

/* On failure all four measurements are zero. Always check error first.
 * Keep error codes stable: they also appear in the TF journal. */
typedef struct {
    int16_t temp_x10;
    uint16_t water_x10, ec, ph_x10, error;
} ProbeReading;

enum {
    SP_OK = 0, SP_TIMEOUT = 1, SP_CRC = 2, SP_LENGTH = 3, SP_HEADER = 4,
    SP_UART = 5, SP_FRAME_GAP = 6, SP_TX_TIMEOUT = 7, SP_EXCEPTION = 8
};

void StationProbe_Init(void);
/* Called by the scheduler once per sample. Returns 0 if one is pending. */
int StationProbe_Start(uint32_t now_ms);
/* Poll continuously. Returns 1 exactly once per accepted request, even for faults. */
int StationProbe_Poll(uint32_t now_ms, ProbeReading *out);
const char *StationProbe_Error(uint16_t error);

#endif

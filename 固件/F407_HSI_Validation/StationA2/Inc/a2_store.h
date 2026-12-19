#ifndef A2_STORE_H
#define A2_STORE_H
#include "station_log.h"
#include <stdint.h>

typedef struct {
    char id[17];
    uint32_t total, valid;
    uint64_t mask;
    StationRecord rows[40];
} A2Batch;

/* Single main-loop owner. Call Begin after StationLog_Begin on each mount.
 * Seal only at a window boundary, a manual request or boot recovery.
 * Get/Ack indices refer to the current pending list, oldest first.
 * A complete ACK removes the entry and later indices shift down one.
 * FULL means more unsealed rows remain. Get and Ack still work.
 * RANGE and BAD_ACK leave state unchanged. Remount after I/O errors. */
int A2Store_Begin(const char *device_id);
int A2Store_Seal(void);
int A2Store_Get(uint32_t index, A2Batch *out);
int A2Store_Ack(uint32_t index, uint64_t mask, uint32_t valid);
uint32_t A2Store_Count(void);
const char *A2Store_Error(void);
#endif

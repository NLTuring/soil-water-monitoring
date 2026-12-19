#ifndef A2_WIRE_H
#define A2_WIRE_H

#include "station_log.h"

/* S1 messages for one authenticated station. Out holds up to 320 printable
 * bytes plus NUL. The caller supplies only the current session's /ack
 * payloads, never /down or a publish result. All functions return 1 on
 * success. A rejected receipt leaves mask and valid unchanged. */
int A2Wire_Cap(char out[321], const char *device);
int A2Wire_HasCap(const char *msg, const char *device);
int A2Wire_Sample(char out[321], const char *device, const char *batch,
                  unsigned slot, unsigned total, const StationRecord *r);
int A2Wire_End(char out[321], const char *device, const char *batch, unsigned total);
int A2Wire_Ack(const char *msg, const char *batch, unsigned total,
               uint64_t *mask, uint32_t *valid);

#endif

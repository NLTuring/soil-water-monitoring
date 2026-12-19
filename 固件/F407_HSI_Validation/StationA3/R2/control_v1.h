#ifndef A3_CONTROL_V1_H
#define A3_CONTROL_V1_H
#include "a3_state.h"

/* Isolated A3-Control rc1 candidate. Only the host fixture and ARM analysis
 * build use this header. Native little-endian alignment checked in store. */
#define V1_KEEP 16U
typedef struct {
    uint32_t id, task, version;
    uint8_t op, code, reason, mask, progress, reserved[3];
} V1Result;
typedef struct {
    uint8_t epoch[16];
    V1Result recent[V1_KEEP]; /* newest first */
    uint8_t last[25], unconfirmed;
} V1Journal;
int V1GroupError(void);
int V1AdmissionError(void);
int V1Load(A3State *state, V1Journal *journal);
int V1Save(const A3State *state, const V1Journal *journal);
unsigned V1GPS_Progress(void);
#endif

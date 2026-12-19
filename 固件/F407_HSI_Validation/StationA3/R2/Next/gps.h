#ifndef A3_R2_NEXT_GPS_H
#define A3_R2_NEXT_GPS_H
#include "a3_gps.h"

/* Isolated R2 state, main loop only. Identity is committed with the parent
 * journal. Only a complete result has an A3O1 SHA-256 and is sendable. */
enum {
    R2_OBS_OPEN = 0, R2_OBS_FIX = 2, R2_OBS_TIMEOUT = 3,
    R2_OBS_ERROR = 4, R2_OBS_SHORT = 5
};
typedef struct {
    uint32_t local, n, cmd;
    uint8_t closed, tag, ack, reserved; /* ack counts samples AND final */
    uint8_t digest[32], raw[368];      /* A3O1, 12 slots then final */
} R2Obs;

/* Owned by control.c. Return NULL on uncertain/unmounted storage.
 * Save commits one closed slot, the immutable final or exactly one ACK.
 * On ambiguous write, control must lock before returning 0. */
const R2Obs *R2_CurrentObs(void);
int R2_SaveObs(const R2Obs *next);
/* Single-use RAM authorization, set only in the verified admission call. */
int R2_SpendStart(uint32_t n);

int R2_ObsValid(const R2Obs *obs); /* also accepts an all-zero empty record */
int R2_ObsStep(const R2Obs *prev, const R2Obs *next);
void R2_ObsInit(R2Obs *obs, uint32_t local, uint32_t n, uint32_t cmd);
/* Only for control's freshly verified one-shot intent, never on recovery. */
int R2_GPSStart(uint32_t n, uint32_t now);
void R2_GPSDetach(void); /* on mount change, invalidate the active/send state */
unsigned V1GPS_Progress(void);

#endif

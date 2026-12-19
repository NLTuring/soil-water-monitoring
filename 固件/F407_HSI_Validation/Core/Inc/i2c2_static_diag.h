#ifndef I2C2_STATIC_DIAG_H
#define I2C2_STATIC_DIAG_H

#include "main.h"

#ifdef __cplusplus
extern "C" {
#endif

/* R3 electrical test, not an I2C transaction. Main loop only.
 * ASCII 0=release both, 1=SCL low, 2=both low, 3=SDA low, ?=help.
 * Holds indefinitely until another command or reset; no automatic ID reads. */
extern volatile uint32_t g_static_state, g_static_requested;
extern volatile uint32_t g_static_odr, g_static_idr;
extern volatile uint32_t g_static_local_match, g_static_blocked;
void I2C2_StaticDiag_Init(void);
void I2C2_StaticDiag_Poll(uint32_t now_ms);

#ifdef __cplusplus
}
#endif
#endif

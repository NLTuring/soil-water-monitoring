#ifndef INA226_BUS_DIAG_H
#define INA226_BUS_DIAG_H
#include "main.h"
#ifdef __cplusplus
extern "C" {
#endif

/* R2 isolates hardware START/address handling from the same physical GPIO bus.
 * This mode only reads identity registers; it never validates a current sample. */
extern volatile uint32_t g_busdiag_hw_called, g_busdiag_hw_status;
extern volatile uint32_t g_busdiag_hw_error, g_busdiag_hw_cr1, g_busdiag_hw_sr1;
extern volatile uint32_t g_busdiag_mid_status, g_busdiag_did_status;
extern volatile uint32_t g_busdiag_mid, g_busdiag_did;
extern volatile uint32_t g_busdiag_rounds, g_busdiag_pass_count;
void INA226_BusDiag_Init(void);
void INA226_BusDiag_Poll(uint32_t now_ms);

#ifdef __cplusplus
}
#endif
#endif

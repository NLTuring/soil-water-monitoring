#ifndef PROBE_AIR_CHAIN_H
#define PROBE_AIR_CHAIN_H

#include "main.h"

#ifdef __cplusplus
extern "C" {
#endif

/* Main-loop bridge. A PASS is based on UART4 received bytes for one accepted
 * real RS485 sample. valid is cleared when the current probe sample is invalid
 * or a new transaction starts; pass_count records completed historical frames. */
extern volatile uint32_t g_chain_valid, g_chain_active;
extern volatile uint32_t g_chain_submit_count, g_chain_pass_count;
extern volatile uint32_t g_chain_fail_count, g_chain_skipped_count;
extern volatile uint32_t g_chain_expired_count, g_chain_unowned_count;
extern volatile uint32_t g_chain_log_drop_count;
extern volatile uint32_t g_chain_last_sequence, g_chain_last_sample;

void ProbeAir_Chain_Init(void);
void ProbeAir_Chain_Poll(uint32_t now_ms);
/* Only l/L is consumed. Return 0 without side effects for other input. */
uint32_t ProbeAir_Chain_CommandHandler(uint8_t byte);

#ifdef __cplusplus
}
#endif
#endif

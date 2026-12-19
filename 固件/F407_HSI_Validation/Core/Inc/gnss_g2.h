#ifndef GNSS_G2_H
#define GNSS_G2_H

#include <stdint.h>

/* Main-loop only, MCU boot scoped. Slot i covers [10*(i-1), 10*i) seconds
 * after the first valid 3D observation. Only closed slots are serializable;
 * retries with the same boot ID produce identical bytes. Never log payloads. */
#define G2_SLOT_COUNT 12U
int G2_SamplePayload(const char *boot_id, unsigned index, char *out, unsigned capacity);
const char *G2_LocationPayload(const char *boot_id);
void G2_LocationSaved(void);

/* Transport-private interface. Tick before consuming URCs. This module never
 * touches the UART. Pass QUERY_OFF to QueryOffResult (not CommandResult):
 * 0/1 only for an unambiguous state line followed by OK, -1 otherwise.
 * OFF refusal -> query; ON/unknown -> spaced retries (3 OFF attempts total).
 * Suggested transition markers: [G2] off_confirmed / [G2] off_unconfirmed. */
enum { G2_NONE, G2_POWER_ON, G2_ENABLE_URC, G2_DISABLE_URC, G2_POWER_OFF, G2_QUERY_OFF };
void G2_Init(uint32_t now);
void G2_Tick(uint32_t now);
void G2_ModemRestart(void);
unsigned G2_NextCommand(uint32_t now);
void G2_CommandResult(unsigned command, uint32_t ok, uint32_t now);
void G2_QueryOffResult(int state, uint32_t now);
unsigned G2_OffAlarm(void);
void G2_Observe(const char *fields);

#endif

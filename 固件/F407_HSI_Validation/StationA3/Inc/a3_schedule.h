#ifndef A3_SCHEDULE_H
#define A3_SCHEDULE_H
#include <stdint.h>
/* All calls from the single station owner; no filesystem use in interrupts. */
/* High-water marks in milliseconds for the current boot, not guarantees. */
typedef struct {
    uint32_t boot, late_ms, missed, lost, save_ms, mount_ms, ui_ms, air_gap_ms;
    uint32_t overflow, uart_errors;
} A3Stats;
const A3Stats *A3Station_Stats(void);
void A3Air_Errors(uint32_t *overflow, uint32_t *uart_errors);
int A3Station_CanSeal(void);
void Board_ServiceBus(uint32_t now);
int A3Upload_BeforeAppend(uint32_t sample_tick);
void A3Station_Reschedule(int sample_changed);
void A3Upload_Window(uint32_t now, uint16_t minutes);
void A3Upload_Appended(void);
uint32_t A3Upload_Unsealed(void); /* UINT32_MAX while an unindexed backlog exists */
#endif

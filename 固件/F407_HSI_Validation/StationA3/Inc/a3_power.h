#ifndef A3_POWER_H
#define A3_POWER_H
#include <stdint.h>

void A3Power_Init(void);
void A3Power_Poll(uint32_t now);
/* U28 on the main board, after external regulation. MV == 0 indicates
 * unavailable. MA may be zero or negative on an otherwise valid read. */
uint16_t A3Power_MV(void);
int16_t A3Power_MA(void);
const char *A3_Power(void);
const char *A3_Battery(void);
#endif

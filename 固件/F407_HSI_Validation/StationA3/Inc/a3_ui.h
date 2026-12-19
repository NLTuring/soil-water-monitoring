#ifndef A3_UI_H
#define A3_UI_H
#include <stdint.h>

/* Main loop only. Initialize after the LCD, before Station_Init.
 * MX_I2C2_Init is shared with INA226 and belongs to the board. */
void A3Ui_Init(void);
void A3Ui_Line(unsigned row, const char *text, int alert);
void A3Ui_Poll(uint32_t now, int mounted, int can_io);

#endif

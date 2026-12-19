#ifndef SCREEN_LOGIC_H
#define SCREEN_LOGIC_H
#include <stdint.h>
typedef struct {
  uint8_t candidate, stable, long_reported;
  uint32_t changed_ms, pressed_ms, presses, releases, long_presses;
} ScreenKey;
/* Events: bit0 press, bit1 release, bit2 long press. */
uint8_t ScreenKey_Update(ScreenKey *key, uint8_t raw, uint32_t now);
uint8_t ScreenTouch_Target(uint16_t x, uint16_t y);
#endif

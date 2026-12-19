#include "screen_logic.h"
uint8_t ScreenKey_Update(ScreenKey *k, uint8_t raw, uint32_t now)
{
  uint8_t events = 0U;
  raw = raw ? 1U : 0U;
  if (raw != k->candidate) { k->candidate = raw; k->changed_ms = now; }
  if (k->candidate != k->stable && (uint32_t)(now - k->changed_ms) >= 30U) {
    k->stable = k->candidate;
    if (k->stable) {
      k->presses++; k->pressed_ms = now; k->long_reported = 0U; events |= 1U;
    } else { k->releases++; events |= 2U; }
  }
  if (k->stable && k->candidate && !k->long_reported &&
      (uint32_t)(now - k->pressed_ms) >= 800U) {
    k->long_reported = 1U; k->long_presses++; events |= 4U;
  }
  return events;
}
uint8_t ScreenTouch_Target(uint16_t x, uint16_t y)
{
  if (x >= 240U || y >= 320U) return 0U;
  if (x <= 36U && y <= 36U) return 1U;
  if (x >= 203U && y <= 36U) return 2U;
  if (x >= 96U && x <= 144U && y >= 136U && y <= 184U) return 4U;
  if (x <= 36U && y >= 283U) return 8U;
  if (x >= 203U && y >= 283U) return 16U;
  return 0U;
}

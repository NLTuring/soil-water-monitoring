#ifndef SCREEN_TRAIL_H
#define SCREEN_TRAIL_H

#include "screen_devices.h"

typedef struct {
  uint16_t x, y;
  uint32_t ms;
  uint8_t valid;
} ScreenTrailPoint;

typedef struct {
  ScreenTrailPoint previous[16];
} ScreenTrail;

typedef struct {
  uint16_t x0, y0, x1, y1;
  uint8_t id;
  uint8_t connect; /* 0: draw only the new point; 1: connect endpoints. */
} ScreenTrailSegment;

/* Call on every page transition/reset/clear, including entry to touch view. */
void ScreenTrail_Reset(ScreenTrail *trail);

/* Pure logic, no GPIO/I2C/drawing. out must have capacity for two segments.
 * Call once for each attempted touch sample. sample_valid=0 breaks all trails.
 * Invalid packets, no contacts, missing IDs, UP, and per-ID gaps >120 ms break
 * continuity. DOWN always starts anew. Only matching CONTACT IDs may connect.
 * Returns 0..2 drawable segments; no segment is produced for an UP record.
 * An invalid packet is rejected as a whole, without producing a partial line.
 * Time uses uint32_t elapsed subtraction and supports normal tick wraparound. */
uint8_t ScreenTrail_Update(ScreenTrail *trail, const ScreenTouchSample *sample,
                           uint8_t sample_valid, uint32_t now,
                           ScreenTrailSegment out[2]);

#endif

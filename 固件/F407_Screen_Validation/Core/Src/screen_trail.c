#include "screen_trail.h"
#include <string.h>

void ScreenTrail_Reset(ScreenTrail *trail)
{
  if (trail != NULL) memset(trail, 0, sizeof(*trail));
}

uint8_t ScreenTrail_Update(ScreenTrail *trail, const ScreenTouchSample *sample,
                           uint8_t sample_valid, uint32_t now,
                           ScreenTrailSegment out[2])
{
  uint8_t i, count = 0U;
  uint16_t present = 0U;
  if (trail == NULL) return 0U;
  if (sample_valid == 0U || sample == NULL || out == NULL || sample->count > 2U) {
    ScreenTrail_Reset(trail);
    return 0U;
  }
  /* Validate all records before mutating the state or exposing any segment. */
  for (i = 0U; i < sample->count; i++) {
    uint8_t id = sample->id[i];
    if (id >= 15U || sample->event[i] > SCREEN_TOUCH_CONTACT ||
        sample->x[i] >= SCREEN_TOUCH_WIDTH || sample->y[i] >= SCREEN_TOUCH_HEIGHT ||
        (i != 0U && sample->id[0] == id)) {
      ScreenTrail_Reset(trail);
      return 0U;
    }
  }
  for (i = 0U; i < sample->count; i++) {
    uint8_t id = sample->id[i];
    ScreenTrailPoint *previous = &trail->previous[id];
    ScreenTrailSegment *segment;
    if (sample->event[i] == SCREEN_TOUCH_UP) {
      previous->valid = 0U;
      continue;
    }
    present |= (uint16_t)(1U << id);
    segment = &out[count++];
    segment->id = id;
    segment->connect = (sample->event[i] == SCREEN_TOUCH_CONTACT &&
                         previous->valid != 0U &&
                         (uint32_t)(now - previous->ms) <= 120U) ? 1U : 0U;
    segment->x1 = sample->x[i]; segment->y1 = sample->y[i];
    segment->x0 = segment->connect ? previous->x : segment->x1;
    segment->y0 = segment->connect ? previous->y : segment->y1;
    previous->x = segment->x1; previous->y = segment->y1;
    previous->ms = now; previous->valid = 1U;
  }
  /* Disappearing IDs cannot later reconnect, even when array slots change. */
  for (i = 0U; i < 16U; i++) {
    if ((present & (uint16_t)(1U << i)) == 0U) trail->previous[i].valid = 0U;
  }
  return count;
}

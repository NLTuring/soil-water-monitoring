#include "screen_logic.h"
#include <stdio.h>
#include <string.h>

static unsigned checks;
static unsigned failures;

static void expect(unsigned actual, unsigned wanted, const char *label, unsigned line)
{
  checks++;
  if (actual != wanted) {
    failures++;
    printf("FAIL line %u: %s: actual=%u expected=%u\n", line, label, actual, wanted);
  }
}
#define EXPECT(actual, wanted) expect((unsigned)(actual), (unsigned)(wanted), #actual, __LINE__)

static void test_bounce_and_short_release(void)
{
  ScreenKey key = {0};
  EXPECT(ScreenKey_Update(&key, 0U, 0U), 0U);
  EXPECT(ScreenKey_Update(&key, 1U, 10U), 0U);
  EXPECT(ScreenKey_Update(&key, 0U, 15U), 0U);
  EXPECT(ScreenKey_Update(&key, 1U, 20U), 0U);
  EXPECT(ScreenKey_Update(&key, 0U, 25U), 0U);
  EXPECT(ScreenKey_Update(&key, 1U, 30U), 0U);
  EXPECT(ScreenKey_Update(&key, 1U, 59U), 0U);
  EXPECT(ScreenKey_Update(&key, 1U, 60U), 1U);
  EXPECT(ScreenKey_Update(&key, 1U, 100U), 0U);
  EXPECT(key.presses, 1U);
  EXPECT(key.stable, 1U);
  EXPECT(ScreenKey_Update(&key, 0U, 150U), 0U);
  EXPECT(ScreenKey_Update(&key, 1U, 155U), 0U);
  EXPECT(ScreenKey_Update(&key, 0U, 160U), 0U);
  EXPECT(ScreenKey_Update(&key, 1U, 165U), 0U);
  EXPECT(ScreenKey_Update(&key, 0U, 170U), 0U);
  EXPECT(ScreenKey_Update(&key, 0U, 199U), 0U);
  EXPECT(ScreenKey_Update(&key, 0U, 200U), 2U);
  EXPECT(ScreenKey_Update(&key, 0U, 1000U), 0U);
  EXPECT(key.stable, 0U);
  EXPECT(key.presses, 1U);
  EXPECT(key.releases, 1U);
  EXPECT(key.long_presses, 0U);
  puts("PASS press/release bounce: exactly one short press and release");
}

static void test_long_once_and_rearm(void)
{
  ScreenKey key = {0};
  EXPECT(ScreenKey_Update(&key, 1U, 0U), 0U);
  EXPECT(ScreenKey_Update(&key, 1U, 30U), 1U);
  EXPECT(ScreenKey_Update(&key, 1U, 829U), 0U);
  EXPECT(ScreenKey_Update(&key, 1U, 830U), 4U);
  EXPECT(ScreenKey_Update(&key, 1U, 1000U), 0U);
  EXPECT(ScreenKey_Update(&key, 1U, 4000U), 0U);
  EXPECT(key.long_presses, 1U);
  EXPECT(ScreenKey_Update(&key, 0U, 4010U), 0U);
  EXPECT(ScreenKey_Update(&key, 0U, 4040U), 2U);
  EXPECT(ScreenKey_Update(&key, 1U, 4200U), 0U);
  EXPECT(ScreenKey_Update(&key, 1U, 4230U), 1U);
  EXPECT(ScreenKey_Update(&key, 1U, 5030U), 4U);
  EXPECT(ScreenKey_Update(&key, 1U, 6030U), 0U);
  EXPECT(key.presses, 2U);
  EXPECT(key.releases, 1U);
  EXPECT(key.long_presses, 2U);
  puts("PASS long press: 800 ms boundary, no repeats, next hold rearms");
}

static void test_tick_wraparound(void)
{
  ScreenKey debounce = {0};
  ScreenKey held = {0};
  uint32_t start = UINT32_C(0xFFFFFFF0);
  EXPECT(ScreenKey_Update(&debounce, 1U, start), 0U);
  EXPECT(ScreenKey_Update(&debounce, 1U, start + 29U), 0U);
  EXPECT(ScreenKey_Update(&debounce, 1U, start + 30U), 1U);
  EXPECT(debounce.presses, 1U);
  EXPECT(ScreenKey_Update(&debounce, 0U, start + 100U), 0U);
  EXPECT(ScreenKey_Update(&debounce, 0U, start + 129U), 0U);
  EXPECT(ScreenKey_Update(&debounce, 0U, start + 130U), 2U);
  EXPECT(debounce.releases, 1U);
  start = UINT32_C(0xFFFFFF9B);
  EXPECT(ScreenKey_Update(&held, 1U, start), 0U);
  EXPECT(ScreenKey_Update(&held, 1U, start + 30U), 1U);
  EXPECT(ScreenKey_Update(&held, 1U, start + 829U), 0U);
  EXPECT(ScreenKey_Update(&held, 1U, start + 830U), 4U);
  EXPECT(ScreenKey_Update(&held, 1U, start + 2000U), 0U);
  EXPECT(held.long_presses, 1U);
  puts("PASS uint32 tick wrap: debounce, release, and long-hold timing");
}

static void three_step(ScreenKey keys[3], unsigned mask, uint32_t now,
                       unsigned event0, unsigned event1, unsigned event2)
{
  EXPECT(ScreenKey_Update(&keys[0], (uint8_t)(mask & 1U), now), event0);
  EXPECT(ScreenKey_Update(&keys[1], (uint8_t)(mask & 2U), now), event1);
  EXPECT(ScreenKey_Update(&keys[2], (uint8_t)(mask & 4U), now), event2);
}

static void test_independent_keys(void)
{
  ScreenKey keys[3];
  memset(keys, 0, sizeof(keys));
  three_step(keys, 0U, 0U, 0U, 0U, 0U);
  three_step(keys, 1U, 10U, 0U, 0U, 0U);
  three_step(keys, 1U, 40U, 1U, 0U, 0U);
  three_step(keys, 3U, 50U, 0U, 0U, 0U);
  three_step(keys, 3U, 80U, 0U, 1U, 0U);
  three_step(keys, 7U, 90U, 0U, 0U, 0U);
  three_step(keys, 7U, 120U, 0U, 0U, 1U);
  three_step(keys, 6U, 150U, 0U, 0U, 0U);
  three_step(keys, 6U, 180U, 2U, 0U, 0U);
  three_step(keys, 6U, 880U, 0U, 4U, 0U);
  three_step(keys, 6U, 920U, 0U, 0U, 4U);
  three_step(keys, 6U, 2000U, 0U, 0U, 0U);
  EXPECT(keys[0].presses, 1U); EXPECT(keys[0].releases, 1U); EXPECT(keys[0].long_presses, 0U);
  EXPECT(keys[1].presses, 1U); EXPECT(keys[1].releases, 0U); EXPECT(keys[1].long_presses, 1U);
  EXPECT(keys[2].presses, 1U); EXPECT(keys[2].releases, 0U); EXPECT(keys[2].long_presses, 1U);
  puts("PASS three independent key states and nonzero raw normalization");
}

static void test_touch_targets(void)
{
  static const struct { uint16_t x, y; uint8_t target; } cases[] = {
    {0,0,1},{36,36,1},{0,36,1},{36,0,1},{37,36,0},{36,37,0},
    {203,0,2},{239,36,2},{203,36,2},{202,0,0},{203,37,0},
    {96,136,4},{144,184,4},{96,184,4},{144,136,4},
    {95,160,0},{145,160,0},{120,135,0},{120,185,0},
    {0,283,8},{36,319,8},{36,283,8},{37,283,0},{36,282,0},
    {203,283,16},{239,319,16},{203,319,16},{202,319,0},{203,282,0},
    {240,0,0},{0,320,0},{240,319,0},{239,320,0},
    {65535,0,0},{0,65535,0},{65535,65535,0},{50,100,0},
    {15,15,1},{224,15,2},{120,160,4},{15,304,8},{224,304,16}
  };
  unsigned i;
  uint8_t mask = 0U;
  for (i=0U; i<sizeof(cases)/sizeof(cases[0]); i++) {
    uint8_t result = ScreenTouch_Target(cases[i].x, cases[i].y);
    expect(result, cases[i].target, "touch target vector", __LINE__);
    mask |= result;
  }
  EXPECT(mask, 31U);
  puts("PASS five touch zones: inclusive edges, adjacent outside, screen overflow");
}

int main(void)
{
  test_bounce_and_short_release();
  test_long_once_and_rearm();
  test_tick_wraparound();
  test_independent_keys();
  test_touch_targets();
  printf("RESULT: %u checks, %u failures\n", checks, failures);
  return failures ? 1 : 0;
}

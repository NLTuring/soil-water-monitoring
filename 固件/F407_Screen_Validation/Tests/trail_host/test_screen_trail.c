#include "screen_trail.h"
#include <stdio.h>
#include <string.h>

static unsigned checks, failures;
static void expect(unsigned actual, unsigned wanted, const char *label, unsigned line)
{
  checks++;
  if (actual != wanted) {
    failures++;
    printf("FAIL line %u: %s actual=%u expected=%u\n", line, label, actual, wanted);
  }
}
#define EXPECT(a,b) expect((unsigned)(a),(unsigned)(b),#a,__LINE__)

static ScreenTouchSample one(uint8_t id, uint8_t event, uint16_t x, uint16_t y)
{
  ScreenTouchSample sample;
  memset(&sample, 0, sizeof(sample));
  sample.count = 1U; sample.id[0] = id; sample.event[0] = event;
  sample.x[0] = x; sample.y[0] = y;
  return sample;
}

static void endpoint(const ScreenTrailSegment *s, unsigned id, unsigned connect,
                     unsigned x0, unsigned y0, unsigned x1, unsigned y1)
{
  EXPECT(s->id,id); EXPECT(s->connect,connect);
  EXPECT(s->x0,x0); EXPECT(s->y0,y0); EXPECT(s->x1,x1); EXPECT(s->y1,y1);
}

static void test_contact_lifecycle(void)
{
  ScreenTrail trail;
  ScreenTrailSegment out[2];
  ScreenTouchSample sample = one(3U,SCREEN_TOUCH_DOWN,10U,20U);
  ScreenTrail_Reset(&trail);
  EXPECT(ScreenTrail_Update(&trail,&sample,1U,0U,out),1U);
  endpoint(&out[0],3U,0U,10U,20U,10U,20U);
  sample = one(3U,SCREEN_TOUCH_CONTACT,20U,30U);
  EXPECT(ScreenTrail_Update(&trail,&sample,1U,30U,out),1U);
  endpoint(&out[0],3U,1U,10U,20U,20U,30U);
  sample = one(3U,SCREEN_TOUCH_DOWN,40U,50U);
  EXPECT(ScreenTrail_Update(&trail,&sample,1U,60U,out),1U);
  endpoint(&out[0],3U,0U,40U,50U,40U,50U);
  sample = one(3U,SCREEN_TOUCH_UP,40U,50U);
  EXPECT(ScreenTrail_Update(&trail,&sample,1U,90U,out),0U);
  sample = one(3U,SCREEN_TOUCH_CONTACT,80U,90U);
  EXPECT(ScreenTrail_Update(&trail,&sample,1U,120U,out),1U);
  endpoint(&out[0],3U,0U,80U,90U,80U,90U);
  sample.count = 0U;
  EXPECT(ScreenTrail_Update(&trail,&sample,1U,150U,out),0U);
  sample = one(3U,SCREEN_TOUCH_CONTACT,100U,110U);
  EXPECT(ScreenTrail_Update(&trail,&sample,1U,180U,out),1U);
  endpoint(&out[0],3U,0U,100U,110U,100U,110U);
  ScreenTrail_Reset(&trail);
  EXPECT(ScreenTrail_Update(&trail,&sample,1U,210U,out),1U);
  EXPECT(out[0].connect,0U);
  puts("PASS DOWN/CONTACT/UP, absent touch, and page reset continuity");
}

static void test_read_failure_and_invalid_packets(void)
{
  ScreenTrail trail;
  ScreenTrailSegment out[2];
  ScreenTouchSample sample = one(2U,SCREEN_TOUCH_CONTACT,239U,319U);
  ScreenTrail_Reset(&trail);
  EXPECT(ScreenTrail_Update(&trail,&sample,1U,0U,out),1U);
  EXPECT(ScreenTrail_Update(&trail,&sample,0U,30U,out),0U);
  EXPECT(ScreenTrail_Update(&trail,&sample,1U,60U,out),1U); EXPECT(out[0].connect,0U);
  sample.x[0] = 240U;
  EXPECT(ScreenTrail_Update(&trail,&sample,1U,90U,out),0U);
  sample.x[0] = 239U; sample.y[0] = 320U;
  EXPECT(ScreenTrail_Update(&trail,&sample,1U,120U,out),0U);
  sample = one(2U,SCREEN_TOUCH_CONTACT,0U,0U);
  EXPECT(ScreenTrail_Update(&trail,&sample,1U,150U,out),1U); EXPECT(out[0].connect,0U);
  sample.id[0] = 15U;
  EXPECT(ScreenTrail_Update(&trail,&sample,1U,180U,out),0U);
  sample.id[0] = 16U;
  EXPECT(ScreenTrail_Update(&trail,&sample,1U,210U,out),0U);
  sample.id[0] = 2U; sample.event[0] = 3U;
  EXPECT(ScreenTrail_Update(&trail,&sample,1U,240U,out),0U);
  sample.event[0] = SCREEN_TOUCH_CONTACT; sample.count = 3U;
  EXPECT(ScreenTrail_Update(&trail,&sample,1U,270U,out),0U);
  sample.count = 2U; sample.id[1] = 2U;
  EXPECT(ScreenTrail_Update(&trail,&sample,1U,300U,out),0U);
  sample.id[1] = 4U; sample.x[1] = 240U;
  EXPECT(ScreenTrail_Update(&trail,&sample,1U,330U,out),0U);
  EXPECT(trail.previous[2].valid,0U);
  EXPECT(ScreenTrail_Update(&trail,NULL,1U,360U,out),0U);
  sample = one(2U,SCREEN_TOUCH_CONTACT,15U,25U);
  EXPECT(ScreenTrail_Update(&trail,&sample,1U,390U,NULL),0U);
  EXPECT(ScreenTrail_Update(NULL,&sample,1U,420U,out),0U);
  ScreenTrail_Reset(NULL);
  EXPECT(ScreenTrail_Update(&trail,&sample,1U,450U,out),1U); EXPECT(out[0].connect,0U);
  puts("PASS read failure and malformed/out-of-range packets break without partial output");
}

static void test_gap_and_wrap(void)
{
  ScreenTrail trail;
  ScreenTrailSegment out[2];
  ScreenTouchSample sample = one(14U,SCREEN_TOUCH_CONTACT,1U,2U);
  uint32_t start = UINT32_C(0xFFFFFFF0);
  ScreenTrail_Reset(&trail);
  EXPECT(ScreenTrail_Update(&trail,&sample,1U,start,out),1U); EXPECT(out[0].connect,0U);
  sample.x[0]=5U; sample.y[0]=6U;
  EXPECT(ScreenTrail_Update(&trail,&sample,1U,start+120U,out),1U);
  endpoint(&out[0],14U,1U,1U,2U,5U,6U);
  sample.x[0]=9U; sample.y[0]=10U;
  EXPECT(ScreenTrail_Update(&trail,&sample,1U,start+241U,out),1U);
  endpoint(&out[0],14U,0U,9U,10U,9U,10U);
  sample.x[0]=13U;
  EXPECT(ScreenTrail_Update(&trail,&sample,1U,start+271U,out),1U); EXPECT(out[0].connect,1U);
  puts("PASS 120 ms inclusive gap, 121 ms break, uint32 time wraparound");
}

static void test_two_fingers_swap_and_disappear(void)
{
  ScreenTrail trail;
  ScreenTrailSegment out[2];
  ScreenTouchSample sample = one(2U,SCREEN_TOUCH_DOWN,10U,20U);
  ScreenTrail_Reset(&trail);
  sample.count=2U; sample.id[1]=7U; sample.event[1]=SCREEN_TOUCH_DOWN;
  sample.x[1]=100U; sample.y[1]=200U;
  EXPECT(ScreenTrail_Update(&trail,&sample,1U,0U,out),2U);
  endpoint(&out[0],2U,0U,10U,20U,10U,20U);
  endpoint(&out[1],7U,0U,100U,200U,100U,200U);
  sample.id[0]=7U; sample.event[0]=SCREEN_TOUCH_CONTACT; sample.x[0]=110U; sample.y[0]=210U;
  sample.id[1]=2U; sample.event[1]=SCREEN_TOUCH_CONTACT; sample.x[1]=20U; sample.y[1]=30U;
  EXPECT(ScreenTrail_Update(&trail,&sample,1U,30U,out),2U);
  endpoint(&out[0],7U,1U,100U,200U,110U,210U);
  endpoint(&out[1],2U,1U,10U,20U,20U,30U);
  sample.count=1U; sample.id[0]=2U; sample.x[0]=30U; sample.y[0]=40U;
  EXPECT(ScreenTrail_Update(&trail,&sample,1U,60U,out),1U);
  endpoint(&out[0],2U,1U,20U,30U,30U,40U);
  EXPECT(trail.previous[7].valid,0U);
  sample.count=2U; sample.id[1]=7U; sample.x[1]=120U; sample.y[1]=220U;
  EXPECT(ScreenTrail_Update(&trail,&sample,1U,90U,out),2U);
  endpoint(&out[1],7U,0U,120U,220U,120U,220U);
  sample.event[0]=SCREEN_TOUCH_UP; sample.x[1]=130U; sample.y[1]=230U;
  EXPECT(ScreenTrail_Update(&trail,&sample,1U,120U,out),1U);
  endpoint(&out[0],7U,1U,120U,220U,130U,230U);
  EXPECT(trail.previous[2].valid,0U);
  sample=one(8U,SCREEN_TOUCH_CONTACT,200U,250U);
  EXPECT(ScreenTrail_Update(&trail,&sample,1U,150U,out),1U);
  endpoint(&out[0],8U,0U,200U,250U,200U,250U);
  puts("PASS ID-based two-finger array swap, missing ID, mixed UP, and ID change");
}

int main(void)
{
  test_contact_lifecycle();
  test_read_failure_and_invalid_packets();
  test_gap_and_wrap();
  test_two_fingers_swap_and_disappear();
  printf("RESULT: %u checks, %u failures\n",checks,failures);
  return failures ? 1 : 0;
}

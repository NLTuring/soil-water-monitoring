/* Air780EG G2. The MQTT driver owns the UART; this file owns the one
 * boot-scoped acquisition, the selected record and desired GNSS power state. */
#include "gnss_g2.h"
#include "app_config.h"
#include "air780_mqtt.h"
#include <string.h>
#include <stdio.h>

#include <math.h>
#include <float.h>

#define ACQUIRE_MS 600000U
#define SLOT_MS 10000U
#define MIN_FIXES 6U
#define TURN_E6 360000000L
#define OFF_RETRY_MS 10000U
#define MAX_OFF_ATTEMPTS 3U

enum { SEARCHING, WINDOW, FIX, TIMEOUT, GNSS_ERROR, INSUFFICIENT };
enum { IGNORE, NO_FIX, VALID_FIX };
typedef struct { int32_t lat, lon; uint16_t hdop; uint8_t sats; char utc[15]; } Fix;
typedef struct { const char *p; size_t n; } Field;
/* No validity flag: an empty UTC denotes no_fix. Only the open slot may be
 * written; records before closed are immutable, future slots start empty. */
static Fix slots[G2_SLOT_COUNT];
static char previous_utc[15], payload[AIR780_MQTT_PAYLOAD_MAX + 1U];
static uint32_t started, clock_ms, window_start, retry_from;
static unsigned closed, best_index, result, action, saved;
static unsigned off_attempts, off_delayed, off_alarm;

static int Digit(char c) { return c >= '0' && c <= '9'; }

/* Bounded fixed-point conversion. Reject excess precision instead of silently
 * overflowing, rounding a boundary inward or accepting trailing garbage. */
static int Decimal(Field f, unsigned places, int32_t limit, int sign, int32_t *value)
{
  size_t i = 0U;
  unsigned frac = 0U;
  int neg = 0;
  int32_t n = 0;
  if (i < f.n && sign && (f.p[i] == '-' || f.p[i] == '+')) neg = (f.p[i++] == '-');
  if (i == f.n || !Digit(f.p[i])) return 0;
  while (i < f.n && Digit(f.p[i]))
  {
    int32_t d = f.p[i++] - '0';
    if (n > (limit - d) / 10) return 0;
    n = n * 10 + d;
  }
  if (i < f.n)
  {
    if (places == 0U || f.p[i++] != '.' || i == f.n) return 0;
    while (i < f.n)
    {
      int32_t d;
      if (!Digit(f.p[i]) || frac == places) return 0;
      d = f.p[i++] - '0';
      if (n > (limit - d) / 10) return 0;
      n = n * 10 + d;
      frac++;
    }
  }
  while (frac++ < places)
  {
    if (n > limit / 10) return 0;
    n *= 10;
  }
  if (n > limit) return 0;
  *value = neg ? -n : n;
  return 1;
}

static int Pair(const char *p) { return (p[0] - '0') * 10 + (p[1] - '0'); }

static int Utc(Field f, char out[15])
{
  static const unsigned char days[] = {31,28,31,30,31,30,31,31,30,31,30,31};
  int year, month, day, last;
  size_t i;
  if (f.n < 14U) return 0;
  for (i = 0U; i < 14U; i++) if (!Digit(f.p[i])) return 0;
  if (i < f.n)
  {
    if (f.p[i++] != '.' || i == f.n) return 0;
    while (i < f.n) if (!Digit(f.p[i++])) return 0;
  }
  year = Pair(f.p) * 100 + Pair(f.p + 2);
  month = Pair(f.p + 4);
  day = Pair(f.p + 6);
  if (!year || month < 1 || month > 12 || Pair(f.p + 8) > 23 ||
      Pair(f.p + 10) > 59 || Pair(f.p + 12) > 59) return 0;
  last = days[month - 1];
  if (month == 2 && year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)) last++;
  if (day < 1 || day > last) return 0;
  memcpy(out, f.p, 14U);
  out[14] = '\0';
  return 1;
}

/* Preserve all empty and trailing fields. Air780EG V1182 reports 21 fields,
 * including both empty precision fields at the end in the G1 board captures. */
static int Parse(const char *p, Fix *f)
{
  Field col[21];
  int32_t hdop, sats;
  unsigned i;
  if (!p) return IGNORE;
  while (*p == ' ') p++;
  for (i = 0U; i < 21U; i++)
  {
    col[i].p = p;
    while (*p && *p != ',') p++;
    col[i].n = (size_t)(p - col[i].p);
    if (i < 20U && *p++ != ',') return 0;
  }
  if (*p || col[0].n != 1U || (*col[0].p != '0' && *col[0].p != '1') ||
      col[1].n != 1U || (*col[1].p != '0' && *col[1].p != '1')) return IGNORE;
  f->utc[0] = '\0';
  if (col[2].n && !Utc(col[2], f->utc)) return IGNORE;
  if (*col[1].p == '0') return NO_FIX; /* may have no UTC while searching */
  if (*col[0].p != '1' || col[8].n != 1U || !*f->utc) return IGNORE;
  if (*col[8].p == '1' || *col[8].p == '2') return NO_FIX; /* explicitly not 3D */
  if (*col[8].p != '3' || !Decimal(col[3], 6U, 90000000, 1, &f->lat) ||
      !Decimal(col[4], 6U, 180000000, 1, &f->lon) ||
      !Decimal(col[10], 2U, 9990, 0, &hdop) || hdop == 0 ||
      !Decimal(col[15], 0U, 99, 0, &sats) || sats < 4) return IGNORE;
  f->hdop = (uint16_t)hdop;
  f->sats = (uint8_t)sats;
  return VALID_FIX;
}

static void Insert(int32_t *a, unsigned n, int32_t value)
{
  while (n && a[n - 1U] > value) { a[n] = a[n - 1U]; --n; }
  a[n] = value;
}

/* Unwrap sorted longitudes at the largest empty arc, so even an outlier at
 * Greenwich cannot split a date-line cluster across the numeric endpoints. */
static void FinishWindow(void)
{
  int32_t lat[G2_SLOT_COUNT], lon[G2_SLOT_COUNT], gap, largest;
  unsigned i, n = 0U, cut = 0U, lo, hi;
  double mid_lat, mid_lon, scale, dx, dy, d2, roundoff, nearest = -1.0;
  action = G2_NONE;
  for (i = 0U; i < closed; ++i) if (*slots[i].utc)
  {
    Insert(lat, n, slots[i].lat);
    Insert(lon, n, slots[i].lon);
    ++n;
  }
  if (n < MIN_FIXES) { result = INSUFFICIENT; return; }
  largest = TURN_E6 - (lon[n - 1U] - lon[0]);
  for (i = 1U; i < n; ++i)
  {
    gap = lon[i] - lon[i - 1U];
    if (gap > largest) { largest = gap; cut = i; }
  }
  lo = (n - 1U) / 2U;
  hi = n / 2U;
  mid_lat = (lat[lo] + (double)lat[hi]) * 0.5;
  lo += cut;
  hi += cut;
  mid_lon = (lon[lo % n] + (lo >= n ? TURN_E6 : 0L) +
             lon[hi % n] + (hi >= n ? TURN_E6 : 0L)) * 0.5;
  if (mid_lon > TURN_E6 / 2) mid_lon -= TURN_E6;
  scale = fabs(mid_lat) == 90000000.0 ? 0.0 : cos(mid_lat * (3.14159265358979323846 / 180000000.0));
  for (i = 0U; i < closed; ++i) if (*slots[i].utc)
  {
    dx = slots[i].lon - mid_lon;
    if (dx > TURN_E6 / 2) dx -= TURN_E6;
    if (dx < -TURN_E6 / 2) dx += TURN_E6;
    dx *= scale;
    dy = slots[i].lat - mid_lat;
    d2 = dx * dx + dy * dy;
    /* cos() and the squared sum can differ by a few ulps even for
     * mathematically tied candidates. Limit tolerance to floating roundoff. */
    roundoff = (d2 + fabs(nearest)) * (4.0 * DBL_EPSILON);
    if (nearest < 0.0 || nearest - d2 > roundoff ||
        (fabs(d2 - nearest) <= roundoff && slots[i].hdop < slots[best_index].hdop))
    { nearest = d2; best_index = i; } /* ascending i breaks remaining ties */
  }
  result = FIX;
}

void G2_Init(uint32_t now)
{
  started = clock_ms = now;
  closed = best_index = saved = off_attempts = off_delayed = off_alarm = 0U;
  memset(slots, 0, sizeof(slots));
  previous_utc[0] = payload[0] = '\0';
  result = SEARCHING;
  action = G2_POWER_ON;
}

void G2_Tick(uint32_t now)
{
  /* Called even in backoff or uncertain MPUBEX data mode, before consuming
   * URCs. Only MCU init restarts this clock (not RDY or MQTT reconnect). */
  clock_ms = now;
  if (result == SEARCHING && (uint32_t)(now - started) >= ACQUIRE_MS)
  {
    result = TIMEOUT;
    action = G2_NONE;
  }
  else if (result == WINDOW)
  {
    uint32_t elapsed = (uint32_t)(now - window_start);
    while (closed < G2_SLOT_COUNT && elapsed >= (closed + 1U) * SLOT_MS) ++closed;
    if (closed == G2_SLOT_COUNT) FinishWindow();
  }
}

void G2_ModemRestart(void)
{
  /* Keep the RTC deadline, window, slot records and UTC high-water mark. A
   * real restart after confirmed OFF warrants a new confirmation. Never reset
   * a pending retry budget or an unconfirmed-OFF alarm on a noisy RDY. */
  if (result == SEARCHING || result == WINDOW) action = G2_POWER_ON;
  else if (saved && action == G2_NONE && !off_alarm)
  { off_attempts = 0U; action = G2_DISABLE_URC; }
}

unsigned G2_NextCommand(uint32_t now)
{
  if (off_delayed && (uint32_t)(now - retry_from) < OFF_RETRY_MS) return G2_NONE;
  return action;
}

void G2_CommandResult(unsigned command, uint32_t ok, uint32_t now)
{
  (void)now;
  if (action != command || command == G2_NONE) return; /* expired command */
  if (command == G2_DISABLE_URC) action = G2_POWER_OFF; /* try even on ERROR */
  else if (command == G2_POWER_OFF)
  {
    ++off_attempts;
    off_delayed = 0U;
    action = ok ? G2_NONE : G2_QUERY_OFF;
  }
  else if (command == G2_POWER_ON || command == G2_ENABLE_URC)
  {
    if (!ok && result == SEARCHING) result = GNSS_ERROR;
    /* Reconfiguration failures during an open window must not drop records
     * or shorten its duration. Missing observations close as no_fix. */
    action = ok && command == G2_POWER_ON ? G2_ENABLE_URC : G2_NONE;
  }
}

void G2_QueryOffResult(int state, uint32_t now)
{
  if (action != G2_QUERY_OFF) return;
  if (state == 0) action = G2_NONE;
  else if (off_attempts >= MAX_OFF_ATTEMPTS) { off_alarm = 1U; action = G2_NONE; }
  else { retry_from = now; off_delayed = 1U; action = G2_POWER_OFF; }
}

unsigned G2_OffAlarm(void) { return off_alarm; }

void G2_Observe(const char *fields)
{
  Fix sample;
  int kind;
  if ((result != SEARCHING && result != WINDOW) || action == G2_POWER_ON) return;
  kind = Parse(fields, &sample);
  if (kind == IGNORE || (result == SEARCHING && kind != VALID_FIX)) return;
  if (*sample.utc)
  {
    /* The v1 proof epoch is YYYYMMDDhhmmss. Fractional repeats within the
     * same second are not fresh samples; neither are backward UTCs after RDY. */
    if (strcmp(sample.utc, previous_utc) <= 0) return;
    memcpy(previous_utc, sample.utc, sizeof(previous_utc));
  }
  if (result == SEARCHING)
  {
    window_start = clock_ms;
    result = WINDOW;
  }
  if (kind == VALID_FIX) slots[closed] = sample;
  else slots[closed].utc[0] = '\0'; /* newer explicit no-fix, not line noise */
}

static int ValidBoot(const char *boot_id)
{
  size_t i;
  if (!boot_id || strlen(boot_id) != 8U) return 0;
  for (i = 0U; i < 8U; i++)
    if (!Digit(boot_id[i]) && !(boot_id[i] >= 'a' && boot_id[i] <= 'f')) return 0;
  return 1;
}

/* Use the selected real record, including its UTC/quality. The mathematical
 * median itself is never transmitted. */
static int Status(char *out, size_t cap, const Fix *fix, const char *reason)
{
  int n;
  if (fix)
    n = snprintf(out, cap, "\"status\":\"fix\",\"utc\":\"%s\",\"lat_e6\":%ld,\"lon_e6\":%ld,\"hdop_x100\":%u,\"sats_used\":%u}",
                 fix->utc, (long)fix->lat, (long)fix->lon, (unsigned)fix->hdop, (unsigned)fix->sats);
  else if (reason) n = snprintf(out, cap, "\"status\":\"no_fix\",\"reason\":\"%s\"}", reason);
  else n = snprintf(out, cap, "\"status\":\"no_fix\"}");
  return n > 0 && (size_t)n < cap;
}

int G2_SamplePayload(const char *boot_id, unsigned index, char *out, unsigned capacity)
{
  int n;
  const Fix *f;
  if (!out || !capacity) return 0;
  *out = '\0';
  if (!index || index > closed || !ValidBoot(boot_id)) return 0;
  f = &slots[index - 1U];
  n = snprintf(out, capacity, "{\"v\":1,\"type\":\"location_sample\",\"device_id\":\"" CLOUD_DEVICE_ID "\",\"event_id\":\"%s-1\",\"index\":%u,\"elapsed_s\":%u,", boot_id, index, index * 10U);
  if (n <= 0 || (unsigned)n >= capacity || !Status(out + n, capacity - (unsigned)n, *f->utc ? f : NULL, NULL))
  { *out = '\0'; return 0; }
  return 1;
}

const char *G2_LocationPayload(const char *boot_id)
{
  int n;
  const char *reason = result == INSUFFICIENT ? "insufficient_samples" : result == TIMEOUT ? "timeout" : "gnss_error";
  if (result == SEARCHING || result == WINDOW) return NULL;
  if (*payload) return payload;
  if (!ValidBoot(boot_id)) return NULL;
  n = snprintf(payload, sizeof(payload), "{\"v\":1,\"type\":\"location\",\"device_id\":\"" CLOUD_DEVICE_ID "\",\"event_id\":\"%s-1\",", boot_id);
  if (n <= 0 || (size_t)n >= sizeof(payload) ||
      !Status(payload + n, sizeof(payload) - (size_t)n, result == FIX ? &slots[best_index] : NULL, reason))
  { *payload = '\0'; return NULL; }
  return payload;
}

void G2_LocationSaved(void)
{
  if (!saved && *payload)
  {
    saved = 1U;
    action = G2_DISABLE_URC;
  }
}

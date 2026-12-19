/* A3 reuses G2.1's decoder, UTC checks, slot timing, representative point,
 * final payload and power-off verification. Build this translation unit
 * INSTEAD of Core/Src/gnss_g2.c. A request, not boot, starts acquisition.
 * The legacy event format permits exactly eight lowercase hex digits + "-1".
 * The leading digits are the task ID, independent of the soil boot ID. */
#include "a3_gps.h"
#include "gnss_g2.h"
#include "usart.h"
#define G2_Init A3GPS_CoreStart
#define G2_Tick A3GPS_CoreTick
#include "../../Core/Src/gnss_g2.c"
#undef G2_Init
#undef G2_Tick

#define GPS_JOBS 4U
#define GPS_RECENT 16U
#define GPS_RETRY_MS 10000U
typedef char ReceiptFits[(sizeof("sample_saved:" CLOUD_DEVICE_ID ":01234567-1:12")
                         <= AIR780_MQTT_DOWNLINK_MAX) ? 1 : -1];
typedef struct {
    uint32_t id;
    Fix observations[G2_SLOT_COUNT];
    unsigned available;
    unsigned accepted;
    char final[AIR780_MQTT_PAYLOAD_MAX + 1U];
} GpsJob;
static struct {
    GpsJob queue[GPS_JOBS];
    unsigned head, count, active;
    uint32_t recent[GPS_RECENT], recent_index, latest;
    Fix retained;
    char high_water[15];
    char text[AIR780_MQTT_PAYLOAD_MAX + 1U];
    char expected[AIR780_MQTT_DOWNLINK_MAX];
    uint32_t sent_at;
    unsigned sent, final_item;
} gps;

/* Hook invoked by the shared Air driver at MCU initialization, not RDY. */
void G2_Init(uint32_t now)
{
    memset(&gps, 0, sizeof(gps));
    A3GPS_CoreStart(now);
    action = G2_NONE;
    result = TIMEOUT; /* ignore unsolicited fixes until a task exists */
}

int A3GPS_Busy(void)
{
    return gps.active || action != G2_NONE || gps.count == GPS_JOBS;
}

int A3GPS_Request(uint32_t task_id, uint32_t now)
{
    GpsJob *job;
    unsigned i;
    if (!task_id) return -1;
    for (i = 0; i < GPS_RECENT; ++i)
        if (gps.recent[i] == task_id) return 2;
    if (g_air_uart_init_status != (uint32_t)HAL_OK) return -1;
    if (A3GPS_Busy()) return 0;
    job = &gps.queue[(gps.head + gps.count) % GPS_JOBS];
    memset(job, 0, sizeof(*job));
    job->id = task_id;
    ++gps.count;
    gps.recent[gps.recent_index++ % GPS_RECENT] = gps.latest = task_id;
    gps.active = 1;
    A3GPS_CoreStart(now);
    /* Reject buffered fixes from previous tasks, including after RDY. */
    memcpy(previous_utc, gps.high_water, sizeof(previous_utc));
    return 1;
}

void A3GPS_Tick(uint32_t now)
{
    GpsJob *job;
    char key[9];
    const char *final;
    if (!gps.active) return;
    A3GPS_CoreTick(now);
    job = &gps.queue[(gps.head + gps.count - 1U) % GPS_JOBS];
    /* Mirror only closed, immutable slots. A task may finish with the
     * network unavailable, then new observations must not mutate it. */
    while (job->available < closed) {
        job->observations[job->available] = slots[job->available];
        ++job->available;
    }
    if (result == SEARCHING || result == WINDOW) return;
    snprintf(key, sizeof(key), "%08lx", (unsigned long)job->id);
    final = G2_LocationPayload(key);
    if (!final) return;
    memcpy(job->final, final, strlen(final) + 1U);
    if (result == FIX) gps.retained = slots[best_index];
    memcpy(gps.high_water, previous_utc, sizeof(previous_utc));
    gps.active = 0;
    /* Only RAM delivery is committed here. Power can be released immediately
     * while the independent FIFO continues to wait for application receipts. */
    G2_LocationSaved();
}

void G2_Tick(uint32_t now) { A3GPS_Tick(now); }
uint32_t A3GPS_Task(void) { return gps.latest; }
unsigned A3GPS_Pending(void) { return gps.count; }
int A3GPS_OffAlarm(void) { return G2_OffAlarm() ? 1 : 0; }
int A3GPS_Result(void)
{
    if (!gps.latest || gps.active) return 0;
    return result == FIX ? 1 : -1;
}

const char *A3GPS_State(void)
{
    if (g_air_uart_init_status != (uint32_t)HAL_OK) return "NO UART";
    if (!gps.latest) return "IDLE";
    if (gps.active) return result == WINDOW ? "SAMPLING" : "SEARCH";
    if (G2_OffAlarm()) return "OFF WARN";
    if (result == FIX) return "FIX";
    if (result == TIMEOUT) return "TIMEOUT";
    return result == INSUFFICIENT ? "NO FIX" : "AIR ERR";
}

int A3GPS_Fix(int32_t *lat_e6, int32_t *lon_e6)
{
    if (!*gps.retained.utc || !lat_e6 || !lon_e6) return 0;
    *lat_e6 = gps.retained.lat;
    *lon_e6 = gps.retained.lon;
    return 1;
}

/* Serialize a queued slot with the G2.1 status formatter. Preserve original
 * slot number and elapsed seconds even when transmission is delayed. */
static int prepare(const GpsJob *job)
{
    int n;
    unsigned i = job->accepted;
    gps.final_item = 0;
    if (i < job->available) {
        const Fix *fix = &job->observations[i];
        n = snprintf(gps.text, sizeof(gps.text),
            "{\"v\":1,\"type\":\"location_sample\",\"device_id\":\"" CLOUD_DEVICE_ID
            "\",\"event_id\":\"%08lx-1\",\"index\":%u,\"elapsed_s\":%u,",
            (unsigned long)job->id, i + 1U, (i + 1U) * 10U);
        if (n <= 0 || (size_t)n >= sizeof(gps.text) ||
            !Status(gps.text + n, sizeof(gps.text) - (size_t)n, *fix->utc ? fix : NULL, NULL)) return 0;
        n = snprintf(gps.expected, sizeof(gps.expected),
            "sample_saved:" CLOUD_DEVICE_ID ":%08lx-1:%u", (unsigned long)job->id, i + 1U);
    } else if (*job->final) {
        gps.final_item = 1;
        memcpy(gps.text, job->final, strlen(job->final) + 1U);
        n = snprintf(gps.expected, sizeof(gps.expected),
            "saved:" CLOUD_DEVICE_ID ":%08lx-1", (unsigned long)job->id);
    } else return 0;
    return n > 0 && (size_t)n < sizeof(gps.expected);
}

const char *A3GPS_Next(uint32_t now)
{
    if (!gps.count) return NULL;
    if (gps.sent && (uint32_t)(now - gps.sent_at) < GPS_RETRY_MS) return NULL;
    if (!*gps.text && !prepare(&gps.queue[gps.head])) {
        gps.text[0] = '\0';
        return NULL;
    }
    return gps.text;
}

void A3GPS_Sent(uint32_t now)
{
    if (!*gps.text || !gps.count) return;
    gps.sent_at = now;
    gps.sent = 1;
}

int A3GPS_Ack(const char *msg)
{
    if (!msg || (strncmp(msg, "sample_saved:", 13U) != 0 &&
                 strncmp(msg, "saved:", 6U) != 0)) return 0;
    if (!gps.sent || !gps.count || strcmp(gps.expected, msg)) return 1;
    if (gps.final_item) {
        gps.head = (gps.head + 1U) % GPS_JOBS;
        --gps.count;
    } else ++gps.queue[gps.head].accepted;
    gps.sent = 0;
    gps.text[0] = gps.expected[0] = '\0';
    return 1;
}

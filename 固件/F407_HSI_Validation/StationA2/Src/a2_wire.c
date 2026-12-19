/* Counterpart of ws-monitor/lib/soil.js. No dynamic allocation, floating
 * point or sscanf. One immutable TF record produces one MQTT payload. */
#include "a2_wire.h"
#include <stdio.h>
#include <string.h>

static int station_id(const char *id)
{
    unsigned i;
    if (!id || !*id) return 0;
    for (i = 0; id[i]; ++i) {
        char c = id[i];
        if (i >= 23U || !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') ||
                          (c >= '0' && c <= '9') || c == '-' || c == '_')) return 0;
    }
    return 1;
}

static int hex_value(char c)
{
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    return -1;
}

static int batch_id(const char *batch, unsigned total)
{
    unsigned i;
    if (!batch || !total || total > 40U) return 0;
    for (i = 0; i < 16U; ++i) if (hex_value(batch[i]) < 0) return 0;
    return batch[16] == '\0';
}

static int complete(char *out, int length)
{
    if (length > 0 && length <= 320) return 1;
    out[0] = '\0';
    return 0;
}

int A2Wire_Cap(char out[321], const char *device)
{
    if (!out) return 0;
    out[0] = '\0';
    if (!station_id(device)) return 0;
    return complete(out, snprintf(out, 321, "{\"v\":1,\"device_id\":\"%s\","
                                  "\"type\":\"soil_cap\"}", device));
}

int A2Wire_HasCap(const char *msg, const char *device)
{
    size_t n;
    if (!msg || !station_id(device) || strncmp(msg, "S1_CAP:", 7) != 0) return 0;
    n = strlen(device);
    return strncmp(msg + 7, device, n) == 0 && strcmp(msg + 7 + n, ":40:320") == 0;
}

int A2Wire_End(char out[321], const char *device, const char *batch, unsigned total)
{
    if (!out) return 0;
    out[0] = '\0';
    if (!station_id(device) || !batch_id(batch, total)) return 0;
    return complete(out, snprintf(out, 321,
        "{\"v\":1,\"device_id\":\"%s\",\"type\":\"soil_end\","
        "\"batch\":\"%s\",\"total\":%u}", device, batch, total));
}

int A2Wire_Sample(char out[321], const char *device, const char *batch,
                  unsigned slot, unsigned total, const StationRecord *r)
{
    int n, count;
    unsigned t;
    if (!out) return 0;
    out[0] = '\0';
    if (!r || !r->seq || slot >= total || !station_id(device) || !batch_id(batch, total)) return 0;
    n = snprintf(out, 321,
        "{\"v\":1,\"device_id\":\"%s\",\"boot_id\":\"%08lx\",\"seq\":%lu,"
        "\"batch\":\"%s\",\"slot\":%u,\"total\":%u,\"sampled_at\":%lu,"
        "%s\"uptime_ms\":%lu,",
        device, (unsigned long)r->boot, (unsigned long)r->seq, batch, slot, total,
        (unsigned long)r->utc, r->utc ? "" : "\"time_valid\":false,", (unsigned long)r->uptime_ms);
    if (!complete(out, n)) return 0;
    if (r->error) {
        /* Preserve the numeric A1 error code without sending placeholder metrics. */
        count = snprintf(out + n, 321U - (unsigned)n, "\"valid\":false,\"error\":\"probe_%u\"}",
                         (unsigned)r->error);
    } else if (r->water_x10 > 1000U || r->ph_x10 > 140U) {
        /* A CRC-valid probe reply can still violate the server's ranges. */
        count = snprintf(out + n, 321U - (unsigned)n, "\"valid\":false,\"error\":\"range\"}");
    } else {
        t = (unsigned)(r->temp_x10 < 0 ? -(int)r->temp_x10 : r->temp_x10);
        count = snprintf(out + n, 321U - (unsigned)n,
            "\"valid\":true,\"temperature_c\":%s%u.%u,\"moisture_pct\":%u.%u,"
            "\"ec_us_cm\":%u,\"ph\":%u.%u}",
            r->temp_x10 < 0 ? "-" : "", t / 10U, t % 10U, r->water_x10 / 10U,
            r->water_x10 % 10U, (unsigned)r->ec, r->ph_x10 / 10U, r->ph_x10 % 10U);
    }
    return complete(out, count > 0 ? n + count : 0);
}

/* Parse one canonical integer plus its delimiter. S1 counts are in [0,40]. */
static int field(const char **cursor, unsigned *result)
{
    const char *p = *cursor;
    unsigned n;
    if (*p < '0' || *p > '9') return 0;
    n = (unsigned)(*p++ - '0');
    if (*p >= '0' && *p <= '9') {
        if (!n) return 0;
        n = 10U * n + (unsigned)(*p++ - '0');
    }
    if (n > 40U || *p != ':') return 0;
    *result = n;
    *cursor = p + 1;
    return 1;
}

int A2Wire_Ack(const char *msg, const char *batch, unsigned total,
               uint64_t *mask, uint32_t *valid)
{
    const char *p;
    uint64_t bits = 0;
    unsigned expected, saved, good, i, ones = 0;
    if (!mask || !valid || !msg || !batch_id(batch, total) ||
        strncmp(msg, "S1:", 3) || strncmp(msg + 3, batch, 16) || msg[19] != ':') return 0;
    p = msg + 20;
    if (!field(&p, &expected) || expected != total ||
        !field(&p, &saved) || saved > total || !field(&p, &good) || good > saved) return 0;
    for (i = 0; i < 10U; ++i) {
        int nibble = hex_value(*p++);
        if (nibble < 0) return 0;
        bits = (bits << 4) | (unsigned)nibble;
        while (nibble) {
            ++ones;
            nibble &= nibble - 1;
        }
    }
    if (*p || (bits >> total) != 0 || ones != saved) return 0;
    *mask = bits;
    *valid = good;
    return 1;
}

/* The production contract is S1 + G2.1 only. Never send a Bridge frame
 * or accept a new controller just because a station supports S1. The
 * standalone Bridge codec can be exercised in an isolated host fixture. */
#include "a3_link.h"
#include "a3_codec.h"
#include "a3_gps.h"
#include "a3_power.h"
#include "a2_air.h"
#include "station_time.h"
#include <string.h>
#include <stdio.h>

static struct {
    uint32_t boot, session, task, revision, ignored;
    int success, gps;
    char status[21];
} link;

void A3Link_Init(uint32_t boot)
{
    memset(&link, 0, sizeof(link));
    link.boot = boot;
    A3Link_Dirty();
}

void A3Link_Start(uint32_t session)
{
    link.session = session;
    link.gps = 0;
}

void A3Link_Dirty(void)
{
    link.revision = A3_Config()->version;
    snprintf(link.status, sizeof(link.status), "LOCAL V%lu", (unsigned long)link.revision);
}

const char *A3_Sync(void)
{
    if (!A3_Writable()) return A3State_Error() ? A3State_Error() : "NO TF";
    return link.status;
}

const char *A3Link_Next(uint32_t now)
{
    const char *gps;
    if (!link.session) return NULL;
    gps = A3GPS_Next(now);
    link.gps = gps != NULL;
    return gps;
}

void A3Link_Sent(uint32_t now)
{
    if (link.gps) A3GPS_Sent(now);
    link.gps = 0;
}

void A3Link_Input(const char *msg)
{
    /* /down is NOT /ack. The production website has no agreed config or
     * actuator contract yet. Reject rather than act on unauthorised input. */
    if (msg && *msg) ++link.ignored;
}

void A3Link_Complete(uint32_t task, int success)
{
    link.task = task;
    link.success = success;
    A3Link_Dirty();
}

/* Local status export for Bridge interoperability tests, not a publisher. */
int A3Link_Snapshot(const uint8_t salt[16], uint32_t seq, char out[321])
{
    const A3State *s = A3_Current();
    uint8_t bytes[47] = {0};
    if (!salt || !out || !A3State_Valid(&s->cfg) || strlen(A2Air_Device()) > 23U) return 0;
    bytes[0] = 'S';
    A3_Put32(bytes+1, StationTime_Utc());
    A3_Put32(bytes+5, link.boot);
    A3_Pack(bytes+9, &s->cfg);
    /* No server command has been admitted. Do not report local IDs as
     * confirmation of a server request. */
    if (s->queued) {
        A3_Put32(bytes+34, s->jobs[0].id);
        bytes[38] = s->jobs[0].slot;
    }
    A3_Put32(bytes+39, A3GPS_Task());
    A3_Put16(bytes+43, A3Power_MV());
    A3_Put16(bytes+45, (uint16_t)A3Power_MA());
    return A3_Encode(salt, seq, bytes, sizeof(bytes), out);
}

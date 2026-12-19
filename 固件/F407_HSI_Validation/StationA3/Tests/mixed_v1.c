/* Same scheduler tests as r1, with an rc1 peer which only returns transport
 * PUBACKs and never answers the control handshake. S1 must still drain. */
#define WIN32_LEAN_AND_MEAN /* the FAT host needs Windows types, not Winsock */
#include "integrated.c"
#include "control_v1.h"

static unsigned statuses, generations;
int Board_Salt(uint8_t salt[16])
{
    memset(salt,++generations,16);
    return 1;
}
int A3GPS_OffAlarm(void) { return 0; }
const char *A3GPS_State(void) { return "IDLE"; }
unsigned V1GPS_Progress(void) { return 0; }

static int mixed_send(const char *payload)
{
    if (session==4 && tick>=1180000U) printf("trace %u %s\n",(unsigned)tick,
        !strncmp(payload,"A3.",3) ? "status" : strstr(payload,"soil_end") ? "query" : "sample");
    if (!strncmp(payload,"A3.",3)) {
        assert(session && !tx && !*reply && strlen(payload)==185U);
        ++statuses;
        ready_at=tick+40U;
        tx=1;
        return 1;
    }
    if (session==4 && strstr(payload,"soil_end") && expected[3].total &&
        strstr(payload,expected[3].id) && received[3]==63U) {
        assert(statuses>=5);
        printf("PASS rc1 missing handshake, %u status publishes, S1 accepted final six samples\n",statuses);
    }
    return A2Air_Send(payload);
}
#define A2Air_Send mixed_send
#include "../Src/a2_upload.c"

/* Old application and storage sources are included verbatim. No access to
 * A3S3 headers or to the independent anchor. The host instruments only
 * hardware, time and unrelated main-loop services. */
#if !defined(A3_FIXTURE) || !defined(A3_BRIDGE_LAB) || !defined(_WIN64)
#error x64 isolated fixture only
#endif
#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#ifdef LEGACY_R1
#include "../../Src/a3_state.c"
#include "../../Src/a3_app.c"
void A3Link_Init(uint32_t boot) { (void)boot; }
void A3Link_Dirty(void) {}
void A3Link_Complete(uint32_t id,int ok) { (void)id; (void)ok; }
#elif defined(LEGACY_RC1)
#include "../../R2/store_v1.c"
#include "../../R2/control_v1.c"
#else
#error Choose one legacy reader
#endif

static unsigned salts,starts;
static uint32_t started;
extern const char *station;
const char *A2Air_Device(void) { return station; }
int Board_Salt(uint8_t out[16]) { memset(out,++salts,16); return 1; }
uint32_t Board_Now(void) { return 0; }
void Board_Print(const char *s) { (void)s; }
uint32_t StationTime_Utc(void) { return 1797382800U; }
const char *StationTime_Source(void) { return "RTC"; }
uint32_t StationTime_Capture(uint32_t now) { (void)now; return StationTime_Utc(); }
int A3Station_CanSeal(void) { return 1; }
void A3Station_Reschedule(int changed) { (void)changed; }
void A2Upload_Request(void) { assert(0); }
uint32_t A2Store_Count(void) { return 0; }
void A3Power_Init(void) {}
uint16_t A3Power_MV(void) { return 0; }
int16_t A3Power_MA(void) { return 0; }
void A3Cam_Init(void) {}
void A3Cam_Poll(uint32_t t,int m,int io) { (void)t; (void)m; (void)io; }
int A3Cam_Start(uint32_t id,unsigned slot,uint32_t t) { (void)id; (void)slot; (void)t; assert(0); return 0; }
int A3Cam_Busy(void) { return 0; }
int A3Cam_Result(void) { return 0; }
const char *A3Cam_State(void) { return "IDLE"; }
int A3Cam_Next(uint32_t n,A3Photo *p) { (void)n; (void)p; return 0; }
int A3GPS_Busy(void) { return 0; }
int A3GPS_Result(void) { return 0; }
int A3GPS_OffAlarm(void) { return 0; }
const char *A3GPS_State(void) { return "IDLE"; }
unsigned V1GPS_Progress(void) { return 0; }
const char *A3GPS_Next(uint32_t t) { (void)t; assert(0); return NULL; }
void A3GPS_Sent(uint32_t t) { (void)t; assert(0); }
int A3GPS_Request(uint32_t id,uint32_t now)
{
    (void)now;
    ++starts; started=id;
    return 1;
}

/* Return the pre-action writable status. Calling a real action proves a
 * negative control would be meaningful if the scanner returned success. */
int legacy_probe(int verbose)
{
    int mounted,photo;
    uint32_t loaded;
    const char *cause;
    salts=starts=started=0;
    A3_Init(777);
    A3_Mount(1);
    cause=A3State_Error();
    mounted=A3_Writable();
    loaded=A3_Current()->nextId;
#ifdef LEGACY_R1
    (void)A3_Locate();
#else
    {
        uint8_t original[25]={'L'};
        A3_Put32(original+1,StationTime_Utc()+30U);
        A3_Put32(original+5,105U);
        execute(original,0);
    }
#endif
    photo=A3_Shoot(1);
    if (!mounted) assert(cause && !salts && !starts && !photo);
    if (verbose)
        printf("old=%s%s next=%lu salt=%u GPS=%u/%lu photo=%d\n",
               mounted ? "UNSAFE" : "REFUSED ",cause ? cause : "",
               (unsigned long)loaded,salts,starts,(unsigned long)started,photo);
    return mounted;
}

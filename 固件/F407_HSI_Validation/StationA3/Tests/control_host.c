/* Public rc1 vectors, fake registers and a process-local FAT32 volume. */
#include "log_ram.h"
#include "control_v1.h"
#include "a3_link.h"
#include "a3_schedule.h"
#include "a3_gps.h"
#include "a3_power.h"
#include "station.h"
#include "station_time.h"
#include "a2_upload.h"
#include "a2_air.h"
#include "a2_store.h"
uint32_t A2Store_Count(void) { return 0; }
#include "app_config.h"
#include <stdlib.h>
#define A3_CAM_HOST
#include "../R2/a3_camera.c"

static uint32_t tick=0xfffff000U, utc=1797341476U, session, boot=0x12345678U;
static unsigned seals, gps_runs, salts, gps_slots;
static int gps_active, gps_result, can_io=1, rng=1;
uint32_t Board_Now(void) { return tick; }
void Board_Print(const char *s) { (void)s; }
int Board_Salt(uint8_t b[16])
{
    unsigned i, base=salts ? 0x20U + salts - 1U : 0x60U;
    if (!rng) return 0;
    for (i=0;i<16;++i) b[i]=(uint8_t)(i+base);
    ++salts;
    return 1;
}
const char *A2Air_Device(void) { return CLOUD_DEVICE_ID; }
void A3Power_Init(void) {}
uint16_t A3Power_MV(void) { return 0; }
int16_t A3Power_MA(void) { return 0; }
uint32_t StationTime_Utc(void) { return utc; }
uint32_t StationTime_Capture(uint32_t now) { assert(now==tick);return utc; }
const char *StationTime_Source(void) { return utc ? "RTC" : "UNSET"; }
int A3Station_CanSeal(void) { return can_io; }
void A3Station_Reschedule(int changed) { (void)changed; }
void A2Upload_Request(void) { ++seals; }
int A3GPS_Busy(void) { return gps_active; }
int A3GPS_Request(uint32_t id,uint32_t now)
{
    assert(tick==now && id && !gps_active);
    gps_result=0; gps_active=1; ++gps_runs; gps_slots=0;
    return 1;
}
int A3GPS_Result(void) { return gps_result; }
int A3GPS_OffAlarm(void) { return 0; }
const char *A3GPS_State(void) { return gps_result<0 ? "NO FIX" : "FIX"; }
unsigned V1GPS_Progress(void) { return gps_slots; }
const char *A3GPS_Next(uint32_t t) { (void)t; return NULL; }
void A3GPS_Sent(uint32_t t) { (void)t; assert(0); }

static void restart(int fresh)
{
    gps_active=gps_result=gps_slots=0;
    attach_image(fresh ? FRESH_32 : REMOUNT);
    A3_Init(boot);
    A3_Mount(1);
    A3Link_Start(++session);
}

static void seed(unsigned highest, uint32_t next_id, unsigned salt_seed)
{
    A3State s;
    V1Journal j={0};
    attach_image(FRESH_32);
    A3State_Default(&s,next_id);
    assert(A3State_Load(&s));
    s.cfg.version=7; s.uploaded=90;
    assert(A3State_Save(&s)); /* legacy sector */
    assert(V1Load(&s,&j));
    assert(s.cfg.version==7 && s.uploaded==90);
    j.recent[0].id=highest; j.recent[0].op='1'; j.recent[0].code=2;
    j.last[0]='1'; j.last[5]=(uint8_t)highest;
    assert(V1Save(&s,&j));
    salts=salt_seed-0x20U+1U;
    restart(0);
    assert(A3_Writable());
}

int main(int argc,char **argv)
{
    char line[160];
    setvbuf(stdout,NULL,_IONBF,0);
    if (argc==2 && !strcmp(argv[1],"--trace36")) seed(104,502,0xa0);
    else if (argc==2 && !strcmp(argv[1],"--ready")) seed(104,502,0xc0);
    else { assert(argc==1); seed(100,456,0x20); }
    while (fgets(line,sizeof(line),stdin)) {
        unsigned x=(unsigned)strtoul(line+1,NULL,10);
        line[strcspn(line,"\r\n")]=0;
        switch(line[0]) {
        case 'N': {
            const char *frame;
            tick+=x; frame=A3Link_Next(tick);
            if (frame) A3Link_Sent(tick);
            puts(frame ? frame : "-"); continue;
        }
        case 'I': A3Link_Input(line+1); break;
        case 'T': utc=x; break;
        case 'B': can_io=x; break;
        case 'R': A3Link_Start(++session); break;
        case 'M': ++boot; restart(x); break;
        case 'H': rng=x;A3Link_Start(++session);break;
        case 'E': fail_sync=1; break;
        case 'X': {
            /* Corrupt ONLY the newest committed snapshot on the RAM disk.
             * Older good sectors must remain present to exercise fail-closed recovery. */
            DIR d;
            FILINFO info;
            FIL f;
            uint8_t tail[512];
            char path[40], newest[13]={0};
            unsigned i, hits=0, intact=0;
            UINT n;
            assert(f_opendir(&d,"0:/W3STATE")==FR_OK);
            for (;;) {
                assert(f_readdir(&d,&info)==FR_OK);
                if (!info.fname[0]) break;
                if (info.fsize>=512U && strcmp(info.fname,newest)>0)
                    snprintf(newest,sizeof(newest),"%s",info.fname);
            }
            assert(f_closedir(&d)==FR_OK && newest[0]);
            snprintf(path,sizeof(path),"0:/W3STATE/%s",newest);
            assert(f_open(&f,path,FA_READ)==FR_OK);
            assert(f_lseek(&f,f_size(&f)-512U)==FR_OK);
            assert(f_read(&f,tail,512U,&n)==FR_OK && n==512U && f_close(&f)==FR_OK);
            assert(!memcmp(tail,"A3S2",4));
            for (i=0;i<sizeof(image);i+=512U) {
                if (!memcmp(image+i,tail,512U)) { image[i+508]^=1U; ++hits; }
                else if (!memcmp(image+i,"A3S2",4)) ++intact;
            }
            assert(hits==1 && intact);
            break;
        }
        case 'G': gps_slots=x; if (x==12) {gps_result=1;gps_active=0;A3_Poll(tick,1);} break;
        case 'J': assert(A3_Shoot(1)==1); break;
        case 'W': { /* stop between slots, before the next camera Start */
            unsigned i;
            for (i=0;i<5000U && (fake_shots<x || A3Cam_Busy());++i) {
                tick+=5; A3_Poll(tick,1);
            }
            assert(fake_shots==x && !A3Cam_Busy());
            break;
        }
        case 'P': while (x--) {tick+=5;A3_Poll(tick,1);} break;
        case 'F': fake_mode=x ? NO_SENSOR : OK_FRAME;break;
        case 'L': {
            A3Config c=*A3_Config(); c.brightness=(uint8_t)x;
            assert(A3_Apply(&c)==1);break;
        }
        case 'Q':
            printf("%lu %u %u %u %u %d %u\n",(unsigned long)A3_Config()->version,
                seals,gps_runs,fake_shots,A3_Current()->queued,A3_Writable(),A3_Config()->brightness);
            continue;
        default: assert(0);
        }
        puts("OK");
    }
    return 0;
}

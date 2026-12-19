#include "log_ram.h"
/* Include the production state machine here so the tests can interrupt
 * exactly after sync and before index publication. */
#define A3_CAM_HOST
#include "../Src/a3_camera.c"

static uint32_t t=0xfffffc00U;
static void tick(void) { t+=7; A3Cam_Poll(t,1,1); }
static void mount_cam(int how)
{
    attach_image(how);
    A3Cam_Init();
    tick();
}

static int run(void)
{
    unsigned loops=0;
    while (A3Cam_Busy()) {
        assert(++loops<3500U);
        tick();
    }
    assert(!dma_busy && !sensor_running && !fake_errors);
    return A3Cam_Result();
}

static int take(uint32_t group,unsigned slot)
{
    assert(A3Cam_Start(group,slot,1797260230U));
    assert(!A3Cam_Start(group,slot,0));
    assert(!A3Cam_Work(NULL));
    return run();
}
static void history(int mode)
{
    unsigned k,bytes;
    A3Photo p;
    uint8_t jpg[1100];
    uint32_t crc32;
    unsigned initial=fake_shots;
    mount_cam(mode);
    assert(!A3Cam_History(0,&p) && !A3Cam_Next(0,&p));
    assert(!A3Cam_Start(0,0,0) && !A3Cam_Start(1,4,0));
    assert(A3Cam_Work(&bytes) && bytes==110528U);
    for (k=0;k<56;k++) {
        assert(take(0x80000000U+k/4U,k%4U)==1);
        assert(!strcmp(A3Cam_State(),"SAVED") && regs[0x3008]==0x42);
        assert(!A3Cam_Result());
    }
    mount_cam(REMOUNT);
    for (k=0;k<56;k++) {
        assert(A3Cam_History(k,&p) && p.id==56-k);
        assert(p.group==0x80000000U+(55-k)/4U && p.slot==(55-k)%4U && p.utc==1797260230U);
        assert(A3Cam_Next(k,&p) && p.id==k+1U);
    }
    assert(!A3Cam_History(56,&p) && !A3Cam_Next(56,&p));
    assert(A3Cam_History(0,&p) && p.bytes==59001);
    crc32=0xffffffffU;
    for (k=0;k<p.bytes;) {
        unsigned n=p.bytes-k>sizeof(jpg)?sizeof(jpg):p.bytes-k;
        assert(A3Cam_Read(&p,k,jpg,n));
        crc32=TF_Crc32Update(crc32,jpg,n);
        k+=n;
    }
    assert((crc32 ^ 0xffffffffU)==p.crc);
    assert(!A3Cam_Read(&p,0xffffffffU,jpg,1));
    assert(!A3Cam_Read(&p,p.bytes-1U,jpg,2));
    assert(take(p.group,p.slot)==1 && !strcmp(A3Cam_State(),"REUSED"));
    assert(fake_shots==initial+56);
}

static void interrupt_at(enum Step s,uint32_t group)
{
    unsigned loops=0;
    assert(A3Cam_Start(group,0,0));
    while (cam.step!=s) { assert(++loops<1500U); tick(); }
    /* Simulated power loss. Discard open FIL and main-loop variables. */
    mount_cam(REMOUNT);
}

static void faults(void)
{
    unsigned shots;
    A3Photo p;
    FIL file;
    FILINFO fi;
    UINT wrote;
    mount_cam(FRESH_32);
    interrupt_at(PUBLISH,1);
    shots=fake_shots;
    assert(!A3Cam_History(0,&p));
    assert(take(1,0)==1 && fake_shots==shots && !strcmp(A3Cam_State(),"REUSED"));
    assert(A3Cam_History(0,&p) && p.id==1 && p.utc==0);
    interrupt_at(WRITE,2);
    shots=fake_shots;
    assert(take(2,0)==1 && fake_shots==shots+1);
    assert(A3Cam_History(0,&p) && p.id==3 && p.group==2);
    assert(A3Cam_Next(1,&p) && p.id==3);
    assert(f_stat(DIR_NAME "/00000002.JPG",&fi)==FR_OK && !fi.fsize);
    interrupt_at(PUBLISH,3);
    shots=fake_shots;
    assert(f_open(&file,DIR_NAME "/00000004.IDX",FA_WRITE|FA_CREATE_NEW)==FR_OK);
    assert(f_write(&file,"TORN",4,&wrote)==FR_OK && wrote==4 && f_close(&file)==FR_OK);
    assert(take(3,0)==1 && fake_shots==shots);
    assert(A3Cam_History(0,&p) && p.id==4 && p.group==3);
    assert(f_stat(DIR_NAME "/00000004.IDX",&fi)==FR_OK && fi.fsize==4);
    assert(f_stat(DIR_NAME "/00000004.I00",&fi)==FR_OK && fi.fsize==32);
    assert(A3Cam_Start(4,1,0));
    while (cam.step!=REOPEN) { tick(); assert(A3Cam_Busy()); }
    /* Inject a corrupted data sector before the first readback. */
    for (shots=0;shots<sizeof(image);shots+=512) {
        if (!memcmp(image+shots,RAW+1,30)) image[shots+25]^=1;
    }
    assert(run()==-1 && !strcmp(A3Cam_State(),"CRC ERR"));
    assert(A3Cam_History(0,&p) && p.id==4);
    assert(A3Cam_Start(5,1,0));
    while (cam.step!=RESERVE) { tick(); assert(A3Cam_Busy()); }
    fail_sync=1;
    assert(run()==-1);
    mount_cam(REMOUNT);
    assert(take(5,1)==1);
    assert(A3Cam_Start(6,0,0));
    while (cam.step!=SNAPSHOT) { tick(); assert(A3Cam_Busy()); }
    A3Cam_Poll(t,0,0);
    assert(A3Cam_Result()==-1 && !dma_busy && !sensor_running && !reset_high);
    assert(!A3Cam_Start(6,0,0) && !A3Cam_History(0,&p));
}
static void sensor(void)
{
    unsigned count;
    A3Photo p;
    mount_cam(FRESH_16);
    for (fake_mode=NO_SENSOR;fake_mode<=BAD_SLEEP;fake_mode++) {
        if (fake_mode==ONE_LARGE) continue;
        assert(take(8,0)==-1 && !reset_high);
        assert(!A3Cam_History(0,&p));
    }
    fake_mode=ONE_LARGE;
    count=fake_shots;
    assert(take(9,2)==1 && fake_shots==count+2 && fake_quality==8);
    assert(A3Cam_History(0,&p) && p.group==9 && p.slot==2);
    fake_mode=OK_FRAME;
    assert(A3Cam_Start(10,0,0));
    for (count=0;count<500;count++) A3Cam_Poll(t+=10,1,0);
    assert(cam.step==FIND && run()==1);
}
int main(void)
{
    history(FRESH_16);
    history(FRESH_32);
    puts("PASS camera RAM FAT16/32 56 images each, CRC/range, history, restart, no duplicate shutter");
    faults();
    puts("PASS power loss before write/index, torn index, failed sync, bad CRC and card loss during DMA");
    sensor();
    puts("PASS missing OV5640, wrong dimensions, truncated JPEG, DMA timeout, overflow/retry, standby, tick wrap");
    return 0;
}

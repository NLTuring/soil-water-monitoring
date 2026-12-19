/* Non-demo profile: load independently encoded pages into the RAM-only FAT. */
#define main fixture_main
#include "control_host.c"
#undef main
#include "flash_anchor.h"
#include <fcntl.h>
#include <io.h>

unsigned site_shots(void);
int site_before_publish(void);
void site_no_sensor(int missing);
static uint32_t words[R2_FLASH_ANCHOR_WORDS*64];
static unsigned flash_programs;
static int program(void *ctx,unsigned index,uint32_t value)
{
    (void)ctx;
    TEST(index<sizeof(words)/sizeof(words[0]) && words[index]==UINT32_MAX);
    words[index]=value;
    ++flash_programs;
    return 1;
}
static const R2FlashAnchor media={words,64,program,NULL};
static int read_flash(R2Anchor *out)
{
    if (!R2Flash_Read(&media,out)) return 0;
    anchor=*out;
    return 1;
}
static int append_flash(const R2Anchor *old,const R2Anchor *next)
{
    if (!R2Flash_Cas(&media,old,next)) return 0;
    anchor=*next;
    return 1;
}
int R2Flash_Attach(void)
{
    R2Anchor tip;
    R2_SetAnchor(NULL,NULL);
    if (!R2Flash_Read(&media,&tip)) return 0;
    anchor=tip;
    R2_SetAnchor(read_flash,append_flash);
    return 1;
}
static void load(const char *path,unsigned bytes)
{
    uint8_t buf[1536];
    FIL f;
    UINT n;
    TEST(fread(buf,1,bytes,stdin)==bytes);
    TEST(f_open(&f,path,FA_CREATE_NEW|FA_WRITE)==FR_OK);
    TEST(f_write(&f,buf,bytes,&n)==FR_OK && n==bytes && f_close(&f)==FR_OK);
}
static void send_status(void)
{
    TEST(A3Link_Next(tick) && ctrl.offer==STATUS_FRAME);
    A3Link_Sent(tick);
}
static void acknowledge(void)
{
    uint8_t b[13]={'K'};
    A3_Put32(b+1,ctrl.sent); A3_Put32(b+5,ctrl.version); A3_Put32(b+9,ctrl.command);
    down(b,sizeof(b)); TEST(!ctrl.waiting);
}
static void handshake(void)
{
    uint8_t b[22]={'B',1,1};
    send_status(); A3_Put32(b+18,StationTime_Utc()); down(b,sizeof(b));
    send_status(); acknowledge(); TEST(ctrl.ready);
}
static void restart(unsigned id)
{
    attach_image(REMOUNT); G2_Init(tick); A3_Init(id); A3_Mount(1);
    TEST(A3_Writable() && authorized==3 && R2_Check());
    A3Link_Start(id); TEST(ctrl.active);
}
static void poll_photo(void)
{
    tick+=7; A3_Poll(tick,1); TEST(A3_Writable() && tick<300000U);
}
static void actions(void)
{
    uint8_t cfg[25]={'C'},shot[9]={'4'},status[100];
    unsigned n,slot;
    A3Photo photo;
    handshake();
    A3_Put32(cfg+1,BASE+1800); A3_Put32(cfg+5,1); A3_Put32(cfg+9,1);
    A3_Put16(cfg+13,45); A3_Put16(cfg+15,5);
    A3_Put16(cfg+17,480); A3_Put16(cfg+19,960); memset(cfg+21,255,4);
    down(cfg,25); TEST(journal.unconfirmed && current.cfg.version==2);
    send_status(); /* lost K, then reset */
    restart(2); TEST(journal.unconfirmed); handshake(); down(cfg,25);
    TEST(current.cfg.version==2 && current.cfg.sample_s==45 && current.cfg.upload_min==5);
    TEST(current.cfg.count==2 && current.cfg.minute[0]==480 && current.cfg.minute[1]==960);
    TEST(current.cfg.brightness==80 && current.cfg.dark_s==120);
    pack(status,tick,pending_result()); TEST(A3_Get32(status+30)==2 && status[55]==DONE);
    send_status(); acknowledge();
    puts("PASS config readback, local display unchanged, lost K and duplicate after reboot");
    A3_Put32(shot+1,BASE+1800); A3_Put32(shot+5,2);
    down(shot,9); down(shot,9); TEST(current.queued==1 && current.nextId==2);
    for (slot=0;slot<4;slot++) {
        if (slot==1) {
            while (!site_before_publish()) poll_photo();
            TEST(site_shots()==2); restart(3); handshake(); down(shot,9);
        }
        while (current.queued && current.jobs[0].slot==slot) poll_photo();
        TEST(journal.recent->mask==((1U<<(slot+1))-1U) && site_shots()==slot+1);
        if (slot==2) { A3Link_Start(0); A3Link_Start(4); handshake(); down(shot,9); }
    }
    TEST(!current.queued && journal.unconfirmed && journal.recent->code==DONE);
    send_status(); restart(5); handshake(); down(shot,9);
    TEST(!current.queued && current.nextId==2 && site_shots()==4 && !journal.unconfirmed);
    for (n=0;n<4;n++) TEST(A3Cam_History(n,&photo) && photo.group==1 && photo.slot==3-n);
    TEST(!A3Cam_History(4,&photo));
    puts("PASS four slots, power cut before index, reconnect, lost terminal K, album contains four only");
    shot[0]='1'; A3_Put32(shot+5,3); down(shot,9);
    while (current.queued) poll_photo();
    TEST(site_shots()==5 && journal.recent->code==DONE && journal.recent->mask==1);
    send_status(); acknowledge();
    A3_Put32(shot+5,4); down(shot,9);
    while (site_shots()==5) poll_photo();
    restart(6); handshake(); down(shot,9);
    while (current.queued) poll_photo();
    TEST(site_shots()==6 && journal.recent->code==INTERRUPTED && journal.recent->reason==10);
    send_status(); acknowledge();
    site_no_sensor(1); A3_Put32(shot+5,5); down(shot,9);
    while (current.queued) poll_photo();
    TEST(site_shots()==6 && journal.recent->code==FAILED && journal.recent->reason==3);
    puts("PASS single, cut after shutter does not re-expose, missing sensor reports failure");
    send_status(); acknowledge(); site_no_sensor(0);
    /* Schedule the next local minute, then reset within that same minute. */
    A3_Put32(cfg+5,6); A3_Put32(cfg+9,2);
    A3_Put16(cfg+17,(uint16_t)((StationTime_Utc()/60U+481U)%1440U));
    memset(cfg+19,255,6); down(cfg,25);
    TEST(current.cfg.version==3 && current.cfg.count==1);
    send_status(); acknowledge();
    tick+=(60U-StationTime_Utc()%60U)*1000U;
    poll_photo(); TEST(current.queued==1 && current.jobs[0].count==4);
    while (current.queued) poll_photo();
    TEST(site_shots()==10 && current.lastMinute==StationTime_Utc()/60U);
    restart(7); handshake(); poll_photo(); TEST(!current.queued && site_shots()==10);
    TEST(A3_Shoot(1)==1);
    while (current.queued) poll_photo();
    TEST(site_shots()==11 && A3Cam_History(0,&photo) && photo.slot==0);
    TEST(journal.recent->id==6 && current.cfg.version==3);
    puts("PASS scheduled four once per minute across reboot, local shot and album after remote tasks");
}
int main(void)
{
    int mode;
    memset(words,0xff,sizeof(words));
    mode=fgetc(stdin); TEST(mode=='N' || mode=='X' || mode=='D');
    if(mode=='P' || mode=='X') {
        TEST(fread(words,1,68,stdin)==68);
        attach_image(FRESH_32);
        TEST(f_mkdir("0:/W3STATE")==FR_OK);
        load("0:/W3STATE/SC999999.BIN",1024);
        load("0:/W3STATE/SC999998.BIN",1024);
        load("0:/W3STATE/NS000001.BIN",1536);
        attach_image(REMOUNT);
    } else attach_image(FRESH_32);
    if (mode=='D') {
        FIL marker;
        UINT count;
        uint8_t byte=0x5a;
        TEST(f_open(&marker,"0:/KEEP.BIN",FA_CREATE_NEW|FA_WRITE)==FR_OK);
        TEST(f_write(&marker,&byte,1,&count)==FR_OK && count==1 && f_close(&marker)==FR_OK);
        G2_Init(0); A3_Init(1);
        TEST(!A3_R2_EnrollIfBlank() && A3State_Error() && !strcmp(A3State_Error(),"NOT FRESH"));
        TEST(flash_programs==0 && words[0]==UINT32_MAX);
        puts("PASS non-virgin TF remains untouched and anchor blank");
        return 0;
    }
    G2_Init(0); A3_Init(1);
    if (mode=='P') {
        TEST(A3_R2_EnrollIfBlank() && anchor.generation==1 && R2_Check() && flash_programs==17);
        A3_Mount(1);
        TEST(A3_Writable() && authorized==3 && current.cfg.count==0);
        TEST(journal.review_generation==R2_SITE_GENERATION && journal.review_mask==R2_SITE_MASK);
        TEST(A3_R2_EnrollIfBlank() && anchor.generation==1 && R2_Check() && flash_programs==17);
        puts("PASS imported cloud epoch/generation/mask, blank TF+sector7 one-time seed; rerun only verifies existing state");
        return 0;
    }
    if (mode=='N') {
        TEST(A3_R2_EnrollIfBlank() && anchor.generation==1 && R2_Check() && flash_programs==17);
        A3_Mount(1);
        TEST(A3_Writable() && authorized==3 && current.cfg.count==0);
        TEST(A3_R2_EnrollIfBlank() && anchor.generation==1 && R2_Check() && flash_programs==17);
        salt[0]=1; A3Link_Start(1);
        puts("PASS explicit one-time blank-sector and virgin-card enrollment; repeat check is read-only");
        actions();
        return 0;
    }
    A3_Mount(1);
    if (fgetc(stdin)=='X') {
        TEST(!A3_Writable() && !authorized && !ctrl.active && !starts);
        TEST(A3State_Error() && !strcmp(A3State_Error(),"SITE REVIEW"));
        puts("PASS mismatched enrollment rejected before control");
        return 0;
    }
    TEST(A3_Writable() && authorized==3 && !current.cfg.count && R2_Check());
    salt[0]=1; A3Link_Start(1);
    TEST(ctrl.active && !ctrl.installed && !starts && anchor.generation==1);
    actions();
    A3_Mount(0); words[15]^=1;
    A3_Init(2); A3_Mount(1); A3Link_Start(2);
    TEST(!A3_Writable() && !authorized && !ctrl.active && !starts);
    puts("PASS site seed, RAM FAT remount, review, session start, bad Flash seal locks control");
    return 0;
}

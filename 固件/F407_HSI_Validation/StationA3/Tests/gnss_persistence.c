/* Host only (gnss_persistence.cmd). Real rc1 code is included unchanged so
 * its static execute, lookup, trusted_time and state scanner can be exercised
 * without any transport. The only disk is the process-local log_ram image.
 * Everything prefixed GP or described as MODEL is an experiment for ONE L.
 * No packet fields, unused A3S2 bytes, station keys or firmware are changed. */
#if !defined(A3_FIXTURE) || !defined(A3_BRIDGE_LAB) || !defined(_WIN64)
#error Use the isolated x64 host build
#endif
#include <setjmp.h>
#include <stddef.h>
#include <stdint.h>
#define disk_read  ram_read
#define disk_write ram_write
#define disk_ioctl ram_ioctl
#include "log_ram.h"
#undef disk_read
#undef disk_write
#undef disk_ioctl
#include "../R2/store_v1.c"
#include "../R2/control_v1.c"

#define ORIGIN 1797382800U
#define EXPIRY (ORIGIN+30U)
#define COMMAND 105U
#define LOCAL 459U
#define GRANT 464U
#define OLD 104U
#define GP_MAGIC "LABG"
#define STATE_MAGIC "A3S2"
static uint32_t tick, rtc, call_id, call_time;
static unsigned calls, accepted, epoch_seed;
static uint8_t request[25];
static int rtc_valid, rtc_back, validated, reconciled;

/* Replace only hardware and unrelated main-loop services. A3GPS_Request is
 * an observer. Neither the call counter nor call_id is a recovery input. */
const char *A2Air_Device(void) { return "ws_dev_demo"; }
int Board_Salt(uint8_t out[16]) { memset(out,++epoch_seed,16); return 1; }
uint32_t Board_Now(void) { return tick; }
void Board_Print(const char *s) { (void)s; }
uint32_t StationTime_Utc(void) { return rtc; }
const char *StationTime_Source(void) { return rtc_valid ? "RTC" : "UNSET"; }
uint32_t StationTime_Capture(uint32_t now) { return rtc=ORIGIN+now/1000U-(rtc_back ? 1U : 0U); }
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
    assert(id && now==tick);
    ++calls; call_id=id; call_time=now;
    return 1;
}

/* Intercept FatFs disk callbacks, never raw devices. Each selected read is
 * the data-sector read AFTER its own write and CTRL_SYNC, not I/O on the
 * previous page, directory or FAT. Cuts abandon the stack without f_close. */
enum Fault { CLEAN, REJECT_WRITE, BAD_SYNC, BAD_READ, BAD_COMPARE, TORN,
             EXACT, LATE, BACKWARD, NO_RTC };
static struct {
    enum Fault fault;
    const char *magic;
    DWORD lba;
    unsigned synced, fired, edge, stop, tracing, writes, syncs, verifies;
} io;
static jmp_buf power_cut;
static void arm(const char *magic,enum Fault fault)
{
    memset(&io,0,sizeof(io)); io.magic=magic; io.fault=fault;
}
static void edge(void)
{
    if (io.tracing && ++io.edge==io.stop) longjmp(power_cut,1);
}
DRESULT disk_write(BYTE drive,const BYTE *b,DWORD sector,UINT n)
{
    BYTE torn[SECTOR];
    int data=n==1 && (!memcmp(b,STATE_MAGIC,4) || !memcmp(b,GP_MAGIC,4));
    if (data && (!io.magic || !memcmp(b,io.magic,4))) {
        io.lba=sector; io.synced=0;
        if (io.fault==REJECT_WRITE) { ++io.fired; return RES_ERROR; }
        if (io.fault==TORN) {
            /* A torn prefix with an invalid CRC on this synthetic volume. */
            memcpy(torn,b,256); memset(torn+256,0,256); b=torn; ++io.fired;
        }
    }
    if (ram_write(drive,b,sector,n)!=RES_OK) return RES_ERROR;
    ++io.writes; edge();
    return RES_OK;
}
DRESULT disk_ioctl(BYTE drive,BYTE cmd,void *arg)
{
    if (cmd==CTRL_SYNC && io.lba && !io.synced) {
        io.synced=1;
        if (io.fault==BAD_SYNC) { ++io.fired; fail_sync=1; }
    }
    if (ram_ioctl(drive,cmd,arg)!=RES_OK) return RES_ERROR;
    ++io.syncs; edge();
    return RES_OK;
}
DRESULT disk_read(BYTE drive,BYTE *b,DWORD sector,UINT n)
{
    int verify=io.lba && io.synced && sector==io.lba && n==1;
    if (verify && io.fault==BAD_READ) { fail_read=1; ++io.fired; }
    if (ram_read(drive,b,sector,n)!=RES_OK) return RES_ERROR;
    if (verify) {
        io.lba=0; ++io.verifies;
        switch (io.fault) {
        case BAD_COMPARE: b[100]^=1; ++io.fired; break; /* only returned buffer */
        case EXACT: tick=30000; ++io.fired; break;
        case LATE: tick=31000; ++io.fired; break;
        case BACKWARD: rtc_back=1; ++io.fired; break; /* monotonic tick stays put */
        case NO_RTC: rtc_valid=0; ++io.fired; break;
        default: break;
        }
        edge();
    }
    return RES_OK;
}

static uint32_t crc508(const uint8_t *b) { return TF_Crc32Update(UINT32_MAX,b,508)^UINT32_MAX; }
static void set_time(uint32_t ms)
{
    tick=ms; rtc_valid=1; rtc_back=0; StationTime_Capture(ms);
    ctrl.challenge_at=0; ctrl.reference=ORIGIN; ctrl.clock_bad=0; ctrl.last_clock=0;
}
static void cold(int fresh)
{
    arm(NULL,CLEAN);
    fail_sync=fail_read=corrupt_next=validated=reconciled=0;
    attach_image(fresh ? FRESH_32 : REMOUNT);
    assert(fs.fs_type==FS_FAT32);
    /* Drop the static store's caches too. Only RAM disk bytes survive. */
    memset(&file,0,sizeof(file)); memset(page,0,sizeof(page)); memset(check,0,sizeof(check));
    index_no=rows=0; error=NULL;
    A3_Init(777); set_time(0);
}
static void seed(uint32_t next)
{
    unsigned k;
    A3State legacy;
    V1Journal j;
    calls=accepted=epoch_seed=0; call_id=call_time=0;
    memset(request,0,sizeof(request)); request[0]='L';
    A3_Put32(request+1,EXPIRY); A3_Put32(request+5,COMMAND);
    cold(1);
    A3State_Default(&legacy,next);
    legacy.cfg.version=7; legacy.uploaded=90;
    if (next>458) { legacy.queued=1; legacy.jobs[0].id=458; legacy.jobs[0].count=4; }
    assert(A3State_Load(&legacy) && A3State_Save(&legacy));
    assert(!memcmp(page,"A3S1",4) && index_no==1 && rows==1);
    A3_Mount(1); /* real A3S1 -> A3S2, new segment */
    assert(A3_Writable() && current.nextId==next && current.uploaded==90 && current.cfg.version==7);
    assert(index_no==2 && rows==1 && !memcmp(page,STATE_MAGIC,4));
    j=journal;
    for (k=OLD+1-V1_KEEP;k<=OLD;++k) {
        uint8_t prior[25]={'1'};
        A3_Put32(prior+1,ORIGIN-1); A3_Put32(prior+5,k);
        record(&j,prior,DONE,0); j.recent[0].task=k+100; j.recent[0].mask=1;
    }
    j.unconfirmed=0;
    assert(store_journal(&j));
    assert(index_no==2 && rows==2 && journal.recent[15].id==89);
    set_time(0);
}

static void real_baseline(void)
{
    A3State old;
    V1Result r;
    seed(LOCAL);
    assert(sizeof(A3State)==108 && offsetof(A3State,nextId)==24 && offsetof(A3State,jobs)==36);
    assert(sizeof(V1Result)==20 && sizeof(V1Journal)==364 && offsetof(V1Journal,recent)==16);
    assert(offsetof(V1Journal,last)==336 && offsetof(V1Journal,unconfirmed)==361);
    assert(!memcmp(page+4,A2Air_Device(),12) && !memcmp(page+32,&current,108));
    assert(!memcmp(page+140,&journal,364) && A3_Get32(page+156)==OLD && A3_Get32(page+481)==OLD);
    assert(page[501]==0 && A3_Get32(page+504)==0 && crc508(page)==A3_Get32(page+508));
    puts("REAL A3S2[512] magic@0 station@4+28 A3State@32+108 nextId@56 jobs@68 journal@140+364 epoch@140 recent@156+16x20 last@476+25 unconfirmed@501 padding@502+2 zero@504+4 CRC@508");
    /* Direct R2 internal dispatch. These checks do not use the GP model. */
    {
        static const enum Fault faults[]={EXACT,LATE,BACKWARD,NO_RTC,BAD_SYNC,BAD_READ,BAD_COMPARE};
        unsigned i;
        for (i=0;i<sizeof(faults)/sizeof(faults[0]);++i) {
            seed(LOCAL);set_time(29999);arm(STATE_MAGIC,faults[i]);
            execute(request,tick);r=pending_result();
            assert(io.fired==1 && !calls && !gps_pending && !A3_Writable());
            assert(r.id==COMMAND && r.code==STORAGE && !r.task && A3State_Error());
            assert(journal.recent[0].id==OLD && current.nextId==LOCAL);
            lookup(COMMAND);r=pending_result();assert(r.id==COMMAND && r.code==UNKNOWN && !r.task);
            execute(request,tick);assert(!calls && pending_result().code!=ACCEPTED);
            cold(0);A3_Mount(1);r=pending_result();
            assert(A3_Writable() && r.code==INTERRUPTED && r.task==LOCAL && r.reason==10 && journal.unconfirmed);
            execute(request,tick);assert(!calls && pending_result().code==INTERRUPTED);
        }
        puts("REAL R2 29999 ms -> exact 30000/late/RTC rollback/lost/sync/read/compare: 7/7 calls=0, STORAGE then Q UNKNOWN/104, remount INTERRUPTED 459, no restart");
    }
    seed(LOCAL);set_time(29999);execute(request,tick);r=pending_result();
    assert(calls==1 && call_id==LOCAL && call_time==29999 && r.code==ACCEPTED && r.task==LOCAL);
    assert(!memcmp(page+476,request,25) && A3_Get32(page+160)==LOCAL);
    cold(0);A3_Mount(1);execute(request,tick);assert(calls==1 && pending_result().code==INTERRUPTED);
    assert(!A3State_Load(&old) && !strcmp(A3State_Error(),"CFG STATION"));
    seed(LOCAL);set_time(29999);tick=30000;execute(request,tick);r=pending_result();
    assert(!calls && r.code==EXPIRED && !r.task && current.nextId==LOCAL);
    puts("REAL R2 valid 29999 ms starts once, reboot no restart; first arrival at 30000 ms EXPIRED, no ID spent; r1 refuses A3S2");
}

/* MODEL: GPnnnnnn.BIN is a one-sector test-only prepare record beside the
 * unmodified SC log. A pair is eligible only at its exact segment and row,
 * with the expected state CRC, business key and consistent phases. Even an
 * identical SC body at an older row must not match. A cut between the two
 * files can LOCK. This is deliberately NOT a transactional filesystem.
 * Tokens below stand for opaque original result data, not G2.1 encodings. */
enum Phase { WAIT=1, RESERVED, BOUND, SPENT, STOPPED, COMPLETE, LAPSED };
typedef struct {
    char magic[4];
    uint32_t gen, segment, row, state_crc, local, n, requested, high_before;
    uint8_t epoch[16], raw[9], phase, intent, count;
    uint8_t token[13][16];
} GP;
typedef char GP_fits[sizeof(GP)<=508 ? 1 : -1];
static GP gp;
/* Staged state is not visible to the actual rc1 pending_result/lookup path. */
static A3State staging;
static V1Journal recovered;
static uint32_t clock_now(void)
{
    StationTime_Capture(Board_Now()); /* fresh read after synchronous I/O */
    return trusted_time(Board_Now());
}
static int block(void) { validated=writable=reconciled=0; return 0; }
static void gp_name(char out[32],uint32_t gen)
{
    memcpy(out,DIRNAME "/",sizeof(DIRNAME)); TF_NameMake(out+sizeof(DIRNAME),"GP",gen);
}
static int last_block(const char *p,uint8_t out[SECTOR],uint32_t *length)
{
    FIL f; UINT n=0; int ok;
    if (f_open(&f,p,FA_READ)!=FR_OK) return 0;
    *length=f_size(&f);
    ok=*length && !(*length%SECTOR) && f_lseek(&f,*length-SECTOR)==FR_OK &&
        f_read(&f,out,SECTOR,&n)==FR_OK && n==SECTOR;
    return f_close(&f)==FR_OK && ok;
}
static int gp_write(const GP *p)
{
    FIL f; UINT n=0; uint32_t bytes;
    uint8_t b[SECTOR]={0}, readback[SECTOR]; char dest[32]; int ok;
    memcpy(b,p,sizeof(*p)); A3_Put32(b+508,crc508(b));
    gp_name(dest,p->gen);
    if (f_open(&f,dest,FA_CREATE_NEW|FA_WRITE)!=FR_OK) return 0;
    ok=f_write(&f,b,SECTOR,&n)==FR_OK && n==SECTOR && f_sync(&f)==FR_OK;
    return f_close(&f)==FR_OK && ok && last_block(dest,readback,&bytes) && bytes==SECTOR &&
        !memcmp(readback,b,SECTOR);
}
static uint32_t expected_state_crc(const A3State *s,const V1Journal *j)
{
    uint8_t b[SECTOR]={0};
    memcpy(b,STATE_MAGIC,4); memcpy(b+4,A2Air_Device(),strlen(A2Air_Device()));
    memcpy(b+32,s,sizeof(*s)); memcpy(b+140,j,sizeof(*j));
    return crc508(b);
}
static int matches(const GP *p,const A3State *s,const V1Journal *j)
{
    const V1Result *r=j->recent;
    uint32_t cmd=A3_Get32(p->raw+5), expiry=A3_Get32(p->raw+1);
    unsigned code;
    if (memcmp(p->magic,GP_MAGIC,4) || !p->gen || memcmp(p->epoch,j->epoch,16) ||
        p->raw[0]!='L' || cmd<=p->high_before || !p->requested || !expiry ||
        !consistent(s,j) || p->state_crc!=expected_state_crc(s,j) ||
        p->phase<WAIT || p->phase>LAPSED || p->local>=s->nextId ||
        (p->local ? p->requested>=expiry : (p->phase!=LAPSED || p->n || p->requested<expiry)) ||
        p->count!=(p->phase==COMPLETE ? 13 : 0)) return 0;
    if (p->phase<=BOUND) return !p->intent && !j->unconfirmed && r->id==p->high_before &&
        !active_job(r) && (p->phase==WAIT ? !p->n : !!p->n);
    code=p->phase==SPENT ? ACCEPTED : p->phase==STOPPED ? INTERRUPTED : p->phase==COMPLETE ? DONE : EXPIRED;
    return p->intent==(p->phase!=LAPSED) && (!p->intent || p->n) &&
        r->id==cmd && r->op=='L' && r->code==code && r->task==(p->intent ? p->n : 0) &&
        r->progress==(p->phase==COMPLETE ? 12 : 0) && r->reason==(p->phase==STOPPED ? 10 : 0) &&
        j->recent[1].id==p->high_before && !memcmp(j->last,p->raw,9) && j->unconfirmed==(p->phase!=SPENT);
}
static int persist_pair(GP *candidate,const A3State *s,const V1Journal *j)
{
    GP p=*candidate;
    if (!A3_Writable() || p.gen>=TF_NAME_MAX_INDEX) return block();
    ++p.gen;
    p.segment=index_no; p.row=rows+1;
    if (!rows || rows>=1024) { ++p.segment; p.row=1; }
    p.state_crc=expected_state_crc(s,j);
    if (!matches(&p,s,j) || !gp_write(&p) || !V1Save(s,j) ||
        index_no!=p.segment || rows!=p.row || A3_Get32(page+508)!=p.state_crc) return block();
    *candidate=p;
    return 1;
}
static int commit_pair(GP p,const A3State *s,const V1Journal *j)
{
    if (!persist_pair(&p,s,j)) return 0;
    current=*s; journal=*j; gp=p;
    return 1;
}
static int latest_gp(GP *p)
{
    DIR d; FILINFO info; FRESULT fr;
    char dest[32]; uint8_t b[SECTOR]; uint32_t latest=0,bytes,count=0;
    if (f_opendir(&d,DIRNAME)!=FR_OK) return 0;
    while ((fr=f_readdir(&d,&info))==FR_OK && info.fname[0]) {
        int32_t k=TF_NameIndex(info.fname,"GP");
        if (k>0) { ++count; if ((uint32_t)k>latest) latest=(uint32_t)k; }
    }
    if (f_closedir(&d)!=FR_OK || fr!=FR_OK || !latest || latest!=count) return 0;
    gp_name(dest,latest);
    if (!last_block(dest,b,&bytes) || bytes!=SECTOR || crc508(b)!=A3_Get32(b+508)) return 0;
    memcpy(p,b,sizeof(*p));
    return p->gen==latest;
}
static int read_pair(void)
{
    uint8_t b[SECTOR]; uint32_t seg,bytes;
    cold(0); memset(&gp,0,sizeof(gp));
    memset(&staging,0,sizeof(staging)); memset(&recovered,0,sizeof(recovered));
    /* Check the format BEFORE V1Load, which would initialize an empty
     * directory or auto-migrate an A3S1 if invoked without this gate. */
    if (!latest_gp(&gp) || !previous(UINT32_MAX,&seg) || !seg || seg!=gp.segment) return block();
    name(seg);
    if (!last_block(path,b,&bytes) || bytes/SECTOR!=gp.row || memcmp(b,STATE_MAGIC,4) ||
        !V1Load(&staging,&recovered) || memcmp(page,b,SECTOR) || !matches(&gp,&staging,&recovered)) return block();
    /* The pair alone is not evidence that the volume is current. */
    validated=1;
    return 1;
}
/* Simulated independent, current audit and QUERY response. The expected
 * generation is explicitly supplied by each test. Neither it nor protection
 * against a rollback of BOTH copies exists in the current device or cloud. */
static int review(uint32_t generation,uint32_t local,uint32_t n,int bound)
{
    uint8_t known_epoch[16]; memset(known_epoch,1,16);
    if (!validated || generation!=gp.gen || memcmp(gp.epoch,known_epoch,16) || memcmp(gp.raw,request,9) ||
        gp.local!=local || gp.n!=n || (bound && !n) ||
        ((gp.phase>=BOUND && gp.phase<=COMPLETE) && !bound)) return block();
    validated=0; online=writable=reconciled=1;
    if (gp.phase==SPENT) {
        GP p=gp; V1Journal j=recovered;
        p.phase=STOPPED; j.recent[0].code=INTERRUPTED; j.recent[0].reason=10; j.unconfirmed=1;
        return commit_pair(p,&staging,&j);
    }
    if (bound && gp.phase==RESERVED) { GP p=gp; p.phase=BOUND; return commit_pair(p,&staging,&recovered); }
    current=staging; journal=recovered;
    return 1;
}
static int receive_l(void)
{
    GP p={0}; A3State s=current; V1Journal j=journal;
    uint32_t t=clock_now();
    if (!A3_Writable() || !t || gp.gen || j.recent[0].id>=COMMAND || j.unconfirmed || active_job(j.recent)) return 0;
    memcpy(p.magic,GP_MAGIC,4); memcpy(p.epoch,j.epoch,16); memcpy(p.raw,request,9);
    p.requested=t; p.high_before=j.recent[0].id;
    if (t>=EXPIRY) { p.phase=LAPSED; record(&j,request,EXPIRED,0); }
    else {
        if (s.nextId==UINT32_MAX) return 0;
        p.phase=WAIT; p.local=s.nextId++;
    }
    reconciled=1; /* first delivery on a simulated trusted session */
    return commit_pair(p,&s,&j);
}
static int save_grant(uint32_t n,int bound)
{
    GP p=gp; uint32_t t=clock_now();
    if (!reconciled || !t || t>=A3_Get32(p.raw+1) || !n ||
        (bound ? p.phase!=RESERVED || p.n!=n : p.phase!=WAIT)) return 0;
    p.phase=bound ? BOUND : RESERVED; p.n=n;
    return commit_pair(p,&current,&journal);
}
static int admit(int cut_before_call)
{
    GP p=gp; V1Journal j=journal; uint32_t t,expiry=A3_Get32(p.raw+1);
    if (!reconciled || !A3_Writable() || p.phase<WAIT || p.phase>BOUND || p.intent) return 0;
    t=clock_now();
    if (!t || t<p.requested) return block();
    if (t>=expiry) {
        p.phase=LAPSED; record(&j,request,EXPIRED,0);
        (void)commit_pair(p,&current,&j); return 0;
    }
    if (p.phase!=BOUND || !p.n) return 0;
    p.phase=SPENT; p.intent=1; record(&j,request,ACCEPTED,0); j.recent[0].task=p.n;
    if (!persist_pair(&p,&current,&j)) return 0;
    /* Keep the committed ACCEPTED page private until the post-check. */
    t=clock_now();
    if (!t || t>=expiry || cut_before_call) return block();
    gp=p; journal=j;
    assert(A3GPS_Request(p.n,Board_Now())==1);
    assert(pending_result().code==ACCEPTED && pending_result().task==p.n);
    ++accepted; /* eligibility to report, no S transmitted */
    return 1;
}
static int complete(void)
{
    V1Journal j=journal; GP p=gp; unsigned i;
    if (!reconciled || p.phase!=SPENT || !A3_Writable()) return 0;
    p.phase=COMPLETE; p.count=13;
    for (i=0;i<p.count;++i) memset(p.token[i],i+1,sizeof(p.token[i]));
    j.recent[0].code=DONE; j.recent[0].progress=12; j.unconfirmed=1;
    return commit_pair(p,&current,&j);
}
static void begin(uint32_t next)
{
    seed(next); memset(&gp,0,sizeof(gp)); reconciled=0;
}
static void waiting(void)
{
    V1Result r;
    lookup(COMMAND); r=pending_result();
    assert(r.id==COMMAND && !r.op && !r.reason && r.code==UNKNOWN && !r.task);
    assert(journal.recent[0].id==OLD && !journal.unconfirmed);
    memset(&ctrl.report,0,sizeof(ctrl.report));
}
static void ready(void)
{
    begin(LOCAL); assert(receive_l() && save_grant(GRANT,0) && save_grant(GRANT,1));
    assert(gp.gen==3 && gp.local==LOCAL && gp.n==GRANT && !gp.intent && current.nextId==460);
    waiting();
}
static void interrupted(unsigned gen,unsigned starts)
{
    assert(read_pair() && gp.phase==SPENT && gp.intent && !admit(0));
    assert(pending_result().code!=ACCEPTED && !A3_Writable());
    assert(review(gen,LOCAL,GRANT,1));
    assert(gp.phase==STOPPED && journal.recent[0].id==COMMAND && journal.recent[0].code==INTERRUPTED);
    assert(journal.unconfirmed && journal.recent[0].task==GRANT && !admit(0));
    assert(read_pair() && review(gen+1,LOCAL,GRANT,1) && gp.phase==STOPPED && !admit(0));
    assert(calls==starts && accepted==starts);
}

static void business_cases(void)
{
    A3State advanced;
    uint8_t original[13][16];
    begin(LOCAL); set_time(4000); assert(receive_l());
    assert(!receive_l() && !save_grant(0,0) && !save_grant(GRANT,1) && !admit(0));
    waiting(); assert(save_grant(GRANT,0) && !admit(0));
    /* A different local allocation makes nextId-1 diverge from local_id. */
    advanced=current; ++advanced.nextId; assert(commit_pair(gp,&advanced,&journal));
    assert(read_pair() && gp.phase==RESERVED && !admit(0));
    assert(review(3,LOCAL,GRANT,1)); /* lost binding response, original QUERY */
    assert(gp.phase==BOUND && gp.requested==ORIGIN+4 && current.nextId==461 && !receive_l());
    waiting(); set_time(29999); assert(admit(0) && !admit(0));
    assert(call_id==GRANT && journal.recent[0].task==GRANT && current.jobs[0].id==458);
    assert(journal.recent[15].id==90 && current.uploaded==90 && current.cfg.version==7);
    set_time(150000); assert(complete()); memcpy(original,gp.token,sizeof(original));
    assert(read_pair() && review(6,LOCAL,GRANT,1));
    assert(gp.phase==COMPLETE && gp.count==13 && !memcmp(original,gp.token,sizeof(original)));
    assert(!admit(0) && journal.unconfirmed && calls==1 && accepted==1);
    puts("MODEL Q105 UNKNOWN high=104; local=459 -> n=464, nextId=461 after other allocation, original request +4s; one start at 29999ms, complete +150s, 13/13 opaque tokens recovered");
    begin(LOCAL); set_time(30000); assert(receive_l() && gp.phase==LAPSED && !gp.local && current.nextId==LOCAL);
    assert(!journal.recent[0].task && !calls && journal.recent[0].code==EXPIRED);
    ready(); assert(read_pair() && !admit(0) && review(3,LOCAL,GRANT,1));
    set_time(30000); assert(!admit(0) && gp.phase==LAPSED && !gp.intent && gp.n==GRANT && !calls);
    assert(read_pair() && review(4,LOCAL,GRANT,1) && journal.recent[0].id==COMMAND &&
        journal.recent[0].code==EXPIRED && !journal.recent[0].task && journal.unconfirmed);
    begin(UINT32_MAX); assert(!receive_l() && current.nextId==UINT32_MAX);
    begin(UINT32_MAX-1); assert(receive_l() && !save_grant(0,0));
    assert(save_grant(UINT32_MAX,0) && save_grant(UINT32_MAX,1) && admit(0));
    assert(call_id==UINT32_MAX && gp.local==UINT32_MAX-1 && current.nextId==UINT32_MAX);
    puts("MODEL expired on first L: local unspent; bound only at expiry: EXPIRED task=0 high=105 n retained; local fffffffe and grant ffffffff accepted, no wrap");
}
static void boundaries(void)
{
    static const enum Fault cases[]={EXACT,LATE,BACKWARD,NO_RTC,BAD_SYNC,BAD_READ,BAD_COMPARE};
    static const char *const labels[]={"exact","late","rollback","no-rtc","sync-error","read-error","compare-error"};
    unsigned i;
    for (i=0;i<sizeof(cases)/sizeof(cases[0]);++i) {
        ready(); set_time(29999); arm(STATE_MAGIC,cases[i]);
        assert(!admit(0) && io.fired==1 && !calls && !accepted && !A3_Writable() && !admit(0));
        if (i>=4) assert(A3State_Error() && !V1Save(&current,&journal));
        assert(!pending_result().id); waiting(); /* actual Q lookup still UNKNOWN, high=104 */
        if (cases[i]==BACKWARD) assert(ctrl.clock_bad && rtc==ORIGIN+28 && tick==29999);
        printf("MODEL %-13s post_ms=%lu storage=%s calls=0 accepted=0 Q=UNKNOWN/104",labels[i],(unsigned long)tick,
               A3State_Error() ? A3State_Error() : "verified");
        interrupted(4,0); puts(" -> remount INTERRUPTED task=464 high=105 twice");
    }
    ready(); assert(!admit(1)); interrupted(4,0);
    ready(); assert(admit(0)); interrupted(4,1);
    puts("MODEL cut before/after call -> INTERRUPTED; starts=0/1 across two reboots");
}
static void fault_cases(void)
{
    unsigned step;
    for (step=0;step<6;++step) {
        begin(LOCAL);
        if (step>=1) assert(receive_l());
        if (step>=2) assert(save_grant(GRANT,0));
        if (step>=3) assert(save_grant(GRANT,1));
        if (step==5) assert(admit(0));
        if (step==4) set_time(30000);
        arm(STATE_MAGIC,REJECT_WRITE);
        if (!step) assert(!receive_l());
        else if (step<3) assert(!save_grant(GRANT,step==2));
        else if (step==5) assert(!complete());
        else assert(!admit(0));
        assert(io.fired==1 && !A3_Writable() && !V1Save(&current,&journal));
        assert(!read_pair() && !admit(0) && calls==(step==5));
    }
    puts("MODEL state-write refused after GP prepare at wait/map/bind/intent/expiry/result: 6/6 unmatched pairs LOCK, no fallback");
    ready(); arm(GP_MAGIC,BAD_READ); assert(!admit(0) && io.fired==1 && !read_pair());
    ready(); arm(GP_MAGIC,TORN); assert(!admit(0) && io.fired==1 && !read_pair());
    ready(); arm(STATE_MAGIC,TORN); assert(!admit(0) && io.fired==1 && !read_pair());
    assert(A3State_Error() && !strcmp(A3State_Error(),"STATE DAMAGED"));
    ready(); assert(!admit(1) && read_pair()); arm(STATE_MAGIC,REJECT_WRITE);
    assert(!review(4,LOCAL,GRANT,1) && io.fired==1 && !pending_result().id && !read_pair() && !calls);
    puts("MODEL failed GP verify, torn GP, torn SC, refused INTERRUPTED commit: 4/4 LOCK including damaged latest SC over older valid page");
}

/* Sweep actual disk writes (data and metadata), CTRL_SYNC and data readback
 * returns during admission. Drop state before the next instruction on every
 * edge. An old pair is classified, never used to authorize a retry. */
static void cuts(int new_segment)
{
    unsigned limit=0,stop,old=0,spent=0,locked=0,writes=0,syncs=0,verifies=0;
    for (stop=0;stop<=limit;++stop) {
        ready();
        if (new_segment) assert(read_pair() && review(3,LOCAL,GRANT,1));
        arm(NULL,CLEAN); io.tracing=1; io.stop=stop;
        if (!setjmp(power_cut)) {
            assert(admit(0) && !stop);
            limit=io.edge; writes=io.writes; syncs=io.syncs; verifies=io.verifies;
            assert(limit==writes+syncs+verifies && syncs==2 && verifies==2);
        } else {
            assert(stop && !calls && !accepted);
            if (!read_pair()) { ++locked; assert(!admit(0)); }
            else if (gp.gen==3) { ++old; assert(gp.phase==BOUND && !admit(0)); }
            else {
                ++spent; assert(gp.gen==4 && gp.phase==SPENT && gp.intent);
                assert(review(4,LOCAL,GRANT,1) && gp.phase==STOPPED && !admit(0));
            }
            assert(!calls && !accepted);
        }
    }
    assert(spent && locked && old+locked+spent==limit);
    printf("CUT %s edges=%u (writes=%u sync=%u verify=%u) old=%u locked=%u spent->interrupted=%u calls=0 accepted=0\n",
           new_segment ? "new-SC" : "append",limit,writes,syncs,verifies,old,locked,spent);
}
static void incompatibility(void)
{
    static BYTE snapshot[sizeof(image)];
    A3State s; V1Journal j;
    begin(LOCAL); assert(receive_l() && read_pair());
    assert(!review(1,LOCAL,GRANT,1) && !admit(0)); /* no saved pre-confirm n */
    ready(); assert(read_pair() && !review(3,LOCAL,0,0));
    assert(read_pair() && !review(3,LOCAL,GRANT+1,1));
    assert(read_pair() && !review(3,LOCAL+1,GRANT,1));
    assert(read_pair() && !review(3,LOCAL,GRANT,0));
    assert(read_pair()); request[1]^=1; assert(!review(3,LOCAL,GRANT,1)); request[1]^=1;
    assert(read_pair()); gp.epoch[0]^=1; assert(!review(3,LOCAL,GRANT,1));
    assert(read_pair()); gp.intent=1; assert(!matches(&gp,&staging,&recovered));
    puts("MODEL missing pre-confirm n, absent grant, n/local/phase/L/epoch mismatch, contradictory intent: 8/8 rejected");
    ready(); memcpy(snapshot,image,sizeof(image)); assert(admit(0) && calls==1);
    memcpy(image,snapshot,sizeof(image)); /* complete rollback of the synthetic volume */
    assert(read_pair() && !review(4,LOCAL,GRANT,1) && !admit(0));
    assert(read_pair() && review(3,LOCAL,GRANT,1) && gp.phase==BOUND && calls==1);
    puts("LIMIT whole rollback: independent expected generation 4 rejects 3; also rolling back witness to 3 leaves an indistinguishable BOUND pair");
    ready(); cold(0); A3_Mount(1); /* old rc1 ignores GP files */
    assert(A3_Writable() && journal.recent[0].id==OLD && current.nextId==460);
    execute(request,tick);
    assert(calls==1 && call_id==460 && journal.recent[0].task==460);
    assert(!read_pair() && !admit(0));
    puts("REAL mixed reader: old rc1 ignores GP BOUND 459->464, accepts same L as local 460; model rejects unmatched SC after old write");
    ready(); cold(0); assert(V1Load(&s,&j));
    assert(V1Save(&s,&j)); /* byte-identical SC in a different segment */
    assert(!read_pair());
    puts("MODEL byte-identical old SC at a different position rejected; CRC alone cannot bind two files");
}
int main(void)
{
    setvbuf(stdout,NULL,_IONBF,0);
    puts("OFFLINE host clock, ws_dev_demo, RAM FAT32 36 MiB, no transport or hardware");
    real_baseline(); business_cases(); boundaries(); fault_cases();
    cuts(0); cuts(1); incompatibility();
    assert(f_mount(NULL,"0:",0)==FR_OK);
    puts("PASS host evidence only; no atomicity, current-image witness, migration or physical power-loss guarantee");
    return 0;
}

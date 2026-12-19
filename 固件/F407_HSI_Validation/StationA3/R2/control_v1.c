/* A3-Control v1.0-rc1 candidate. Public vectors and lab station only.
 * Share the r1 application path; intercept the snapshot, not the actuator.
 * No command is acknowledged by transport PUBACK. */
#if !defined(A3_BRIDGE_LAB) || !defined(A3_FIXTURE)
#error This candidate is not provisioned for production
#endif
#include "control_v1.h"
#ifdef A3_MEDIA_LAB
#include "media_v1.h"
#endif
#include "a3_link.h"
#include "a3_codec.h"
#include "a2_air.h"
#include "a2_store.h"
#include "station.h"
#include "station_time.h"
#include "a3_gps.h"
#include "a3_camera.h"
#include "a3_power.h"
#include <string.h>
#include <stdio.h>

enum { ACCEPTED=1, DONE, FAILED, BUSY, VERSION, INVALID, INTERRUPTED,
       RUNNING, EXPIRED, CLOCK_UNSET, STORAGE, UNKNOWN, UNSUPPORTED };
static V1Journal journal;
static const uint8_t *admission; /* non-NULL only inside a synchronous call */
static struct {
    uint32_t boot, session, up, down, sent, sent_at, version, command;
    uint32_t challenge_at, reference, last_clock, sent_code, sent_high, hello_delay;
    uint8_t salt[16], challenge[16];
    int active, ready, waiting, dirty, offer, clock_bad, synced, terminal;
    V1Result report, prepared;
    char wire[321], label[21];
} ctrl;
static int active_job(const V1Result *r) { return r->code==ACCEPTED || r->code==RUNNING; }
static int nonzero(const uint8_t *p)
{
    unsigned i;
    for (i=0;i<16;++i) if (p[i]) return 1;
    return 0;
}

static void record(V1Journal *j,const uint8_t *b,unsigned code,unsigned reason)
{
    V1Result *r=j->recent;
    memmove(r+1,r,(V1_KEEP-1)*sizeof(*r));
    memset(r,0,sizeof(*r));
    r->id=A3_Get32(b+5);
    r->op=b[0];
    r->code=(uint8_t)code;
    r->reason=(uint8_t)reason;
    memcpy(j->last,b,sizeof(j->last));
    j->unconfirmed=(uint8_t)!active_job(r);
}

static int load_state(A3State *s)
{
    V1Result *r;
    if (!V1Load(s,&journal)) return 0;
    r=journal.recent;
    /* The volatile G2 acquisition did not survive MCU reset. Do not start
     * another one. Photo jobs, in contrast, resume by group and slot. */
    if (active_job(r) && r->op=='L') {
        r->code=INTERRUPTED; r->reason=10; journal.unconfirmed=1;
        if (!V1Save(s,&journal)) return 0;
    }
    return 1;
}

static uint32_t trusted_time(uint32_t now);
static uint32_t admission_time(void)
{
    /* StationTime_Utc is a cache. A synchronous journal write may cross a
     * second boundary before the main loop polls the RTC again. */
    (void)StationTime_Capture(Board_Now());
    return trusted_time(Board_Now());
}

static int save_state(const A3State *s)
{
    V1Journal j=journal;
    V1Result *r=j.recent;
    unsigned i;
    if (admission) {
        int cfg=admission[0]=='C';
        record(&j,admission,cfg ? DONE : ACCEPTED,0);
        if (cfg) r->version=s->cfg.version;
        else r->task=s->nextId-1U;
    } else if (active_job(r) && (r->op=='1' || r->op=='4')) {
        unsigned count=(unsigned)(r->op-'0');
        for (i=0;i<s->queued;++i) if (s->jobs[i].id==r->task) {
            r->mask=(uint8_t)((1U<<s->jobs[i].slot)-1U);
            if (r->mask) r->code=RUNNING;
            break;
        }
        if (i==s->queued) {
            /* photo_done consumes the result immediately before this commit.
             * SAVED/REUSED are the only successful camera terminal states. */
            const char *state=A3Cam_State();
            int ok=!strcmp(state,"SAVED") || !strcmp(state,"REUSED");
            r->code=ok ? DONE : FAILED;
            if (ok) r->mask=(uint8_t)((1U<<count)-1U);
            else if (!strcmp(state,"TOO LARGE")) r->reason=4;
            else if (!strncmp(state,"TF ",3)) r->reason=2;
            else r->reason=3;
            j.unconfirmed=1;
        }
    }
#ifdef A3_MEDIA_LAB
    /* Only enqueue grows the queue. Compare against the committed state,
     * not the clock: a manual shot is possible in a scheduled minute too. */
    if (s->queued>A3_Current()->queued) {
        const A3Job *job=&s->jobs[s->queued-1U];
        if (!V1Media_RecordGroup(job->id,job->count,admission ? r->id : 0U,
                                 s->lastMinute!=A3_Current()->lastMinute)) return V1GroupError();
    }
#endif
    if (!V1Save(s,&j)) return 0;
    if (admission && admission[0]=='L') {
        uint32_t verified=admission_time();
        /* The durable intent is spent. Leave the previous in-memory high
         * visible until a trusted remount converts this intent to INTERRUPTED.
         * Returning failure here also prevents A3_Locate calling the receiver. */
        if (!verified || verified>=A3_Get32(admission+1)) return V1AdmissionError();
    }
    journal=j;
    return 1;
}

#define A3State_Load load_state
#define A3State_Save save_state
#define A3_Init V1BaseInit
#define A3_Mount V1BaseMount
#include "a3_app.c"
#undef A3State_Load
#undef A3State_Save
#undef A3_Init
#undef A3_Mount

void A3_Init(uint32_t boot)
{
    memset(&journal,0,sizeof(journal));
    admission=NULL;
    V1BaseInit(boot);
}
void A3_Mount(int mounted)
{
    A3Link_Start(0);
    V1BaseMount(mounted);
}

static int store_journal(const V1Journal *next)
{
    if (!A3_Writable() || !V1Save(&current,next)) { writable=0; return 0; }
    journal=*next;
    return 1;
}

void A3Link_Complete(uint32_t task,int success)
{
    V1Journal j=journal;
    V1Result *r=j.recent;
    if (active_job(r) && r->op=='L' && task==r->task) {
        r->code=success ? DONE : FAILED;
        r->progress=(uint8_t)V1GPS_Progress();
        if (!success) r->reason=!strcmp(A3GPS_State(),"TIMEOUT") ? 5 :
                                !strcmp(A3GPS_State(),"NO FIX") ? 6 : 7;
        j.unconfirmed=1;
        (void)store_journal(&j);
    }
    A3Link_Dirty();
}

#ifdef A3_MEDIA_LAB
const uint8_t *V1Media_StateEpoch(void) { return journal.epoch; }
int V1Media_ControlReady(void)
{
    return ctrl.active && ctrl.ready && ctrl.synced && !ctrl.waiting && !ctrl.dirty &&
        !journal.unconfirmed && !active_job(journal.recent) &&
        Board_Now()-ctrl.challenge_at < 3600000U;
}
#endif

void A3Link_Init(uint32_t boot)
{
#ifdef A3_MEDIA_LAB
    V1Media_Reset(); /* also called on session retirement and unmount */
#endif
    memset(&ctrl,0,sizeof(ctrl)); ctrl.boot=boot;
}
void A3Link_Start(uint32_t session)
{
    A3Link_Init(ctrl.boot);
    ctrl.session=session;
    if (!session || strcmp(A2Air_Device(),"ws_dev_demo") || !A3_Writable() ||
        !Board_Salt(ctrl.salt) || !nonzero(ctrl.salt)) return;
    ctrl.active=ctrl.dirty=1;
}
void A3Link_Dirty(void) { ctrl.dirty=1; ctrl.synced=0; }
const char *A3_Sync(void)
{
    if (!A3_Writable()) return A3State_Error() ? A3State_Error() : "NO TF";
    snprintf(ctrl.label,sizeof(ctrl.label),"%s V%lu",!ctrl.active ? "LOCAL" :
        !ctrl.ready ? "HANDSHAKE" : !ctrl.synced ? "PENDING" : "SYNCED",
        (unsigned long)current.cfg.version);
    return ctrl.label;
}

static uint32_t trusted_time(uint32_t now)
{
    uint32_t utc=StationTime_Utc(), ref;
    if (!utc || strcmp(StationTime_Source(),"RTC")) return 0;
    if (!ctrl.reference) return utc; /* initial S, controls still locked */
    ref=ctrl.reference+(now-ctrl.challenge_at)/1000U;
    if (utc<ctrl.last_clock || (utc>ref ? utc-ref : ref-utc)>60U) ctrl.clock_bad=1;
    ctrl.last_clock=utc;
    if (ctrl.clock_bad) return 0;
    return utc>ref ? utc : ref;
}

static V1Result pending_result(void)
{
    V1Result r={0};
    if (ctrl.report.id) return ctrl.report;
    if (journal.unconfirmed || active_job(journal.recent)) r=journal.recent[0];
    if (r.op=='L' && active_job(&r)) {
        r.progress=(uint8_t)V1GPS_Progress();
        if (r.progress) r.code=RUNNING;
    }
    return r;
}

/* Bit 4 covers local/scheduled work only. A Q for a historical command
 * must not change how we classify the active remote job. */
static int local_photos(void)
{
    const V1Result *r=journal.recent;
    unsigned i;
    uint32_t remote=active_job(r) && (r->op=='1' || r->op=='4') ? r->task : 0;
    for (i=0;i<current.queued;++i) if (current.jobs[i].id!=remote) return 1;
    return 0;
}

static void pack(uint8_t b[100],uint32_t now,V1Result r)
{
    const char *clock=StationTime_Source();
    memset(b,0,100);
    b[0]='S'; b[1]=1;
    A3_Put16(b+2,A3_Writable() ? 15U : 0U);
    b[4]=!strcmp(clock,"RTC") ? 1U : !strcmp(clock,"SOFT") ? 2U : 0U;
    b[5]=(uint8_t)((trusted_time(now)?1:0) | (A3_Writable()?2:32) |
        (A3Cam_Busy()?4:0) | (A3GPS_Busy()?8:0) | (local_photos()?16:0) |
        (A3GPS_OffAlarm()?64:0));
    A3_Put32(b+6,StationTime_Utc()); A3_Put32(b+10,ctrl.boot);
    memcpy(b+14,journal.epoch,16); A3_Pack(b+30,&current.cfg);
    A3_Put32(b+50,r.id); b[54]=r.op; b[55]=r.code; b[56]=r.reason;
    A3_Put32(b+57,r.task); A3_Put32(b+61,r.version);
    if (r.op=='1' || r.op=='4') b[65]=(uint8_t)(r.op-'0');
    b[66]=r.mask; b[67]=r.progress;
    A3_Put16(b+68,A3Power_MV()); A3_Put16(b+70,(uint16_t)A3Power_MA());
    memcpy(b+72,ctrl.challenge,16);
    A3_Put32(b+88,journal.recent[0].id); A3_Put32(b+92,current.uploaded);
}

const char *A3Link_Next(uint32_t now)
{
    uint8_t b[100];
    const char *gps;
    ctrl.offer=0;
    if (!ctrl.session) return NULL;
    gps=A3GPS_Next(now);
    if (gps) { ctrl.offer=1; return gps; }
    if (!ctrl.active || !A3Station_CanSeal()) return NULL;
    if (ctrl.up==UINT32_MAX || ctrl.down==UINT32_MAX ||
        (ctrl.reference && now-ctrl.challenge_at >= (ctrl.ready ? 3600000U : 30000U))) {
        A3Link_Start(ctrl.session);
        if (!ctrl.active) return NULL;
    }
    /* Older S1-only services never answer B. Coalesce local changes during
     * negotiation, back off, and send one fresh snapshot when due. */
    if (!ctrl.reference && ctrl.sent) {
        uint32_t age=now-ctrl.sent_at;
        if (age<ctrl.hello_delay || (age<ctrl.hello_delay+10000U && A2Store_Count())) return NULL;
    }
    if (!ctrl.dirty && now-ctrl.sent_at < (ctrl.waiting ? 10000U : 60000U)) return NULL;
    ctrl.prepared=pending_result();
    pack(b,now,ctrl.prepared);
    if (!A3_Encode(ctrl.salt,++ctrl.up,b,sizeof(b),ctrl.wire)) return NULL;
    ctrl.offer=2;
    return ctrl.wire;
}

void A3Link_Sent(uint32_t now)
{
    if (ctrl.offer==1) A3GPS_Sent(now);
    if (ctrl.offer==2) {
        if (!ctrl.reference) {
            ctrl.hello_delay=ctrl.hello_delay ? ctrl.hello_delay*2U : 10000U;
            if (ctrl.hello_delay>60000U) ctrl.hello_delay=60000U;
        }
        ctrl.sent=ctrl.up; ctrl.sent_at=now; ctrl.version=current.cfg.version;
        ctrl.command=ctrl.prepared.id; ctrl.sent_code=ctrl.prepared.code;
        ctrl.sent_high=journal.recent[0].id;
        ctrl.terminal=journal.unconfirmed && ctrl.command==ctrl.sent_high &&
                      !memcmp(&ctrl.prepared,journal.recent,sizeof(V1Result));
        ctrl.waiting=1; ctrl.dirty=0;
    }
    ctrl.offer=0;
}

static void respond(uint32_t id,uint8_t op,uint8_t code,uint8_t reason)
{
    memset(&ctrl.report,0,sizeof(ctrl.report));
    ctrl.report.id=id; ctrl.report.op=op; ctrl.report.code=code; ctrl.report.reason=reason;
    ctrl.dirty=1;
}

static void lookup(uint32_t id)
{
    unsigned i;
    respond(id,0,UNKNOWN,0);
    if (!id) return;
    for (i=0;i<V1_KEEP;++i) if (journal.recent[i].id==id) {
        ctrl.report=journal.recent[i];
        if (!i && active_job(journal.recent)) ctrl.report.id=0;
        break;
    }
}

static unsigned get16(const uint8_t *p) { return p[0]+256U*p[1]; }
static unsigned config_command(const uint8_t *b)
{
    unsigned i;
    A3Config cfg=current.cfg;
    if (A3_Get32(b+9)!=cfg.version) return VERSION;
    cfg.sample_s=(uint16_t)get16(b+13); cfg.upload_min=(uint16_t)get16(b+15);
    cfg.count=0;
    for (i=0;i<4;++i) {
        unsigned v=get16(b+17+2*i);
        cfg.minute[i]=0;
        if (v==65535U) continue;
        if (cfg.count!=i) return INVALID;
        cfg.minute[cfg.count++]=(uint16_t)v;
    }
    if (!A3State_Valid(&cfg) || cfg.version==UINT32_MAX) return INVALID;
    return A3_Apply(&cfg)==1 ? DONE : STORAGE;
}

static void execute(const uint8_t *b,uint32_t now)
{
    uint32_t id=A3_Get32(b+5), t;
    unsigned code=0, reason=0;
    V1Result *last=journal.recent;
    if (!id) return;
    if (id<=last->id) {
        /* Only the newest command retains its exact request bytes. Older
         * results are available by Q, never attributed to a changed request. */
        if (id<last->id) respond(id,b[0],UNKNOWN,0);
        else if (memcmp(journal.last,b,25)) respond(id,b[0],INVALID,0);
        else lookup(id);
        return;
    }
    if (!A3_Writable()) { respond(id,b[0],STORAGE,2); return; }
    if (active_job(last) || journal.unconfirmed || !A3Station_CanSeal()) {
        respond(id,b[0],BUSY,8); return;
    }
    t=b[0]=='L' ? admission_time() : trusted_time(now);
    memset(&ctrl.report,0,sizeof(ctrl.report));
    if (!t) { code=CLOCK_UNSET; reason=9; }
    else if (A3_Get32(b+1)<=t) code=EXPIRED;
    else if (A3_Get32(b+1)-t>3600U) code=INVALID;
    else if (b[0]!='C' && current.nextId==UINT32_MAX) code=UNSUPPORTED;
    else if ((b[0]=='L' && (gps_pending || A3GPS_Busy())) ||
             (b[0]!='C' && b[0]!='L' && current.queued>=A3_JOBS)) {
        respond(id,b[0],BUSY,8); return;
    } else {
        admission=b;
        if (b[0]=='C') code=config_command(b);
        else if (b[0]=='L') {
            if (A3_Locate()==1) code=ACCEPTED;
            else if (A3_Writable() && last->id==id) {
                admission=NULL; A3Link_Complete(last->task,0); code=FAILED;
            } else code=STORAGE;
        } else code=A3_Shoot(b[0]-'0')==1 ? ACCEPTED : STORAGE;
        admission=NULL;
    }
    if (code==STORAGE || !A3_Writable()) { respond(id,b[0],STORAGE,2); return; }
    if (journal.recent[0].id!=id) {
        V1Journal j=journal;
        record(&j,b,code,reason);
        if (!store_journal(&j)) { respond(id,b[0],STORAGE,2); return; }
    }
    ctrl.dirty=1;
}

void A3Link_Input(const char *msg)
{
    uint8_t b[25]={0};
    uint32_t seq,now=Board_Now();
    int n;
    if (!ctrl.active || !ctrl.sent || !msg) return;
    n=A3_Decode(ctrl.salt,msg,&seq,b);
    if (n<=0 || seq<=ctrl.down) return;
    ctrl.down=seq;
    if (b[0]=='B') {
        if (n!=22 || b[1]!=1 || ctrl.reference || !nonzero(b+2) || !A3_Get32(b+18) ||
            now-ctrl.sent_at>=30000U) return;
        memcpy(ctrl.challenge,b+2,16);
        ctrl.challenge_at=now; ctrl.reference=A3_Get32(b+18);
        ctrl.waiting=0; ctrl.dirty=1;
        return;
    }
    if (!ctrl.reference || now-ctrl.challenge_at >= (ctrl.ready ? 3600000U : 30000U)) return;
    if (b[0]=='K') {
        if (n!=13 || !ctrl.waiting || now-ctrl.sent_at>=10000U ||
            A3_Get32(b+1)!=ctrl.sent || A3_Get32(b+5)!=ctrl.version ||
            A3_Get32(b+9)!=ctrl.command) return;
        ctrl.ready=1; ctrl.waiting=0;
        if (ctrl.terminal && journal.unconfirmed && ctrl.command==journal.recent[0].id &&
            ctrl.sent_code==journal.recent[0].code && A3_Writable()) {
            V1Journal j=journal;
            j.unconfirmed=0;
            if (!store_journal(&j)) { ctrl.dirty=1; return; }
        }
        if (ctrl.report.id && ctrl.report.id==ctrl.command && ctrl.report.code==ctrl.sent_code)
            memset(&ctrl.report,0,sizeof(ctrl.report));
        if (journal.unconfirmed || (active_job(journal.recent) && ctrl.command!=journal.recent[0].id)) ctrl.dirty=1;
        ctrl.synced=!ctrl.dirty && ctrl.version==current.cfg.version && A3_Writable();
        return;
    }
    if (!ctrl.ready) return;
    if (b[0]=='Q' && n==5) lookup(A3_Get32(b+1));
    else if ((b[0]=='C' && n==25) || (n==9 && (b[0]=='L' || b[0]=='1' || b[0]=='4')))
        execute(b,now);
}

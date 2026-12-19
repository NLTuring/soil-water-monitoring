/* Offline A3S3 branch. One main-loop owner, no default enrollment or
 * implicit permission. Reuses the pinned rc1 photo and r1 application paths. */
#include "store.h"
#if defined(A3_FLASH_BOARD) && A3_FLASH_BOARD == 1
#include "flash_anchor.h"
#endif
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
static uint32_t start_once;
static uint8_t last_salt[16]; /* survive link retirement, not a substitute for RNG */
static unsigned authorized; /* trusted policy must be supplied per mount */
enum { RESERVE=1, QUERY, CONFIRM, CANCEL };
static int write_paused(void);
static void hold(unsigned reason);
enum { GPS_FRAME=1, STATUS_FRAME, PROPOSE, PROVE, GRANT };

static uint32_t command_of(const R2Permit *p) { return A3_Get32(p->request+5); }
static int pending(const R2Permit *p) { return p->phase>=R2_WAIT && p->phase<=R2_BOUND; }
static int control_held(void)
{
    return pending(&journal.permit) || journal.permit.review || journal.permit.phase==R2_INTENT;
}
static const uint8_t *admission; /* non-NULL only inside a synchronous call */
static struct {
    uint32_t boot, session, up, down, sent, sent_at, version, command;
    uint32_t challenge_at, reference, last_clock, sent_code, sent_high, hello_delay;
    uint8_t salt[16], challenge[16];
    int active, ready, waiting, dirty, offer, clock_bad, synced, terminal;
    V1Result report, prepared;
    uint32_t u,d,p,began,proof_at,op_seq,op_at,asked,probe_at,probe,probe_sent;
    unsigned selected,installed,op,planned,prepared_query,prior,checked,permit_ok,cancel_late,proven;
    unsigned probe_transmitted;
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

static void aborted(V1Journal *j)
{
    j->permit.phase=R2_FINAL;
    if (command_of(&j->permit)) {
        V1Result *r=j->recent;
        r->code=INTERRUPTED; r->reason=10; r->progress=j->obs.closed; j->unconfirmed=1;
    }
}

static int load_state(A3State *s)
{
    if (!V1Load(s,&journal)) return 0;
    if (journal.permit.phase==R2_INTENT) {
        /* A spent intent cannot be replayed after reset. */
        aborted(&journal);
        if (!V1Save(s,&journal)) return 0;
    }
    return 1;
}
#ifdef A3_R2_ENROLLMENT
int A3_R2_EnrollIfBlank(void)
{
    A3State state;
    V1Journal seed={0};
    static const uint8_t epoch[16]=R2_SITE_EPOCH;
    A3State_Default(&state,1U);
    if (V1Load(&state,&journal)) return 1;
    if (!A3State_Error() || strcmp(A3State_Error(),"NO TRUST")) return 0;
    memcpy(seed.epoch,epoch,sizeof epoch);
    seed.review_generation=R2_SITE_GENERATION;
    seed.review_mask=R2_SITE_MASK;
    state.cfg.count=0;
    memset(state.cfg.minute,0,sizeof state.cfg.minute);
    if (!R2_Create(&state,&seed)) return 0;
    return V1Load(&state,&journal);
}
#endif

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
            else if (!strcmp(state,"INTERRUPTED")) { r->code=INTERRUPTED; r->reason=10; }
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

    journal=j;
    return 1;
}

#define A3_CONTROL_GUARD 1
#define A3State_Load load_state
#define A3State_Save save_state
#define A3_Init V1BaseInit
#define A3_Mount V1BaseMount
#define A3_Locate R2_UnusedLegacyLocate
#define A3_Poll R2_BasePoll
#include "a3_app.c"
#undef A3_Poll
#undef A3_Locate
#undef A3State_Load
#undef A3State_Save
#undef A3_Init
#undef A3_Mount

void A3_Init(uint32_t boot)
{
    memset(&journal,0,sizeof(journal));
    admission=NULL; authorized=0; start_once=0;
    memset(last_salt,0,sizeof(last_salt));
#if defined(A3_FLASH_BOARD) && A3_FLASH_BOARD == 1
    (void)R2Flash_Attach(); /* Failure leaves both callbacks unset. */
#endif
    V1BaseInit(boot);
}
void A3_Mount(int mounted)
{
    authorized=0;
    R2_GPSDetach();
    A3Link_Start(0);
    V1BaseMount(mounted);
#ifdef A3_R2_SITE
    if (mounted && A3_Writable()) {
        static const uint8_t epoch[16]=R2_SITE_EPOCH;
        /* A remount must not grant a new review or adopt a different card. */
        if (!R2_Review(epoch,R2_SITE_GENERATION,R2_SITE_MASK)) writable=0;
    }
#endif
}

static int store_journal(const V1Journal *next)
{
    if (!A3_Writable() || !V1Save(&current,next)) { writable=0; return 0; }
    journal=*next;
    return 1;
}

/* All configuration, queue, media cursor, L, sample and receipt commits
 * pass through V1Save. No subordinate module owns another task watermark. */
static int check_tip(void)
{
    if (A3_Writable() && R2_Check()) return 1;
    writable=0;
    return 0;
}

int R2_GuardWrite(void)
{
    return !write_paused() && A3_Writable() && R2_Check();
}

int R2_BlockWrite(void)
{
    return write_paused();
}

const R2Obs *R2_CurrentObs(void)
{
    return A3_Writable() && !A3State_Error() ? &journal.obs : NULL;
}
int R2_SaveObs(const R2Obs *next)
{
    V1Journal j=journal;
    if (!next || !R2_ObsStep(&j.obs,next) ||
        (j.permit.phase!=R2_INTENT && !(j.permit.phase==R2_FINAL && j.obs.tag))) {
        writable=0;
        return 0;
    }
    j.obs=*next;
    if (j.permit.phase==R2_INTENT && next->tag) {
        j.permit.phase=R2_FINAL;
        if (next->cmd) {
            j.recent->code=next->tag==2 ? DONE : FAILED;
            j.recent->reason=next->tag==2 ? 0 : next->tag==3 ? 5 : next->tag==5 ? 6 : 7;
            j.recent->progress=next->closed;
            j.unconfirmed=1;
        }
        if (!store_journal(&j)) return 0;
        A3Link_Dirty();
        return 1;
    }
    return store_journal(&j);
}

int R2_Interrupt(void)
{
    V1Journal j=journal;
    if (!A3_Writable() || j.permit.phase!=R2_INTENT) return 0;
    R2_GPSDetach();
    aborted(&j);
    A3Link_Dirty();
    return store_journal(&j);
}
void A3Link_Complete(uint32_t task,int success)
{
    /* Camera commits its result in save_state. GNSS completion requires
     * the actual immutable observation, never a task-id-only callback. */
    (void)task; (void)success;
    A3Link_Dirty();
}

#ifdef A3_MEDIA_LAB
const uint8_t *V1Media_StateEpoch(void) { return journal.epoch; }
int V1Media_ControlReady(void)
{
    return authorized && journal.review_mask && !write_paused() && ctrl.active && ctrl.ready && ctrl.synced && !ctrl.waiting && !ctrl.dirty &&
        !journal.unconfirmed && !active_job(journal.recent) &&
        Board_Now()-ctrl.challenge_at < 3600000U;
}
#endif

void A3Link_Init(uint32_t boot)
{
#ifdef A3_MEDIA_LAB
    V1Media_Reset();
#endif
    memset(&ctrl,0,sizeof(ctrl)); ctrl.boot=boot;
}
void A3Link_Start(uint32_t session)
{
    A3Link_Init(ctrl.boot);
    /* reset_link can run during the CN4 receive guard. No FAT here. */
    if (!session || !ctrl.boot || strcmp(A2Air_Device(),R2_DEVICE_ID) || !authorized ||
        !journal.review_mask || !A3_Writable() || !Board_Salt(ctrl.salt) ||
        !nonzero(ctrl.salt) || !memcmp(last_salt,ctrl.salt,16)) return;
    memcpy(last_salt,ctrl.salt,16);
    ctrl.session=session;
    ctrl.active=ctrl.dirty=1;
    if (pending(&journal.permit)) {
        ctrl.prior=command_of(&journal.permit);
        ctrl.planned=QUERY;
    }
    if (journal.permit.review) {
        /* Keep the authenticated link for read-only recovery, but do not
         * leave a stale query or extension offer in the new session. */
        ctrl.planned=ctrl.op=ctrl.permit_ok=ctrl.checked=0;
        ctrl.prior=command_of(&journal.permit);
    }
}
int R2_Review(const uint8_t epoch[16],uint32_t generation,unsigned mask)
{
    V1Journal j=journal;
    int recover=0;
    authorized=0;
    A3Link_Start(0);
    if (!epoch || !generation || !check_tip() || memcmp(epoch,j.epoch,16) ||
        (mask && mask!=1 && mask!=3) || generation<j.review_generation ||
        (generation==j.review_generation && mask!=j.review_mask)) return 0;
    if (j.permit.review && mask) {
        /* REVIEW is sticky across epochs: a newer approval cannot turn the
         * disputed request or its old binding into a fresh authorization. */
        if (generation>j.review_generation) {
            j.review_generation=generation; j.review_mask=mask;
            if (!store_journal(&j)) return 0;
        }
        authorized=0;
        return 1;
    }
    if (generation>j.review_generation) {
        j.review_generation=generation;
        j.review_mask=mask;
        if (!store_journal(&j)) return 0;
        recover=1;
    }
    authorized=mask;
    if (authorized) A3Link_Start(A2Air_Session());
    if (recover && pending(&journal.permit) && !journal.permit.review && !ctrl.active)
        hold(8);
    return 1;
}
/* A held business identity remains readable, but local work and media cannot
 * advance the card while the recorded conflict still requires operator review. */
static int write_paused(void)
{
    return journal.permit.review!=0;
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
    if (!utc || strcmp(StationTime_Source(),"RTC")) {
        if (ctrl.reference) ctrl.clock_bad=1;
        return 0;
    }
    if (!ctrl.reference) return utc; /* initial S, controls still locked */
    if (UINT32_MAX-ctrl.reference<(now-ctrl.challenge_at)/1000U) ctrl.clock_bad=1;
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

/* One outstanding G. The historical request is immutable across salts. */
static int reusable(void)
{
    const R2Obs *o=&journal.obs;
    return !control_held() && !journal.unconfirmed && !active_job(journal.recent) &&
        (!o->tag || o->ack==o->closed+1U) && !A3GPS_Busy() && current.nextId!=UINT32_MAX;
}

static int plan(const uint8_t *b,uint32_t utc)
{
    A3State s=current;
    V1Journal j=journal;
    R2Permit *p=&j.permit;
    if (!authorized || !A3_Writable() || !reusable()) return 0;
    memset(&j.obs,0,sizeof(j.obs));
    memset(p,0,sizeof(*p));
    p->local=s.nextId++;
    p->phase=R2_WAIT; p->requested=utc; p->policy=j.review_generation;
    if (b) memcpy(p->request,b,9);
    if (!V1Save(&s,&j)) { writable=0; return 0; }
    current=s; journal=j;
    ctrl.prior=ctrl.op=ctrl.permit_ok=ctrl.cancel_late=0;
    ctrl.checked=1; ctrl.planned=RESERVE;
    return 1;
}
int A3_Locate(void)
{
    /* Local mode 0 waits for a grant. It never mints a legacy event. */
    return A3Station_CanSeal() && plan(NULL,StationTime_Utc());
}
int R2_CancelLocal(void)
{
    V1Journal j=journal;
    if (command_of(&j.permit) || !pending(&j.permit) || j.permit.review ||
        j.permit.phase==R2_BOUND || j.permit.cancel) return 0;
    j.permit.cancel=1;
    if (!store_journal(&j)) return 0;
    ctrl.op=0; ctrl.planned=QUERY;
    return 1;
}
static void hold(unsigned reason)
{
    V1Journal j=journal;
    ctrl.planned=ctrl.op=ctrl.permit_ok=0;
    if (!j.permit.review) {
        j.permit.review=(uint8_t)reason;
        (void)store_journal(&j);
    }
}
static int expired(uint32_t t)
{
    const R2Permit *p=&journal.permit;
    return command_of(p) && t && t>=A3_Get32(p->request+1);
}
static int finish_expired(void)
{
    V1Journal j=journal;
    uint8_t b[25]={0};
    if (!pending(&j.permit) || j.permit.review || !command_of(&j.permit)) return 0;
    memcpy(b,j.permit.request,9);
    record(&j,b,EXPIRED,0);
    j.permit.phase=R2_EXPIRED;
    ctrl.permit_ok=ctrl.planned=ctrl.op=0;
    if (!store_journal(&j)) return 0;
    A3Link_Dirty();
    return 1;
}

int R2_Admit(void)
{
    V1Journal j;
    R2Permit *p;
    uint32_t now,cmd,t;
    uint8_t b[25]={0};
    if (!ctrl.active || !ctrl.ready || !ctrl.installed || !ctrl.permit_ok ||
        !authorized || !A3_Writable() || !pending(&journal.permit) || journal.permit.review ||
        journal.permit.policy!=journal.review_generation || !A3Station_CanSeal() ||
        Board_Now()-ctrl.challenge_at>=3600000U || ctrl.op || ctrl.dirty || ctrl.waiting) return 0;
    j=journal; p=&j.permit; cmd=command_of(p);
    if (p->phase!=R2_BOUND || p->cancel || A3GPS_Busy() || !check_tip()) return 0;
    t=admission_time();
    if (!t || (cmd && t<p->requested)) return 0;
    if (expired(t)) { (void)finish_expired(); return 0; }
    ctrl.permit_ok=0;
    p->phase=R2_INTENT;
    if (cmd) {
        memcpy(b,p->request,9); record(&j,b,ACCEPTED,0);
        j.recent->task=p->n;
    }
    R2_ObsInit(&j.obs,p->local,p->n,cmd);
    /* Do not expose the candidate in RAM before the post-read clock check. */
    if (!V1Save(&current,&j) || !check_tip()) { writable=0; return 0; }
    t=admission_time(); now=Board_Now();
    if (!t || expired(t) || now-ctrl.challenge_at>=3600000U || !ctrl.active || !authorized ||
        !A3Station_CanSeal()) {
        writable=0;
        return V1AdmissionError();
    }
    journal=j;
    start_once=p->n;
    if (R2_GPSStart(p->n,now)!=1) { start_once=0; (void)R2_Interrupt(); return 0; }
    start_once=0;
    A3Link_Dirty();
    return 1;
}
void A3_Poll(uint32_t now,int can_io)
{
    if (can_io) (void)R2_Admit();
    R2_BasePoll(now,can_io);
}

static void selection(const uint8_t *b,uint32_t seq,uint32_t now)
{
    if (!ctrl.u || ctrl.installed || now-ctrl.began>=10000U || b[1]!=1 || b[2]!=1 ||
        (b[3]!=1 && b[3]!=3) || (b[3]&~authorized) || memcmp(b+4,journal.epoch,16)) return;
    if (!ctrl.d && A3_Get32(b+20)==ctrl.u) {
        ctrl.d=seq; ctrl.selected=b[3];
    } else if (ctrl.p && A3_Get32(b+20)==ctrl.p && b[3]==ctrl.selected)
        ctrl.installed=1;
}

static void grant(const uint8_t *b)
{
    V1Journal j=journal;
    R2Permit *p=&j.permit;
    uint32_t n=A3_Get32(b+12);
    unsigned op=ctrl.op,code=b[3];
    if (!ctrl.installed || !op || !pending(p) || p->review || b[1]!=1 || op!=b[2] ||
        A3_Get32(b+16)!=ctrl.op_seq || A3_Get32(b+4)!=p->local || A3_Get32(b+8)!=command_of(p)) return;
    if (b[0]=='e') {
        if (!code || code>11 || n!=p->n) return;
        ctrl.op=ctrl.permit_ok=0;
        if (code==1 || code==6 || code==7 || code==11) {
            ctrl.planned=QUERY;
            if (code==11) ctrl.clock_bad=1;
            if (code==7 && p->cancel) ctrl.cancel_late=1;
        } else if (code==9) {
            if (expired(admission_time())) (void)finish_expired();
            else hold(code);
        } else hold(code);
        return;
    }
    if (code>3 || (code==0 && (op!=QUERY || n)) || ((code==1 || code==2) && !n) ||
        (op==CONFIRM && code!=2) || (op==CANCEL && code!=3)) return;
    ctrl.op=ctrl.permit_ok=ctrl.planned=0;
    if ((p->n && n!=p->n) || (!p->n && n && n<=j.highest_n) ||
        (p->phase==R2_BOUND && code!=2) || (code==3 && !p->cancel) ||
        (code==2 && (!p->n || p->cancel)) || (ctrl.cancel_late && code!=3)) {
        hold(8); return;
    }
    if (n) p->n=j.highest_n=n;
    if (code==3) p->phase=R2_CANCELLED;
    if (code==2) p->phase=R2_BOUND;
    if (code==1) p->phase=R2_RESERVED;
    if (memcmp(&j,&journal,sizeof(j)) && !store_journal(&j)) return;
    if (code==3) return;
    if (p->policy!=j.review_generation) { hold(8); return; }
    if (code==2) ctrl.permit_ok=1;
    else ctrl.planned=p->cancel ? CANCEL : code==1 ? CONFIRM : RESERVE;
}

/* The transport owns the 700 ms pacing and exact retransmit cache. State
 * moves only from Sent(), never from an unaccepted Next() offer. */
static const char *offer_frame(uint8_t *b,unsigned len,unsigned kind)
{
    if (!A3_Encode(ctrl.salt,++ctrl.up,b,len,ctrl.wire)) return NULL;
    ctrl.offer=(int)kind;
    return ctrl.wire;
}

static const char *extension(uint32_t now)
{
    uint8_t b[73]={0};
    const R2Permit *p=&journal.permit;
    uint32_t t;
    if (!ctrl.ready || !authorized || ctrl.waiting || ctrl.dirty ||
        (ctrl.prior && !ctrl.checked)) return NULL;
    if (!ctrl.installed) {
        if (ctrl.u && (!ctrl.d || (ctrl.p && now-ctrl.proof_at<700U))) return NULL;
        b[0]='V'; b[1]=b[2]=1;
        b[3]=(uint8_t)(ctrl.u ? ctrl.selected : authorized);
        memcpy(b+4,journal.epoch,16);
        if (!ctrl.u) return offer_frame(b,20,PROPOSE);
        A3_Put32(b+20,ctrl.u); A3_Put32(b+24,ctrl.d);
        return offer_frame(b,28,PROVE);
    }
    if (!pending(p) || p->review) return NULL;
    if (ctrl.op && now-ctrl.op_at>=10000U) {
        ctrl.op=0; ctrl.planned=QUERY;
    }
    if (!ctrl.planned || ctrl.op || !check_tip()) return NULL;
    if (ctrl.planned!=QUERY) {
        if (p->policy!=journal.review_generation) { hold(8); return NULL; }
        t=admission_time();
        if (!t || (command_of(p) && t<p->requested)) return NULL;
        if (expired(t)) { (void)finish_expired(); return NULL; }
    }
    b[0]='G'; b[1]=1; b[2]=(uint8_t)ctrl.planned; b[4]=command_of(p) ? 3 : 1;
    memcpy(b+5,journal.epoch,16);
    A3_Put32(b+21,p->local); A3_Put32(b+25,command_of(p));
    A3_Put32(b+29,p->n); A3_Put32(b+33,p->requested);
    ctrl.prepared_query=ctrl.planned;
    return offer_frame(b,sizeof(b),GRANT);
}

int R2_SpendStart(uint32_t n)
{
    uint32_t ticket=start_once;
    start_once=0;
    return n && n==ticket && journal.permit.phase==R2_INTENT && journal.permit.n==n;
}

const char *A3Link_Next(uint32_t now)
{
    uint8_t b[100];
    const char *gps;
    ctrl.offer=0;
    if (!ctrl.session || !ctrl.active || !authorized || !A3_Writable() || !A3Station_CanSeal()) return NULL;
    /* The outer poll can predate a B or Q handled in this very turn. */
    now=Board_Now();
    if (ctrl.up==UINT32_MAX || ctrl.down==UINT32_MAX ||
        (ctrl.clock_bad && StationTime_Utc() && !strcmp(StationTime_Source(),"RTC") &&
         now-ctrl.sent_at>=10000U) ||
        (ctrl.u && !ctrl.installed && now-ctrl.began>=10000U) ||
        (ctrl.reference && now-ctrl.challenge_at >= (ctrl.ready ? 3600000U : 30000U))) {
        A3Link_Start(ctrl.session);
        if (!ctrl.active) return NULL;
    }
    if (!ctrl.sent && (!check_tip() || !A3Station_CanSeal())) return NULL;
    gps=extension(now);
    if (gps) return gps;
    if (!A3_Writable()) return NULL;
    if (ctrl.ready && !ctrl.dirty && !ctrl.waiting && (gps=A3GPS_Next(now))!=NULL) {
        if (!check_tip() || !A3Station_CanSeal()) return NULL;
        ctrl.offer=GPS_FRAME; return gps;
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
    return offer_frame(b,sizeof(b),STATUS_FRAME);
}

void A3Link_Sent(uint32_t now)
{
    now=Board_Now();
    if (ctrl.offer==GPS_FRAME) A3GPS_Sent(now);
    if (ctrl.offer==PROPOSE) { ctrl.u=ctrl.up; ctrl.began=now; }
    if (ctrl.offer==PROVE) { ctrl.p=ctrl.up; ctrl.proof_at=now; }
    if (ctrl.offer==GRANT) {
        ctrl.op=ctrl.prepared_query; ctrl.op_seq=ctrl.up;
        ctrl.op_at=now; ctrl.planned=0;
    }
    if (ctrl.offer==STATUS_FRAME) {
        ctrl.probe_sent=(ctrl.probe && ctrl.prepared.id==ctrl.probe && ctrl.prepared.code==UNKNOWN &&
            ctrl.probe>journal.recent[0].id && now-ctrl.probe_at<10000U) ? ctrl.up : 0;
        if (ctrl.probe_sent) ctrl.probe_transmitted=1;
        ctrl.asked=(ctrl.prior && ctrl.prepared.id==ctrl.prior && ctrl.prepared.code==UNKNOWN) ? ctrl.up : 0;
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
    if (control_held() || !A3Station_CanSeal()) {
        /* The first L may have been delivered after a lost final v. A
         * duplicate cannot create a fresh local number or report BUSY. */
        if (id==command_of(&journal.permit) && memcmp(journal.permit.request,b,9)) hold(4);
        return;
    }
    if (b[0]=='L' && (!ctrl.probe_transmitted || !ctrl.p)) return;
    if (active_job(last) || journal.unconfirmed) {
        respond(id,b[0],BUSY,8); return;
    }
    t=b[0]=='L' ? admission_time() : trusted_time(now);
    memset(&ctrl.report,0,sizeof(ctrl.report));
    if (!t) { code=CLOCK_UNSET; reason=9; }
    else if (A3_Get32(b+1)<=t) code=EXPIRED;
    else if (A3_Get32(b+1)-t>3600U) code=INVALID;
    else if (b[0]!='C' && current.nextId==UINT32_MAX) code=UNSUPPORTED;
    else if (b[0]=='L') {
        if (!reusable()) { respond(id,'L',BUSY,8); return; }
        if (!plan(b,t)) respond(id,'L',STORAGE,2);
        else if (!ctrl.proven || (!ctrl.installed && now-ctrl.began>=10000U)) {
            /* A server may have consumed our Q response while its K was
             * lost. Store the sole delivery, then insist on Q(old) and
             * QUERY in a new handshake, never treat that loss as proof. */
            A3Link_Start(ctrl.session);
        }
        return;
    } else if (b[0]!='C' && current.queued>=A3_JOBS) {
        respond(id,b[0],BUSY,8); return;
    } else {
        admission=b;
        if (b[0]=='C') code=config_command(b);
        else code=A3_Shoot(b[0]-'0')==1 ? ACCEPTED : STORAGE;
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
    if (!ctrl.active || !ctrl.sent || !msg || !A3_Writable() || !authorized) return;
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
        if (ctrl.probe_sent==ctrl.sent && ctrl.command==ctrl.probe && now-ctrl.probe_at<10000U)
            ctrl.proven=1;
        if (ctrl.asked==ctrl.sent && ctrl.prior==ctrl.command) ctrl.checked=1;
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
    if (b[0]=='v' && n==24) selection(b,seq,now);
    else if ((b[0]=='g' || b[0]=='e') && n==20) grant(b);
    else if (b[0]=='Q' && n==5) {
        uint32_t id=A3_Get32(b+1);
        if (id>journal.recent[0].id && !control_held() && !active_job(journal.recent) &&
            !journal.unconfirmed) {
            ctrl.probe=id; ctrl.probe_at=now; ctrl.probe_sent=0;
        }
        if (id) lookup(id);
        else { memset(&ctrl.report,0,sizeof(ctrl.report)); ctrl.dirty=1; }
    }
    else if ((b[0]=='C' && n==25) || (n==9 && (b[0]=='L' || b[0]=='1' || b[0]=='4')))
        execute(b,now);
}

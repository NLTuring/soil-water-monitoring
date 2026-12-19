/* No transport. Only the console, a synthetic independent anchor and the
 * existing RAM FatFs fixture. Pull in the real owner to inspect invariants. */
#include "log_ram.h"
#include "gnss_g2.h"
#include "store.h"
#include <stdlib.h>
#include <setjmp.h>
static int start_counted(uint32_t n,uint32_t now);
#define R2_GPSStart start_counted
#include "../../R2/Next/control.c"
#undef R2_GPSStart

#define BASE 0x6b21e358U
#define TEST(x) do { if (!(x)) { fprintf(stderr,"FAIL line %u %s frame=%d phase=%d tip=%u error=%s\n", \
 __LINE__, #x, frame, journal.permit.phase, anchor.generation,A3State_Error()?A3State_Error():"-"); exit(2); } } while(0)
typedef struct { char salt[33],dir[5],plain[205],wire[321]; unsigned ms,seq,lost; } Row;
static Row row[42];
static uint8_t salt[16],epoch[16];
static uint32_t tick;
static R2Anchor anchor;
static int frame,starts,invoked,trust=1,rtc=1,drift;
static int trip,mode,block_read;
static jmp_buf cut;
enum { PRE=1,POST,EXACT,AFTER,REVERSE,LOST_TIME,FAIL_CAS,FAIL_RECHECK,BEFORE_CALL,AFTER_CALL };
volatile uint32_t g_air_uart_init_status;
const char *A2Air_Device(void) { return R2_DEVICE_ID; }
uint32_t A2Air_Session(void) { return 0; }
int Board_Salt(uint8_t out[16]) { memcpy(out,salt,16); ++salt[15]; return 1; }
uint32_t Board_Now(void) { return tick; }
void Board_Print(const char *s) { (void)s; }
uint32_t StationTime_Utc(void) { return rtc ? BASE+tick/1000U+drift : 0; }
const char *StationTime_Source(void) { return rtc ? "RTC" : "UNSET"; }
uint32_t StationTime_Capture(uint32_t now) { (void)now; return StationTime_Utc(); }
int A3Station_CanSeal(void) { return 1; }
void A3Station_Reschedule(int changed) { (void)changed; }
void A2Upload_Request(void) {}
uint32_t A2Store_Count(void) { return 0; }
void A3Power_Init(void) {}
uint16_t A3Power_MV(void) { return 0; }
int16_t A3Power_MA(void) { return 0; }
#ifndef A3_R2_SITE
void A3Cam_Init(void) {}
void A3Cam_Poll(uint32_t t,int m,int io) { (void)t; (void)m; (void)io; }
int A3Cam_Start(uint32_t id,unsigned slot,uint32_t t) { (void)id; (void)slot; (void)t; return 0; }
int A3Cam_Busy(void) { return 0; }
int A3Cam_Result(void) { return 0; }
const char *A3Cam_State(void) { return "IDLE"; }
int A3Cam_Next(uint32_t n,A3Photo *p) { p->id=n+1; return 1; }
int A3Cam_Read(const A3Photo *p,uint32_t off,void *buf,unsigned count)
{ (void)p; (void)off; (void)buf; (void)count; TEST(0); return 0; }
#endif
static int start_counted(uint32_t n,uint32_t now)
{
    int result;
    if (mode==BEFORE_CALL) longjmp(cut,1);
    ++invoked;
    TEST(anchor.high==(command_of(&journal.permit)?105U:104U) && n==464U && anchor.highest_n==n);
    TEST(journal.permit.phase==R2_INTENT && start_once==n);
    result=R2_GPSStart(n,now);
    if (result==1) ++starts;
    if (mode==AFTER_CALL) longjmp(cut,1);
    return result;
}

static int read_tip(R2Anchor *t) { *t=anchor; return trust && !block_read; }
static int exchange(const R2Anchor *before,const R2Anchor *after)
{
    int trigger=trip==(int)after->generation;
    if (!trust || memcmp(before,&anchor,sizeof(anchor))) return 0;
    if (trigger && mode==PRE) longjmp(cut,1);
    if (trigger && mode==FAIL_CAS) return 0;
    anchor=*after;
    if (trigger) {
        if (mode==POST) longjmp(cut,1);
        if (mode==EXACT) tick=30000;
        if (mode==AFTER) tick=31000;
        if (mode==REVERSE) drift=-1;
        if (mode==LOST_TIME) rtc=0;
        if (mode==FAIL_RECHECK) block_read=1;
    }
    return 1;
}
static void decode(const char *s,uint8_t *out)
{
    unsigned x;
    while (*s) { TEST(sscanf(s,"%2x",&x)==1); *out++=(uint8_t)x; s+=2; }
}
static void boot(unsigned id)
{
    mode=trip=block_read=drift=0; rtc=trust=1;
    fail_sync=fail_read=corrupt_next=0;
    attach_image(REMOUNT);
    R2_SetAnchor(read_tip,exchange);
    G2_Init(tick); A3_Init(id); A3_Mount(1);
    TEST(!ctrl.active && !authorized && G2_NextCommand(tick)==G2_NONE);
}
static void activate(unsigned id)
{
    TEST(A3_Writable() && R2_Review(epoch,7,3));
    decode(row[id==1?1:22].salt,salt);
    A3Link_Start(id);
    TEST(ctrl.active);
}
static void seed(void)
{
    V1Journal j={0};
    A3State s;
    memset(&anchor,0,sizeof(anchor));
    frame=starts=invoked=trip=mode=block_read=drift=0;
    fail_sync=fail_read=corrupt_next=0;
    trust=rtc=1; tick=0;
    attach_image(FRESH_32); R2_SetAnchor(read_tip,exchange);
    A3State_Default(&s,459); s.cfg.version=7; s.uploaded=90;
    memset(epoch,0x11,sizeof(epoch)); memcpy(j.epoch,epoch,16);
    j.review_generation=7; j.review_mask=3;
    j.highest_n=463; j.recent[0].id=104; j.recent[0].op='1';
    j.recent[0].code=2; j.recent[0].task=458; j.recent[0].mask=1;
    j.last[0]='1'; A3_Put32(j.last+5,104);
    TEST(R2_Create(&s,&j)); boot(1); activate(1);
}

static void play(int from,int to)
{
    int k;
    for (k=from;k<=to;k++) {
        const Row *f=row+k;
        frame=k; tick=f->ms;
        if (k==22) { boot(2); activate(2); }
        if (k==35) {
            TEST(!ctrl.proven && ctrl.permit_ok && R2_Admit()==1 && starts==1);
            TEST(G2_NextCommand(tick)==G2_POWER_ON && !R2_Admit());
        }
        if (k==37) {
            TEST(R2_Interrupt());
            G2_CommandResult(G2_DISABLE_URC,1,tick); G2_CommandResult(G2_POWER_OFF,1,tick);
        }
        if (!strcmp(f->dir,"up")) {
            const char *wire=A3Link_Next(tick);
            TEST(wire && ctrl.up==f->seq);
            if (k==35) {
                /* Cloud actuator fixture does not model receiver BUSY.
                 * Re-encrypt with just bit3 of byte 5 set, then require an
                 * exact wire match. Never mask this in the firmware. */
                char expected[321];
                uint8_t b[100];
                decode(f->plain,b);
                TEST(b[5]==3 && A3GPS_Busy());
                b[5]|=8;
                TEST(A3_Encode(ctrl.salt,f->seq,b,100,expected) && !strcmp(expected,wire));
                printf("S35 active fixture wire=%s\n",wire);
            } else TEST(!strcmp(wire,f->wire));
            A3Link_Sent(tick);
        } else if (!f->lost) {
            A3Link_Input(f->wire); TEST(ctrl.down==f->seq);
        } else TEST(k==11 && !ctrl.installed);
        if (k==12) {
            TEST(ctrl.proven && !ctrl.installed && !ctrl.report.id && journal.permit.phase==R2_WAIT);
            TEST(current.nextId==460 && journal.permit.local==459 && !R2_Admit());
            TEST(anchor.high==104 && !invoked && !A3Link_Next(tick));
        }
        if (k==14) TEST(ctrl.installed && ctrl.u==3 && ctrl.d==3 && ctrl.p==6);
        if (k==18) TEST(ctrl.permit_ok && journal.permit.phase==R2_BOUND && anchor.high==104 && !starts);
        if (k==21 || k==28) TEST(!invoked && anchor.high==104 && (journal.permit.n==464 || journal.permit.phase==R2_WAIT));
        if (k==32) TEST(ctrl.installed && ctrl.u==4 && ctrl.d==5 && ctrl.p==5 && !ctrl.proven);
        if (k==34) TEST(ctrl.permit_ok && anchor.high==104 && !invoked);
        if (k==41) TEST(anchor.high==105 && starts==1 && invoked==1 && !journal.unconfirmed &&
            journal.recent->task==464 && journal.recent->code==INTERRUPTED && !ctrl.waiting);
    }
}
static void trace(void)
{
    seed(); play(1,41);
    printf("PASS integrated C replay, S/V/G=18, delivered down=22, lost=#11, L=1 local=459 n=464 starts=%d high=%u K+Q(0) idle\n",starts,anchor.high);
    puts("PASS 17/18 up identical with active G2; #35 differs only at S[5] 03->0B (receiver busy); re-encoded match");
    printf("sizeof state=%u journal=%u permit=%u obs=%u\n",(unsigned)sizeof(current),(unsigned)sizeof(journal),(unsigned)sizeof(R2Permit),(unsigned)sizeof(R2Obs));
    boot(3); TEST(R2_GPSStart(464,tick)!=1 && G2_NextCommand(tick)==G2_NONE);
    TEST(A3_Writable() && journal.recent->code==INTERRUPTED && !journal.unconfirmed);
}


#include "monocypher.h"
#if defined(A3_R2_SITE)
#include "station_key.h"
#endif
/* Extra authenticated peer frames for cases not covered by the 41 rows. */
static void down(const uint8_t *b,unsigned len)
{
    static const char digits[]="ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    uint8_t nonce[24],raw[45],key[32];
    uint32_t seq=ctrl.down+1U,val=0;
    unsigned i,bits=0,k=3;
    char wire[64]="A3.";
    TEST(len<=25);
#ifdef A3_R2_SITE
    memcpy(key,a3_key,sizeof key);
#else
    for (i=0;i<32;i++) key[i]=(uint8_t)i;
#endif
    memcpy(nonce,ctrl.salt,16); memcpy(nonce+16,"DN03",4); A3_Put32(nonce+20,seq);
    A3_Put32(raw,seq);
    crypto_aead_lock(raw+4,raw+4+len,key,nonce,(const uint8_t*)A2Air_Device(),strlen(A2Air_Device()),b,len);
    for (i=0;i<len+20U;i++) {
        val=(val<<8)|raw[i]; bits+=8;
        while (bits>=6) { bits-=6; wire[k++]=digits[(val>>bits)&63]; }
    }
    if (bits) wire[k++]=digits[(val<<(6U-bits))&63];
    wire[k]=0;
    A3Link_Input(wire);
}
static void reply(char type,unsigned state,uint32_t n,int stale)
{
    uint8_t b[20]={0};
    b[0]=(uint8_t)type;b[1]=1;b[2]=(uint8_t)ctrl.op;b[3]=(uint8_t)state;
    A3_Put32(b+4,journal.permit.local); A3_Put32(b+8,command_of(&journal.permit));
    A3_Put32(b+12,n); A3_Put32(b+16,ctrl.op_seq-stale);
    down(b,20);
}
static void emit(unsigned op)
{
    TEST(A3Link_Next(tick) && ctrl.offer==GRANT && ctrl.prepared_query==op);
    A3Link_Sent(tick); TEST(ctrl.op==op);
}
static void session_tests(void)
{
    unsigned i;
    uint8_t b[25]={0};
    /* Deliberately reset with no G ever sent, require Q then QUERY absent. */
    seed(); play(1,12); play(22,32);
    TEST(!ctrl.proven && ctrl.checked && ctrl.planned==QUERY);
    emit(QUERY); reply('g',0,0,1); TEST(ctrl.op==QUERY && !ctrl.permit_ok);
    reply('g',0,0,0); emit(RESERVE); reply('g',1,464,0);
    emit(CONFIRM); reply('g',2,464,0);
    TEST(R2_Admit() && starts==1 && current.nextId==460 && anchor.high==105);
    boot(3); TEST(journal.recent->code==INTERRUPTED && journal.permit.n==464 && !R2_Admit());
    puts("PASS power loss after L before first G -> Q105/K, V/v, query absent, same local, reserve+confirm, one start");
    seed(); play(1,12);
    tick=9999;
    TEST(A3Link_Next(tick) && ctrl.offer==PROVE); A3Link_Sent(tick);
    TEST(ctrl.u==3 && ctrl.p==6);
    b[0]='v'; b[1]=b[2]=1;b[3]=3;memcpy(b+4,epoch,16); A3_Put32(b+20,5);
    down(b,24); TEST(!ctrl.installed);
    A3_Put32(b+20,6); tick=10000; down(b,24);
    TEST(!ctrl.installed && A3Link_Next(tick) && ctrl.up==1 && ctrl.offer==STATUS_FRAME && !ctrl.ready);
    TEST(ctrl.prior==105 && !ctrl.checked && !starts && anchor.high==104);
    seed(); play(1,12); tick=9999; A3Link_Input(row[11].wire); TEST(!ctrl.installed);
    TEST(A3Link_Next(tick) && ctrl.offer==PROVE); A3Link_Sent(tick);
    A3Link_Input(row[14].wire); TEST(ctrl.installed && ctrl.u==3);
    tick=10001; emit(RESERVE); TEST(ctrl.installed);
    tick+=10000; emit(QUERY); TEST(ctrl.op_seq==8);
    seed(); play(1,9); A3Link_Input(row[12].wire);
    TEST(!ctrl.p && ctrl.proven && !journal.permit.local);
    seed(); play(1,6); TEST(A3Link_Next(0) && ctrl.offer==PROVE); A3Link_Sent(0);
    A3Link_Input(row[12].wire); TEST(!ctrl.proven && !journal.permit.local);
    seed(); play(1,12);
    TEST(R2_Review(epoch,8,0) && !ctrl.active && !R2_Review(epoch,7,3) && !R2_Review(epoch,8,1));
    boot(2); TEST(!R2_Review(epoch,7,3) && R2_Review(epoch,9,1));
    /* Revocation with an unresolved permit persists REVIEW across remount.
     * The command stays in the journal, not in a new session query. */
    A3Link_Start(2);
    TEST(!ctrl.active && !authorized && !ctrl.installed && !ctrl.proven && !starts &&
         journal.permit.review==8 && command_of(&journal.permit)==105 && !ctrl.planned && !R2_Admit());
    puts("PASS stale P/v, lost final, 9999/10000 ms, no extension of deadline, timeout -> QUERY, Q and P independent, revoke/review regression");
    for (i=1;i<=11;i++) {
        seed(); play(1,15); reply('e',i,999,0); TEST(ctrl.op==RESERVE);
        reply('e',i,0,0); TEST(!ctrl.op && !R2_Admit() && !starts && anchor.high==104 && !journal.permit.n);
        if (i==1 || i==6 || i==7 || i==11) TEST(ctrl.planned==QUERY);
        else TEST(journal.permit.review && !A3Link_Next(tick));
    }
    seed(); play(1,33); reply('g',0,0,0);
    TEST(journal.permit.review && journal.permit.n==464 && !starts && !R2_Admit());
    boot(2); TEST(journal.permit.review && journal.permit.n==464);
    seed(); play(1,33); reply('g',2,463,0); TEST(journal.permit.review && !R2_Admit());
    seed(); play(1,16); tick+=10000; emit(CONFIRM); reply('g',2,465,0);
    TEST(journal.permit.review && !starts);
    seed(); play(1,15); reply('g',1,463,0); TEST(journal.permit.review && anchor.highest_n==463);
    puts("PASS authenticated e reasons 1..11, wrong echoed n, lost mapping/conflict/number reuse -> hold, no new command high");
    seed(); play(1,11); A3Link_Input(row[11].wire); TEST(ctrl.installed);
    TEST(A3_Locate() && R2_CancelLocal()); emit(QUERY); reply('g',0,0,0);
    emit(CANCEL); reply('g',3,0,0); TEST(journal.permit.phase==R2_CANCELLED && !starts);
    seed(); play(1,11); A3Link_Input(row[11].wire);
    TEST(A3_Locate()); emit(RESERVE); reply('g',1,464,0); emit(CONFIRM); reply('g',2,464,0);
    TEST(R2_Admit() && !R2_CancelLocal() && starts==1 && anchor.high==104);
    boot(3); TEST(journal.permit.phase==R2_FINAL && !journal.unconfirmed && journal.recent->id==104);
    puts("PASS local wait-for-network, QUERY then CANCEL, local grant starts once without changing remote watermark");
}
static void recovery(void)
{
    int i;
    for (i=PRE;i<=AFTER_CALL;i++) {
        seed(); play(1,18); tick=29999; trip=(int)anchor.generation+1; mode=i;
        if (!setjmp(cut)) {
            TEST(!R2_Admit());
            TEST(!A3_Writable() && !starts && !invoked && journal.recent->id==104);
            TEST(!A3Link_Next(tick) && pending_result().code!=ACCEPTED);
        }
        TEST(starts==(i==AFTER_CALL) && invoked==starts);
        boot(3);
        if (i==PRE || i==FAIL_CAS) {
            TEST(!A3_Writable() && !R2_Admit()); continue;
        }
        TEST(A3_Writable() && journal.recent->id==105 && journal.recent->task==464 &&
             journal.recent->code==INTERRUPTED && journal.unconfirmed && !R2_Admit());
        TEST(R2_GPSStart(464,tick)!=1 && G2_NextCommand(tick)==G2_NONE);
    }
    seed(); play(1,18); tick=30000; TEST(!R2_Admit() && !invoked && journal.recent->code==EXPIRED &&
        !journal.recent->task && journal.permit.n==464 && anchor.high==105);
    boot(3); TEST(A3_Writable() && journal.permit.phase==R2_EXPIRED);
    seed(); play(1,18); tick=29999; TEST(R2_Admit() && starts==1);
    tick=31000; TEST(!R2_Admit() && journal.recent->code==ACCEPTED);
    puts("PASS intent cuts pre/post CAS, before/after call, CAS fail/uncertain, 29999->30000/31000/rollback/RTC loss");
    puts("PASS all 10: 2 orphan locks, 8 remount -> INTERRUPTED n464, only after-call cut started, never restart; bound-only expiry task=0");
    seed(); play(1,12);
    {
        R2Permit p=journal.permit;
        A3Config cfg=current.cfg; cfg.brightness=77;
        TEST(A3_Apply(&cfg) && A3_Shoot(4) && A3_Uploaded(91));
        {
            FIL f; UINT used; uint8_t body[64];
            TEST(f_open(&f,"0:/W3STATE/000001CC.GRP",FA_READ)==FR_OK);
            TEST(f_read(&f,body,sizeof(body),&used)==FR_OK && used==64 && f_close(&f)==FR_OK);
            TEST(!memcmp(body,"W3G1",4) && !memcmp(body+4,epoch,16) && A3_Get32(body+20)==460 &&
                 !A3_Get32(body+24) && body[28]==4 && body[29]==1);
        }
        TEST(!memcmp(&journal.permit,&p,sizeof(p)) && !R2_Admit());
        boot(2);
        TEST(A3_Writable() && current.cfg.version==8 && current.cfg.brightness==77 &&
             current.queued==1 && current.jobs[0].id==460 && current.uploaded==91 &&
             current.nextId==461 && !memcmp(&journal.permit,&p,sizeof(p)));
    }
    puts("PASS config, photo queue and cursor commits preserve exact pending L across remount");
}


static void admit_gps(void)
{
    seed(); play(1,18);
    TEST(R2_Admit() && starts==1 && invoked==1 && G2_NextCommand(tick)==G2_POWER_ON);
    G2_CommandResult(G2_POWER_ON,1,tick);
    G2_CommandResult(G2_ENABLE_URC,1,tick);
}
static void collect(unsigned good)
{
    char line[129];
    unsigned i;
    G2_Observe("1,1,20261216010000.000,0,0,10,0,0,3,,1.0,2,1,,15,8,0,,44,,");
    for (i=1;i<=12;++i) {
        tick+=9000; G2_Tick(tick);
        if (i<=good) {
            sprintf(line,"1,1,202612160100%02u.000,30.123%03u,120.456%03u,10,0,0,3,,1.0,2,1,,15,8,0,,44,,",i,i,i);
            G2_Observe(line);
        } else G2_Observe("1,0,,,,,,,,,,,,,,,,,,,");
        tick+=1000; G2_Tick(tick);
        TEST(journal.obs.closed==i && A3_Writable() && (i==12 || !A3GPS_Next(tick)));
    }
    TEST(journal.obs.tag==(good>=6 ? 2 : 5) && journal.unconfirmed && journal.recent->progress==12);
    TEST(journal.recent->code==(good>=6 ? DONE : FAILED) && starts==1);
}
static void drain(unsigned count,int reboot_each)
{
    char ack[90],payload[321];
    unsigned i;
    for (i=1;i<=count;++i) {
        const char *p=A3GPS_Next(tick);
        TEST(p && strlen(p)<sizeof(payload) && strstr(p,"000001d0-1"));
        strcpy(payload,p);
        if (i<count) sprintf(ack,"sample_saved:ws_dev_demo:000001d0-1:%u",i);
        else strcpy(ack,"saved:ws_dev_demo:000001d0-1");
        TEST(A3GPS_Ack(ack) && journal.obs.ack==i-1);
        A3GPS_Sent(tick);
        if (reboot_each) {
            boot(3);
            TEST(A3_Writable() && A3GPS_Ack(ack) && journal.obs.ack==i-1);
            p=A3GPS_Next(tick); TEST(p && !strcmp(payload,p)); A3GPS_Sent(tick);
        }
        TEST(A3GPS_Ack("saved:ws_dev_demo:000001cb-1") && journal.obs.ack==i-1);
        TEST(A3GPS_Ack(ack) && journal.obs.ack==i);
        TEST(A3GPS_Ack(ack) && journal.obs.ack==i && journal.unconfirmed && starts==1);
    }
    TEST(!A3GPS_Next(tick) && !A3GPS_Pending() && journal.unconfirmed);
}
static void outbox(void)
{
    int cut_at,side;
    R2Obs saved;
    uint8_t b[22]={0};
    /* Each point covers a real write, sync, close and readback on RAM FAT.
     * Drop all main-loop caches, retain the external CAS independently. */
    for (side=PRE;side<=POST;++side) for (cut_at=1;cut_at<=26;++cut_at) {
        admit_gps(); mode=side; trip=(int)anchor.generation+cut_at;
        if (!setjmp(cut)) { collect(12); drain(13,0); TEST(0); }
        boot(3); TEST(starts==1 && invoked==1 && !R2_Admit());
        if (side==PRE) { TEST(!A3_Writable() && !A3GPS_Next(tick)); continue; }
        TEST(A3_Writable() && journal.unconfirmed && journal.permit.n==464);
        if (cut_at<=12) {
            TEST(journal.obs.closed==cut_at && !journal.obs.tag && journal.recent->code==INTERRUPTED &&
                 journal.recent->progress==cut_at && !A3GPS_Next(tick));
        } else {
            TEST(journal.obs.tag==2 && journal.obs.ack==cut_at-13 && journal.recent->code==DONE);
            TEST((A3GPS_Next(tick)!=NULL)==(cut_at<26));
        }
    }
    puts("PASS FAT32 cuts at 12 slot + terminal + 13 ACK commits, before/after publish=52; 26 orphan locks, 12 interrupted, 14 results/cursors; no repeat");
    admit_gps(); collect(12); saved=journal.obs; boot(3); drain(13,1); boot(4);
    TEST(!memcmp(saved.raw,journal.obs.raw,368) && !memcmp(saved.digest,journal.obs.digest,32));
    TEST(journal.obs.ack==13 && journal.unconfirmed && !A3GPS_Next(tick));
    /* K for the result was lost. The authenticated echo must carry the
     * durable terminal even after an independent observation ACK. */
    activate(2);
    TEST(A3Link_Next(tick) && ctrl.prepared.code==DONE);
    A3Link_Sent(tick); b[0]='B';b[1]=1;memset(b+2,0x43,16);A3_Put32(b+18,StationTime_Utc());
    down(b,22); TEST(A3Link_Next(tick-1) && ctrl.prepared.code==DONE && ctrl.up==2);
    A3Link_Sent(tick-1); TEST(ctrl.sent_at==tick);
    b[0]='K'; A3_Put32(b+1,1); A3_Put32(b+5,7); A3_Put32(b+9,105);
    down(b,13); TEST(journal.unconfirmed);
    A3_Put32(b+1,2); down(b,13); TEST(!journal.unconfirmed);
    boot(4); TEST(A3_Writable() && !journal.unconfirmed && starts==1);
    admit_gps(); collect(5); boot(3); drain(13,1); TEST(journal.obs.tag==5);
    admit_gps(); tick+=600000; G2_Tick(tick); boot(3);
    TEST(journal.obs.tag==3 && journal.obs.closed==0); drain(1,1);
    puts("PASS FAT32 G2.1 fix12, insufficient5, timeout; 27/27 byte-identical replays on cold boot; saved cannot replace K; wrong K retained then exact K committed");
}
static void extra(void)
{
    uint8_t b[25]={0};
    seed(); play(1,10); memcpy(salt,ctrl.salt,16); A3Link_Start(0); A3Link_Start(2);
    TEST(!ctrl.active && !A3Link_Next(0));
    seed(); play(1,5); /* B timestamp slightly newer than outer poll is covered above. */
    A3Link_Input(row[6].wire); tick=1; A3Link_Input(row[7].wire);
    TEST(A3Link_Next(0) && ctrl.offer==STATUS_FRAME);
    A3Link_Sent(0); TEST(ctrl.probe_sent==4 && ctrl.sent_at==1);
    seed(); play(1,6); TEST(A3Link_Next(0) && ctrl.offer==PROVE); A3Link_Sent(0);
    b[0]='v'; b[1]=b[2]=1; b[3]=3;memcpy(b+4,epoch,16);A3_Put32(b+20,4);
    down(b,24); TEST(ctrl.installed);
    b[0]='Q';A3_Put32(b+1,UINT32_MAX);down(b,5);
    TEST(A3Link_Next(0) && ctrl.offer==STATUS_FRAME); A3Link_Sent(0);
    TEST(!ctrl.proven && ctrl.probe_sent==5);
    decode(row[12].plain,b);down(b,9);
    TEST(journal.permit.phase==R2_WAIT && ctrl.prior==105 && ctrl.planned==QUERY &&
         !ctrl.ready && !ctrl.proven && !ctrl.installed && !R2_Admit());
    puts("PASS no repeated salt after disconnect; B/Q outer tick older; lost probe K after P -> preserve L and rekey before QUERY");
}


static void guards(void)
{
    uint8_t v[24]={'v',1,1,1};
    V1Journal forged;
    uint32_t gen;
    int edge,i;
    seed(); play(1,5);
    memcpy(v+4,epoch,16); A3_Put32(v+20,3); down(v,24);
    TEST(ctrl.selected==1 && A3Link_Next(tick) && ctrl.offer==PROVE); A3Link_Sent(tick);
    A3_Put32(v+20,4); v[3]=3; down(v,24); TEST(!ctrl.installed);
    v[3]=1; down(v,24); TEST(ctrl.installed && !ctrl.proven);
    seed(); play(1,18); trust=0; TEST(!R2_Admit() && !A3_Writable() && !starts);
    seed(); play(1,18); TEST(R2_Review(epoch,8,1) && !R2_Admit() && !starts);
    seed(); play(1,18); TEST(!A3_Locate() && !R2_CancelLocal());
    forged=journal; ++forged.permit.request[1];
    TEST(!R2_Transition(&journal,&forged));
    forged=journal; forged.permit.phase=R2_WAIT; forged.permit.n=0;
    TEST(!R2_Transition(&journal,&forged));
    forged=journal; ++forged.last[1]; TEST(!R2_Transition(&journal,&forged));
    forged=journal; ++forged.recent->task; TEST(!R2_Transition(&journal,&forged));
    gen=anchor.generation;
    TEST(!V1Save(&current,&forged) && anchor.generation==gen);
    boot(2); TEST(A3_Writable() && journal.permit.n==464);
    puts("PASS intersection 03->01 and wrong final mask, pre-intent anchor loss, policy replacement, mapping/expiry/history mutation rejected");

    for (edge=PRE;edge<=POST;edge++) for (i=2;i<=4;i++) {
        seed(); trip=i; mode=edge;
        if (!setjmp(cut)) { play(1,18); TEST(0); }
        boot(2); TEST(!starts && !invoked && anchor.high==104);
        if (edge==PRE) { TEST(!A3_Writable()); continue; }
        TEST(A3_Writable() && journal.permit.phase==i-1 && journal.permit.local==459 &&
            journal.permit.n==(i==2?0U:464U) && current.nextId==460);
        activate(2); TEST(ctrl.prior==105 && !ctrl.checked && ctrl.planned==QUERY && !R2_Admit());
    }
    puts("PASS 6 additional FAT32 cuts around WAIT/RESERVED/BOUND: 3 orphan locks, 3 require Q+QUERY; no direct reserve or start");
    seed(); play(1,12); play(22,32); emit(QUERY); reply('g',0,0,0);
    tick=30000; TEST(A3Link_Next(tick) && ctrl.offer==STATUS_FRAME && ctrl.prepared.code==EXPIRED &&
        !ctrl.prepared.task && !starts && journal.permit.phase==R2_EXPIRED);
    seed(); play(1,18); tick=29999; A3_Poll(tick,0); TEST(!starts);
    A3_Poll(tick,1); TEST(starts==1 && journal.permit.phase==R2_INTENT);
    A3_Poll(tick,1); TEST(starts==1);
    puts("PASS original deadline after absent, main loop with I/O guard, single admission only");
}

int main(void)
{
    unsigned i;
    for (i=1;i<=41;++i) {
        Row *r=row+i;
        TEST(scanf("%32s %u %4s %u %u %204s %320s",r->salt,&r->ms,r->dir,&r->seq,&r->lost,r->plain,r->wire)==7);
    }
    trace();
    session_tests();
    recovery();
    outbox();
    extra();
    guards();
    return 0;
}

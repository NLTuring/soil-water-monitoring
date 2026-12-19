/* Offline only. Faults mutate a process-local RAM FAT32 image. Real rc1
 * and r1 live in a separate translation unit with their original names.
 * Only this new owner gets a private prefix to avoid symbol collisions. */
#if !defined(A3_FIXTURE) || !defined(A3_BRIDGE_LAB) || !defined(_WIN64)
#error x64 isolated fixture only
#endif
#include <setjmp.h>
#include <stdint.h>
#define disk_read ram_read
#define disk_write ram_write
#define disk_ioctl ram_ioctl
#include "log_ram.h"
#undef disk_read
#undef disk_write
#undef disk_ioctl
#include "tf_logic.h"
#include "a3_codec.h"

#define A3State_Default NextDefault
#define A3State_Valid NextValid
#define A3State_Load NextLoad
#define A3State_Save NextSave
#define A3State_Error NextError
#define V1Load NextRead
#define V1Save NextPublish
#define V1AdmissionError NextAdmissionError
#define V1GroupError NextGroupError

enum Fault { CLEAN, CREATE_FAIL, SHORT_WRITE, SYNC_FAIL, CLOSE_WR, REOPEN_FAIL,
             READ_FAIL, SHORT_READ, BAD_COMPARE, CLOSE_RD, UNPUBLISHED, LOST_REPLY,
             FALSE_SUCCESS, READBACK_FAIL, TORN_FIRST, TORN_SECOND, TORN_LAST };
static const char *labels[]={"clean","open","short-write","sync","close","reopen",
                            "read","short-read","compare","close-read","CAS-refused",
                            "CAS-lost-reply","CAS-stale","anchor-read","torn[0]","torn[1]","torn[2]"};
static struct {
    enum Fault fault;
    unsigned tracing,stop,edges,writes,syncs,closes,opens,reads,events,hit,verified;
    unsigned active,writing,sector,cas;
} io;
static jmp_buf cut;
static void edge(void)
{
    if (io.tracing && ++io.edges==io.stop) longjmp(cut,1);
}
static void arm(enum Fault f,unsigned trace,unsigned stop)
{
    memset(&io,0,sizeof(io));
    io.fault=f; io.tracing=trace; io.stop=stop;
}
DRESULT disk_read(BYTE d,BYTE *b,DWORD sector,UINT n) { return ram_read(d,b,sector,n); }
DRESULT disk_write(BYTE d,const BYTE *b,DWORD sector,UINT n)
{
    if (ram_write(d,b,sector,n)!=RES_OK) return RES_ERROR;
    if (io.active && io.writing && io.fault>=TORN_FIRST && n==1 &&
        !memcmp(b,"A3S3",4)) io.sector=sector;
    if (io.sector && sector==io.sector+(unsigned)(io.fault-TORN_FIRST)) {
        /* The RAM image has one sector per cluster; tear a whole suffix. */
        memset(image+sector*SECTOR_SIZE+192,0xa5,SECTOR_SIZE-192);
        ++io.hit; io.sector=0;
    }
    ++io.writes; edge();
    return RES_OK;
}
DRESULT disk_ioctl(BYTE d,BYTE cmd,void *arg)
{
    if (ram_ioctl(d,cmd,arg)!=RES_OK) return RES_ERROR;
    ++io.syncs; edge();
    return RES_OK;
}
static FRESULT trace_open(FIL *f,const char *path,BYTE flags)
{
    FRESULT result;
    if (flags&FA_CREATE_NEW) {
        io.active=1; io.writing=1;
        if (io.fault==CREATE_FAIL) { ++io.hit; return FR_DISK_ERR; }
    } else if (io.active && io.fault==REOPEN_FAIL) { ++io.hit; return FR_DISK_ERR; }
    result=f_open(f,path,flags);
    if (io.active && result==FR_OK) { ++io.opens; edge(); }
    return result;
}
static FRESULT trace_write(FIL *f,const void *b,UINT n,UINT *out)
{
    if (io.fault==SHORT_WRITE) { ++io.hit; return f_write(f,b,n-1U,out); }
    return f_write(f,b,n,out);
}
static FRESULT trace_sync(FIL *f)
{
    if (io.fault==SYNC_FAIL) { ++io.hit; fail_sync=1; }
    return f_sync(f);
}
static FRESULT trace_read(FIL *f,void *b,UINT n,UINT *out)
{
    FRESULT result;
    if (!io.active) return f_read(f,b,n,out);
    if (io.fault==READ_FAIL) { ++io.hit; return FR_DISK_ERR; }
    if (io.fault==SHORT_READ) { ++io.hit; return f_read(f,b,n-1U,out); }
    result=f_read(f,b,n,out);
    if (io.fault==BAD_COMPARE) { ++io.hit; ((BYTE *)b)[47]^=0x40; }
    ++io.reads; edge();
    return result;
}
static FRESULT trace_close(FIL *f)
{
    FRESULT result=f_close(f);
    if (io.active) {
        enum Fault which=io.writing ? CLOSE_WR : CLOSE_RD;
        if (!io.writing) { io.active=0; ++io.verified; }
        io.writing=0;
        ++io.closes; edge();
        if (which==io.fault) { ++io.hit; return FR_DISK_ERR; }
    }
    return result;
}
#define f_open trace_open
#define f_write trace_write
#define f_read trace_read
#define f_close trace_close
#define f_sync trace_sync
#include "../../R2/Next/store.c"
#undef f_open
#undef f_write
#undef f_read
#undef f_close
#undef f_sync

#define ROOT_STATE "0:/W3STATE/"
#define FIRST_PAGE ROOT_STATE "NS000001.BIN"
#define SECOND_PAGE ROOT_STATE "NS000002.BIN"
#define MARK_A ROOT_STATE "SC999999.BIN"
#define MARK_B ROOT_STATE "SC999998.BIN"
static A3State state,loaded;
static V1Journal journal,restored;
const char *station=LAB_ID;
static R2Anchor authority;
static int unavailable;
extern int legacy_probe(int verbose);

/* Deliberately small test hooks. Production candidate business validation
 * is tested separately by the controller. This suite tests the state owner. */
int R2_Valid(const A3State *s,const V1Journal *j)
{
    return s->nextId && j->unconfirmed<=1;
}
int R2_Transition(const V1Journal *old,const V1Journal *next)
{
    return old->permit.phase<=next->permit.phase;
}
static int anchor_read(R2Anchor *a)
{
    if (unavailable) return 0;
    if (io.cas && io.fault==READBACK_FAIL) { ++io.hit; return 0; }
    *a=authority;
    if (io.cas && io.tracing) { ++io.events; edge(); }
    return 1;
}
static int anchor_cas(const R2Anchor *before,const R2Anchor *next)
{
    assert(!memcmp(&authority,before,sizeof(authority)) && next->generation==before->generation+1);
    assert(io.verified && !io.active);
    ++io.cas; ++io.events; edge(); /* just before the independent update */
    if (io.fault==UNPUBLISHED) { ++io.hit; return 0; }
    if (io.fault==FALSE_SUCCESS) { ++io.hit; return 1; }
    authority=*next;
    ++io.events; edge(); /* update durable but not acknowledged */
    if (io.fault==LOST_REPLY) { ++io.hit; return 0; }
    return 1;
}
static void mount_image(int fresh)
{
    arm(CLEAN,0,0);
    station=LAB_ID;
    unavailable=fail_sync=fail_read=corrupt_next=0;
    attach_image(fresh ? FRESH_32 : REMOUNT);
    assert(fs.fs_type==FS_FAT32);
    memset(&file,0,sizeof(file));
    memset(page,0,sizeof(page));
    memset(&decoded_state,0,sizeof(decoded_state));
    memset(&decoded_journal,0,sizeof(decoded_journal));
    R2_SetAnchor(anchor_read,anchor_cas);
}
static void blank(void)
{
    mount_image(1);
    authority=empty_anchor;
    A3State_Default(&state,459);
    state.uploaded=90;
    memset(&journal,0,sizeof(journal));
    memset(journal.epoch,0x11,16);
    journal.recent[0].id=104; journal.recent[0].op='C'; journal.recent[0].code=2;
    journal.last[0]='C'; A3_Put32(journal.last+5,104);
}
static void seed(void)
{
    blank();
    assert(R2_Create(&state,&journal));
    assert(authority.generation==1 && io.cas==1 && io.verified==3 && io.reads==7);
    assert(R2_Check() && V1Load(&loaded,&restored));
    assert(!memcmp(&state,&loaded,sizeof(state)) && !memcmp(&journal,&restored,sizeof(journal)));
    journal.permit.phase=R2_BOUND; journal.permit.n=journal.highest_n=464;
    journal.permit.local=state.nextId++;
    journal.permit.request[0]='L';
    A3_Put32(journal.permit.request+1,1797382830U);
    A3_Put32(journal.permit.request+5,105);
    arm(CLEAN,0,0);
}
static void pair(void)
{
    seed();
    assert(V1Save(&state,&journal));
    assert(authority.generation==2 && io.cas==1 && io.verified==1 && io.reads==3);
    mount_image(0);
    assert(V1Load(&loaded,&restored));
    assert(!memcmp(&state,&loaded,sizeof(state)) && !memcmp(&journal,&restored,sizeof(journal)));
}
static void reference(const char *path,const char *expected)
{
    static const char hex[]="0123456789abcdef";
    char actual[73];
    unsigned i;
    assert(read_file(path,SNAP_BYTES,0));
    for (i=0;i<36;i++) {
        unsigned n=page[SHA_OFFSET+i];
        actual[2*i]=hex[n>>4]; actual[2*i+1]=hex[n&15U];
    }
    actual[72]=0;
    assert(!strcmp(actual,expected));
    printf("INDEPENDENT %s SHA256+CRC32LE %s\n",path,actual);
}
static void locked(void)
{
    mount_image(0);
    assert(!V1Load(&loaded,&restored) && A3State_Error() && !R2_Check());
    assert(!V1Save(&state,&journal) && !io.writes && !io.cas);
}
static void inject(const char *name,const uint8_t *data,UINT len)
{
    FIL f;
    UINT n;
    assert(f_open(&f,name,FA_WRITE|FA_CREATE_ALWAYS)==FR_OK);
    if (len) assert(f_write(&f,data,len,&n)==FR_OK && n==len);
    assert(f_sync(&f)==FR_OK && f_close(&f)==FR_OK);
}
static void old_page(int rc1)
{
    uint8_t b[512]={0};
    A3State s;
    A3State_Default(&s,427);
    memcpy(b,rc1 ? "A3S2" : "A3S1",4);
    memcpy(b+4,LAB_ID,sizeof(LAB_ID));
    memcpy(b+32,&s,sizeof(s));
    if (rc1) memset(b+140,0x55,16);
    A3_Put32(b+508,crc(b,508));
    inject(rc1 ? ROOT_STATE "SC000002.BIN" : ROOT_STATE "SC000001.BIN",b,sizeof(b));
}
static void probe(const char *what,int expected,int new_ok)
{
    unsigned writes;
    mount_image(0);
    assert(V1Load(&loaded,&restored)==new_ok);
    assert(!io.writes);
    printf("MATRIX %-31s next=%s ",what,new_ok ? "OK  " : "LOCK");
    writes=io.writes;
    assert(legacy_probe(1)==expected);
    if (!expected) assert(io.writes==writes);
}
static void matrix(void)
{
    uint8_t marker[1024];
    pair(); probe("fresh A3S3",0,1);
    pair(); old_page(0); probe("plus valid A3S1",0,0);
    pair(); old_page(0); old_page(1); probe("plus A3S1 and A3S2",0,0);
    pair(); assert(read_file(SECOND_PAGE,SNAP_BYTES,0));
    inject(SECOND_PAGE,page,SNAP_BYTES-1); probe("latest NS truncated",0,0);
    pair(); assert(read_file(SECOND_PAGE,SNAP_BYTES,0));
    page[900]^=0x80; inject(SECOND_PAGE,page,SNAP_BYTES); probe("latest NS torn",0,0);
    pair(); inject(SECOND_PAGE,NULL,0); probe("empty latest NS",0,0);
    pair(); assert(f_unlink(SECOND_PAGE)==FR_OK); probe("latest NS missing",0,0);
    pair(); old_page(0); assert(read_file(MARK_A,sizeof(marker),0));
    memcpy(marker,page,sizeof(marker)); marker[560]^=1;
    inject(MARK_A,marker,sizeof(marker)); probe("old S1 + torn last SC sector",0,0);
    pair(); old_page(0); inject(MARK_A,marker,77); probe("old S1 + 77 B highest SC",0,0);
    pair(); old_page(0); inject(MARK_A,NULL,0); probe("old S1 + empty highest SC",0,0);
    pair(); old_page(0); assert(f_unlink(MARK_A)==FR_OK); probe("old S1 + missing SC999999",0,0);
    pair(); old_page(0); assert(f_unlink(MARK_B)==FR_OK); probe("old S1 + missing SC999998",0,0);
    pair(); assert(f_unlink(MARK_A)==FR_OK && f_unlink(MARK_B)==FR_OK);
    probe("LIMIT both SC missing",1,0);
    pair(); old_page(0); assert(f_unlink(MARK_A)==FR_OK && f_unlink(MARK_B)==FR_OK);
    probe("LIMIT both lost + S1",1,0);
    pair(); old_page(0); old_page(1); assert(f_unlink(MARK_A)==FR_OK && f_unlink(MARK_B)==FR_OK);
#ifdef LEGACY_R1
    probe("LIMIT both lost + S1 + S2",0,0);
#else
    probe("LIMIT both lost + S1 + S2",1,0);
#endif
    pair(); old_page(0); inject(MARK_A,NULL,0); inject(MARK_B,NULL,0);
#ifdef LEGACY_R1
    probe("LIMIT both empty + S1",1,0);
#else
    probe("LIMIT both empty + S1",0,0);
#endif
    blank(); assert(f_mkdir(STATE_DIR)==FR_OK); old_page(0);
    assert(!R2_Create(&state,&journal));
    probe("LIMIT migration before guard",1,0);
    blank(); assert(f_mkdir(STATE_DIR)==FR_OK); old_page(0);
    assert(guard(DENY_A,journal.epoch,1));
    probe("migration after first guard",0,0);
}

static void checks(void)
{
    static const uint8_t abc[32]={
        0xba,0x78,0x16,0xbf,0x8f,0x01,0xcf,0xea,0x41,0x41,0x40,0xde,0x5d,0xae,0x22,0x23,
        0xb0,0x03,0x61,0xa3,0x96,0x17,0x7a,0x9c,0xb4,0x10,0xff,0x61,0xf2,0x00,0x15,0xad};
    uint8_t digest[32];
    R2_Sha256("abc",3,digest); assert(!memcmp(abc,digest,32));
    blank();
    assert(!V1Load(&loaded,&restored) && !io.writes && !io.cas);
    assert(!V1Save(&state,&journal) && !io.writes);
    R2_SetAnchor(NULL,NULL);
    assert(!R2_Create(&state,&journal) && !io.writes);
    R2_SetAnchor(anchor_read,anchor_cas);
    station="other";
    assert(!R2_Create(&state,&journal) && !io.writes);
    station=LAB_ID;
    memset(journal.epoch,0,16);
    assert(!R2_Create(&state,&journal) && !io.writes);
    blank(); inject("0:/EXIST.BIN",NULL,0);
    assert(!R2_Create(&state,&journal));
    pair(); authority=empty_anchor; assert(!R2_Create(&state,&journal));
    pair(); assert(!A3State_Save(&state) && !V1Save(&state,&journal));
    assert(!A3State_Load(&state) && !io.writes);
    pair(); assert(!V1GroupError() && !R2_Check() && !V1Save(&state,&journal));
    pair(); assert(!V1AdmissionError() && !R2_Check() && !V1Save(&state,&journal));
    pair(); ++state.uploaded; ++state.cfg.version;
    state.cfg.sample_s=90;
    state.jobs[0].id=state.nextId++;
    state.jobs[0].count=4; state.queued=1;
    assert(V1Save(&state,&journal)); mount_image(0);
    assert(V1Load(&loaded,&restored) && loaded.uploaded==91 && loaded.queued==1 &&
           loaded.cfg.sample_s==90 && !memcmp(&journal,&restored,sizeof(journal)));
    puts("VALID SHA256 abc; blank load, absent anchor, wrong station, zero epoch, nonempty volume, reenrollment, legacy bypass, group/admission lock refused; config+photo+cursor retain permit");
}
static void tamper(void)
{
    static BYTE backup[sizeof(image)];
    R2Anchor first,second;
    unsigned i;
    for (i=0;i<9;++i) {
        pair();
        switch(i) {
        case 0: journal.epoch[0]^=1; break;
        case 1: --journal.recent[0].id; break;
        case 2: --journal.highest_n; break;
        case 3: --state.nextId; break;
        case 4: --state.uploaded; break;
        case 5: --state.cfg.version; break;
        case 6: ++state.cfg.sample_s; break;
        case 7: journal.unconfirmed=2; break;
        case 8: journal.permit.phase=R2_WAIT; break;
        }
        assert(!V1Save(&state,&journal) && !io.writes && !io.cas && !R2_Check());
    }
    for (i=0;i<7;++i) {
        pair();
        switch (i) {
        case 0: --authority.generation; break;
        case 1: ++authority.generation; break;
        case 2: authority.epoch[0]^=1; break;
        case 3: ++authority.high; break;
        case 4: ++authority.highest_n; break;
        case 5: authority.digest[31]^=1; break;
        case 6: authority=empty_anchor; break;
        }
        assert(!R2_Check()); locked();
    }
    pair(); unavailable=1;
    assert(!V1Load(&loaded,&restored) && !V1Save(&state,&journal) && !io.writes);
    pair(); station="other";
    assert(!V1Load(&loaded,&restored) && !V1Save(&state,&journal) && !io.writes);
    pair(); assert(read_file(FIRST_PAGE,SNAP_BYTES,0));
    page[150]^=0x08; inject(FIRST_PAGE,page,SNAP_BYTES); locked();
    pair(); assert(f_unlink(FIRST_PAGE)==FR_OK); locked();
    pair(); assert(read_file(SECOND_PAGE,SNAP_BYTES,0));
    page[SHA_OFFSET-1]^=1;
    A3_Put32(page+CRC_OFFSET,crc(page,CRC_OFFSET));
    inject(SECOND_PAGE,page,SNAP_BYTES); locked();
    assert(!strcmp(A3State_Error(),"STATE DIGEST"));
    pair(); assert(read_file(SECOND_PAGE,SNAP_BYTES,0));
    page[76]^=1; /* parent digest changed even if a bad authority follows it */
    R2_Sha256(page,SHA_OFFSET,page+SHA_OFFSET);
    memcpy(authority.digest,page+SHA_OFFSET,32);
    A3_Put32(page+CRC_OFFSET,crc(page,CRC_OFFSET));
    inject(SECOND_PAGE,page,SNAP_BYTES); locked();
    assert(!strcmp(A3State_Error(),"STATE CHAIN"));
    pair(); assert(read_file(SECOND_PAGE,SNAP_BYTES,0));
    page[BODY_OFFSET+offsetof(A3State,uploaded)]^=1;
    page[116]^=1;
    R2_Sha256(page,SHA_OFFSET,page+SHA_OFFSET);
    A3_Put32(page+CRC_OFFSET,crc(page,CRC_OFFSET));
    inject(SECOND_PAGE,page,SNAP_BYTES); locked();
    assert(!strcmp(A3State_Error(),"ANCHOR CHANGED"));
    seed(); first=authority; memcpy(backup,image,sizeof(backup));
    assert(V1Save(&state,&journal)); second=authority;
    authority=first; locked(); /* intact newer page, old authority */
    authority=second; memcpy(image,backup,sizeof(backup)); locked();
    authority=first; mount_image(0);
    assert(V1Load(&loaded,&restored) && loaded.nextId==459 && !restored.permit.phase);
    puts("TAMPER 9 transitions, 7 anchor mismatches, unavailable trust, wrong station, missing/damaged history, CRC-only repair, wrong parent with new digest, same-gen fork, newer orphan, whole-volume rollback: LOCK");
    puts("LIMIT joint volume + independent authority rollback indistinguishable; no cloned-volume proof");
}
static void faults(void)
{
    int k;
    for (k=CREATE_FAIL;k<=TORN_LAST;++k) {
        int ok;
        seed();
        arm((enum Fault)k,0,0);
        assert(!V1Save(&state,&journal) && io.hit==1 && A3State_Error());
        assert(!R2_Check() && !V1Save(&state,&journal));
        printf("FAULT %-16s cas=%u generation=%lu",labels[k],io.cas,(unsigned long)authority.generation);
        mount_image(0);
        ok=V1Load(&loaded,&restored);
        if (ok) {
            if (authority.generation==1) assert(!restored.permit.phase && loaded.nextId==459);
            else assert(authority.generation==2 && restored.permit.n==464 && loaded.nextId==460);
        }
        if (k==LOST_REPLY || k==READBACK_FAIL) assert(ok && authority.generation==2);
        else if (k==CREATE_FAIL) assert(ok && authority.generation==1);
        else assert(!ok && authority.generation==1);
        printf(" remount=%s\n",ok ? (authority.generation==1 ? "OLD" : "NEW") : "LOCK");
    }
}
static void cuts(int enroll)
{
    unsigned limit=0,stop,writes=0,syncs=0,opens=0,closes=0,reads=0,events=0;
    unsigned blocked=0,old=0,latest=0,unsafe=0;
    for (stop=0;stop<=limit;++stop) {
        if (enroll) blank(); else seed();
        arm(CLEAN,1,stop);
        if (!setjmp(cut)) {
            assert(enroll ? R2_Create(&state,&journal) : V1Save(&state,&journal));
            assert(!stop);
            limit=io.edges; writes=io.writes; syncs=io.syncs; opens=io.opens;
            closes=io.closes; reads=io.reads; events=io.events;
            assert(limit==writes+syncs+opens+closes+reads+events && events==3);
        } else {
            int ok,legacy,visible;
            FILINFO info;
            mount_image(0);
            ok=V1Load(&loaded,&restored);
            if (!ok) { ++blocked; assert(!V1Save(&state,&journal)); }
            else if (authority.generation==(enroll ? 1U : 2U)) {
                ++latest;
                assert(!memcmp(&loaded,&state,sizeof(state)) && !memcmp(&restored,&journal,sizeof(journal)));
            } else {
                ++old;
                assert(!enroll && authority.generation==1 && !restored.permit.phase && loaded.nextId==459);
            }
            visible=f_stat(MARK_A,&info)==FR_OK || f_stat(MARK_B,&info)==FR_OK;
            legacy=legacy_probe(0);
            if (legacy) { ++unsafe; assert(enroll && !ok && !authority.generation && !visible); }
        }
    }
    assert(latest && blocked && old+blocked+latest==limit && (enroll ? unsafe>0 : unsafe==0));
    printf("CUT %s edges=%u (FATwrites=%u sync=%u opens=%u closes=%u sector-verifies=%u anchor=%u) old=%u LOCK=%u published=%u legacy-writable=%u\n",
           enroll ? "enroll" : "commit",limit,writes,syncs,opens,closes,reads,events,old,blocked,latest,unsafe);
}
int main(int argc,char **argv)
{
    setvbuf(stdout,NULL,_IONBF,0);
#ifdef LEGACY_R1
    puts("OFFLINE r1 reader Src/a3_state.c + Src/a3_app.c, simulated local locate");
#else
    puts("OFFLINE rc1 reader R2/store_v1.c + R2/control_v1.c, simulated remote L 105");
#endif
    printf("ws_dev_demo RAM FAT32 only; new A3S3=%u state=%u journal=%u anchor=%u SHA@%u CRC@%u; isolated business hooks\n",
           SNAP_BYTES,(unsigned)sizeof(state),(unsigned)sizeof(journal),(unsigned)sizeof(authority),
           SHA_OFFSET,CRC_OFFSET);
    assert(argc==3);
    pair(); reference(FIRST_PAGE,argv[1]); reference(SECOND_PAGE,argv[2]);
    checks(); matrix(); tamper(); faults(); cuts(0); cuts(1);
    assert(f_mount(NULL,"0:",0)==FR_OK);
    puts("PASS RAM evidence only. Unsafe old mounts above require strict volume/firmware isolation. No card, real anchor, migration, actuator or power-fail guarantee.");
    return 0;
}

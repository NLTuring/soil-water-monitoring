/* Offline, length-prefixed fixtures only. The public station uses a RAM disk,
 * the real A3S2 journal, W3P1 index, source records and photo state machine. */
#include <stdint.h>
#include <assert.h>
#include <fcntl.h>
#include <io.h>
static int peer_frame(uint32_t *bytes) { (void)bytes;assert(0);return 0; }
#define main control_fixture_main
#define disk_write ram_write
#define A2Store_Count fixture_count
#define A3Station_CanSeal fixture_can_seal
#include "control_host.c"
#undef A3Station_CanSeal
#undef A2Store_Count
#undef disk_write
#undef main
#include "media_v1.h"
#include "photo_rx.h"

static uint32_t pending_soil, remaining_ms=2001;
uint32_t A2Store_Count(void) { return pending_soil; }
int A3Station_CanSeal(void) { return can_io && remaining_ms>2000U && remaining_ms<0x80000000U; }

static int reject_state;
DRESULT disk_write(BYTE drive,const BYTE *buf,DWORD sector,UINT count)
{
    if (reject_state && count && !memcmp(buf,"A3S2",4)) return RES_ERROR;
    return ram_write(drive,buf,sector,count);
}

typedef struct { unsigned size; char data[1025]; } Body;
static Body init[4],tail[4],done[4],handshake[32][2],progress[109],verifying;
static uint8_t jpeg[110204],epoch[16],digest[32];
static const char alias[]="0123456789abcdef0123456789abcdef";
static A3PhotoV1Request q;
static unsigned connection;

static unsigned read_item(void *data,unsigned limit)
{
    uint32_t size;
    assert(fread(&size,4,1,stdin)==1 && size<=limit);
    assert(fread(data,1,size,stdin)==size);
    return size;
}
static void read_body(Body *b)
{
    b->size=read_item(b->data,sizeof(b->data)-1U);
    b->data[b->size]=0;
}
static const A3PhotoV1Response *parse(const Body *b,unsigned status,unsigned stride)
{
    unsigned i,n;
    assert(stride && V1Receipt_Begin(q.ticket,status,b->size));
    for (i=0;i<b->size;i+=n) {
        n=b->size-i<stride ? b->size-i : stride;
        assert(V1Receipt_Feed(q.ticket,b->data+i,n));
    }
    return V1Receipt_End(&q);
}
static void boundaries(unsigned which)
{
    static const unsigned lens[]={11,19,23,64}, sizes[]={453,483,487,528};
    char station[65]="ws_dev_";
    unsigned i,n=done[which].size;
    const char *body=done[which].data;
    const A3PhotoV1Response *a;
    Body padded=done[which];
    assert(n==sizes[which]);
    if (!which) strcpy_s(station,sizeof(station),"ws_dev_demo");
    else memset(station+7,'x',lens[which]-7);
    memset(&q,0,sizeof(q));
    q.device_id=station; q.media_epoch=epoch; q.sha256=digest; q.chunk_bytes=A3PV_BLOCK;
    q.ticket=41; q.photo.bytes=sizeof(jpeg); q.photo.crc=0x9173062cU;
    q.photo.id=which ? UINT32_MAX : 91; q.photo.group=which ? UINT32_MAX : 502;
    q.photo.utc=which ? UINT32_MAX : 1797341476U; q.photo.slot=which ? 3 : 0;
    q.source="remote";q.command_id=which ? UINT32_MAX : 107;q.group_count=4;
    q.op=A3PV_INIT;
    a=parse(&init[which],200,1);assert(a && a->state==A3PV_UPLOADING && !a->receipt);
    a=parse(&done[which],200,1);assert(a && a->state==A3PV_DONE && a->receipt);
    q.op=A3PV_CHUNK;q.upload_id=alias;
    a=parse(&tail[which],200,17);assert(a && a->state==A3PV_RECEIVED && !a->receipt);
    assert(!parse(&done[which],200,17));
    q.op=A3PV_STATUS;assert(parse(&done[which],200,63));
    q.op=A3PV_COMPLETE;assert(!parse(&done[which],202,11));
    for (i=1;i<n;++i) {
        assert(V1Receipt_Begin(q.ticket,200,n));
        assert(V1Receipt_Feed(q.ticket,body,i) && V1Receipt_Feed(q.ticket,body+i,n-i));
        a=V1Receipt_End(&q);assert(a && a->receipt && a->receipt->photo_id==q.photo.id);
        assert(!V1Receipt_End(&q));
        /* Early EOF and a falsely short announced length must both fail. */
        assert(V1Receipt_Begin(q.ticket,200,n) && V1Receipt_Feed(q.ticket,body,i));
        assert(!V1Receipt_End(&q));
        assert(V1Receipt_Begin(q.ticket,200,i) && V1Receipt_Feed(q.ticket,body,i));
        assert(!V1Receipt_End(&q));
    }
    memset(padded.data+n,' ',A3_RECEIPT_BYTES-n);padded.size=A3_RECEIPT_BYTES;
    assert(parse(&padded,200,17));
    assert(!V1Receipt_Begin(q.ticket,200,A3_RECEIPT_BYTES+1U));
    assert(!V1Receipt_Begin(q.ticket,200,UINT32_MAX) && !V1Receipt_Begin(q.ticket,200,0));
    assert(!V1Receipt_Begin(q.ticket,503,n));
    assert(V1Receipt_Begin(q.ticket,200,n));
    assert(!V1Receipt_Feed(q.ticket+1,body,n) && V1Receipt_Feed(q.ticket,body,n));
    assert(!V1Receipt_Feed(q.ticket,body,1) && !V1Receipt_End(&q));
    printf("PASS station %u: init %u, tail %u, complete %u, %u split points, %u rejected prefixes, cap %u/+1\n",
           lens[which],init[which].size,tail[which].size,n,n-1U,2U*(n-1U),A3_RECEIPT_BYTES);
}

static void connect_lab(int fresh)
{
    unsigned i;
    assert(connection<32);
    salts=1+connection;A3Link_Start(++session);
    for (i=0;i<2;++i) {
        tick+=701;assert(A3Link_Next(tick));A3Link_Sent(tick);
        A3Link_Input(handshake[connection][i].data);
    }
    ++connection;
    assert(V1Media_ControlReady());
    if (fresh) salts=97; /* media epoch 80..8f, independent of state and link */
    assert(V1Media_Enable(fresh));
}
static void mount_lab(int fresh)
{
    A3_Mount(0);attach_image(fresh ? FRESH_32 : REMOUNT);
    A3_Init(++boot);A3_Mount(1);assert(A3_Writable());
    connect_lab(fresh);
}
static void add_photo(uint32_t id)
{
    A3Photo p={502,0,1797341476U,sizeof(jpeg),0x9173062cU,91};
    FIL fp;UINT wrote;char path[32];
    if (id==90) { p.id=90;p.group=501; }
    A3Cam_Path(&p,path);
    assert(f_open(&fp,path,FA_WRITE|FA_CREATE_NEW)==FR_OK);
    assert(f_write(&fp,jpeg,sizeof(jpeg),&wrote)==FR_OK && wrote==sizeof(jpeg));
    assert(f_sync(&fp)==FR_OK && f_close(&fp)==FR_OK && index_file(&p,1)==1);
}
static void prepare(int keep_segment)
{
    mount_lab(1);add_photo(90);add_photo(91);
    assert(V1Media_RecordGroup(502,4,107,0) && A3_Uploaded(90));
    if (keep_segment) connect_lab(0); else mount_lab(0);
    assert(A3_Current()->uploaded==90);
}
static void request(A3PhotoV1Op op)
{
    int rc;unsigned n=0;
    /* Advance past the capped STATUS backoff, not 33 s per JPEG block. */
    tick+=op==A3PV_STATUS ? 33000U : 1U;
    do {assert(++n<120);++tick;rc=V1Media_Next(&q);} while (!rc);
    assert(rc==1 && q.op==op && q.photo.id==91 && !memcmp(q.sha256,digest,32));
    assert(!memcmp(q.media_epoch,epoch,16) && A3_Current()->uploaded==90);
    if (op!=A3PV_CHUNK) assert(q.command_id==107 && q.group_count==4 && !strcmp(q.source,"remote"));
}
static void transfer(void)
{
    const A3PhotoV1Response *a;
    Body b;unsigned i,errors=0;
    const char *sources[]={"remote","local","scheduled","unknown"};
    prepare(0);request(A3PV_INIT);
    a=parse(&init[0],200,17);assert(a && V1Media_Reply(q.ticket,a)==0);
    for (i=0;i<110;++i) {
        request(A3PV_CHUNK);assert(q.offset==1008U*i && !memcmp(q.data,jpeg+q.offset,q.length));
        if (i==109) assert(q.length==332 && !parse(&done[0],200,1));
        a=parse(i==109 ? &tail[0] : &progress[i],200,17);
        assert(a && V1Media_Reply(q.ticket,a)==0 && A3_Current()->uploaded==90);
    }
    request(A3PV_COMPLETE);assert(!parse(&verifying,200,17));
    a=parse(&verifying,202,17);assert(a && !a->receipt && V1Media_Reply(q.ticket,a)==0);
    request(A3PV_STATUS);read_body(&b);assert(parse(&b,200,1)); /* reordered */
    for (i=0;i<4;++i) {
        A3PhotoV1Request original=q;
        read_body(&b);q.source=sources[i];q.command_id=i ? 0 : 107;
        q.group_count=i==3 ? 0 : 4;if(i) q.photo.utc=0;
        assert(parse(&b,200,1));q=original;
    }
    for (;;) {
        read_body(&b);if (!b.size) break;
        a=parse(&b,200,17);assert(!a && !V1Media_Reply(q.ticket,a));++errors;
        request(A3PV_STATUS);
    }
    assert(errors==58);
    for (i=0;i<3;++i) {
        unsigned cut=i==0 ? 162 : i==1 ? 256 : done[0].size-1;
        assert(V1Receipt_Begin(q.ticket,200,done[0].size));
        assert(V1Receipt_Feed(q.ticket,done[0].data,cut));
        a=V1Receipt_End(&q);assert(!a && !V1Media_Reply(q.ticket,a));request(A3PV_STATUS);
    }
    printf("PASS 110 public JPEG blocks, received/202 no commit, 4 origins, reordered keys, %u malformed or mismatched + 3 cut bodies -> STATUS, cursor 90\n",errors);
    a=parse(&done[0],200,1);assert(a);
    can_io=0;assert(V1Media_Reply(q.ticket,a)==2 && A3_Current()->uploaded==90);can_io=1;
    assert(V1Media_Reply(q.ticket+1,a)==0 && A3_Current()->uploaded==90);
    assert(V1Media_Reply(q.ticket,a)==1 && A3_Current()->uploaded==91);
    assert(V1Media_Reply(q.ticket,a)==0);
    mount_lab(0);assert(A3_Current()->uploaded==91 && !V1Media_Next(&q));
    puts("PASS old ticket ignored, sample guard deferred, valid STATUS saves 90 -> 91 exactly once, A3S2 remount 91");
}
static void direct_complete(void)
{
    const A3PhotoV1Response *a;
    prepare(0);request(A3PV_INIT);
    /* INIT may find an existing fully received prefix. */
    a=parse(&tail[0],200,13);assert(a && !a->receipt && !V1Media_Reply(q.ticket,a));
    request(A3PV_COMPLETE);a=parse(&done[0],200,31);assert(a);
    assert(V1Media_Reply(q.ticket,a)==1 && A3_Current()->uploaded==91);
    mount_lab(0);assert(A3_Current()->uploaded==91);
    puts("PASS received prefix via INIT, explicit COMPLETE saves 91, remount 91");
}
static void failed_save(int sync,int keep_segment)
{
    const A3PhotoV1Response *a;
    prepare(keep_segment);request(A3PV_INIT);
    a=parse(&done[0],200,17);assert(a);
    reject_state=!sync;fail_sync=sync;
    assert(V1Media_Reply(q.ticket,a)==-1 && !A3_Writable() && A3_Current()->uploaded==90);
    reject_state=0;fail_sync=0;
    A3_Mount(0);++boot;restart(0);
    if (!sync && !keep_segment) {
        assert(!A3_Writable() && !V1Media_Enable(0));
        puts("PASS first write rejected: RAM 90, empty newest segment locks remount");
    } else if (sync) {
        assert(A3_Writable() && A3_Current()->uploaded==91);
        puts("PASS sync failure: RAM 90 locked, A3S2 remount 91");
    } else {
        assert(A3_Writable() && A3_Current()->uploaded==90);
        connect_lab(0);request(A3PV_INIT);
        a=parse(&done[0],200,7);assert(a && V1Media_Reply(q.ticket,a)==1);
        mount_lab(0);assert(A3_Current()->uploaded==91);
        puts("PASS append rejected: RAM 90 locked, remount 90, same INIT recovers complete, remount 91");
    }
}
#include "photo_rx_cases.h"

int main(void)
{
    unsigned i;
    assert(_setmode(_fileno(stdin),_O_BINARY)!=-1);setvbuf(stdout,NULL,_IONBF,0);
    assert(read_item(jpeg,sizeof(jpeg))==sizeof(jpeg) && crc(jpeg,sizeof(jpeg))==0x9173062cU);
    assert(read_item(digest,sizeof(digest))==sizeof(digest));
    for (i=0;i<16;++i) epoch[i]=(uint8_t)(0x80+i);
    for (i=0;i<4;++i) {read_body(&init[i]);read_body(&tail[i]);read_body(&done[i]);boundaries(i);}
    for (i=0;i<32;++i) {read_body(&handshake[i][0]);read_body(&handshake[i][1]);}
    for (i=0;i<109;++i) read_body(&progress[i]);
    read_body(&verifying);transfer();direct_complete();
    failed_save(1,0);failed_save(0,0);failed_save(0,1);
    success_widths();invalid_errors();errors_on_card();segments();
    puts("PASS offline receipt fixture, no network or hardware");return 0;
}

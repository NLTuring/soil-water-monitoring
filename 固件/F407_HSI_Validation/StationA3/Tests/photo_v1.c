/* Synthetic source only. Include the core to measure its private storage. */
#include <assert.h>
#include <stdio.h>
#include "../R2/photo_v1.c"

#define LARGE 110204U
static const char station[]="ws_dev_demo", upload[]="demo-upload-0001";
static const uint8_t epoch[16]={0x60,0x61,0x62,0x63,0x64,0x65,0x66,0x67,
                                0x68,0x69,0x6a,0x6b,0x6c,0x6d,0x6e,0x6f};
static uint8_t image[A3PV_MAX_BYTES], whole[32];
static A3Photo source;
static int available, read_ok, save_ok;
static unsigned reads, scans, saves;
static uint32_t tick, cursor;
static A3PhotoV1Request req;
static A3PhotoV1Response res;
static A3PhotoV1Receipt receipt;

int A3Cam_Next(uint32_t after, A3Photo *out)
{
    ++scans;
    if (available!=1) return available;
    if (after>=source.id) return 0;
    *out=source;
    return 1;
}

int A3Cam_Read(const A3Photo *p, uint32_t offset, void *buf, unsigned count)
{
    ++reads;
    assert(p->id==source.id && count && count<=1008U && offset%1008U==0);
    assert(offset<source.bytes && count<=source.bytes-offset);
    assert(count==1008U || count==source.bytes-offset);
    if (!read_ok) return 0;
    memcpy(buf,image+offset,count);
    return 1;
}

int A3_Uploaded(uint32_t id)
{
    ++saves;
    assert(id==source.id && cursor<id);
    if (save_ok) cursor=id;
    return save_ok;
}

static void expect_hex(const uint8_t *d, const char *hex)
{
    static const char digits[]="0123456789abcdef";
    unsigned i;
    for (i=0;i<32;++i) {
        assert(hex[2*i]==digits[d[i]>>4] && hex[2*i+1]==digits[d[i]&15]);
    }
}

static void prepare(uint32_t n)
{
    unsigned i;
    A3PhotoV1_Reset();
    assert(n<=sizeof(image));
    for (i=0;i<n;++i) image[i]=(uint8_t)(i*17U+(i>>8)+43U);
    source.id=91; source.group=502; source.slot=0; source.utc=0;
    source.bytes=n; source.crc=TF_Crc32Update(UINT32_MAX,image,n)^UINT32_MAX;
    available=read_ok=save_ok=1;
    cursor=90; scans=reads=saves=0; tick=0xfffff800U;
    assert(A3PhotoV1_Enable(station,epoch));
}

static int step(void)
{
    unsigned before=reads;
    int result=A3PhotoV1_Step(++tick,cursor,&req);
    assert(reads-before<=1);
    if (result!=1) assert(!req.ticket && !req.data);
    return result;
}

static void issue(A3PhotoV1Op op)
{
    unsigned wait=150;
    int result;
    tick+=33000U;  /* pass bounded backoff, including wraparound */
    do {
        assert(wait>0);
        --wait;
        result=step();
    } while (!result);
    assert(result==1 && req.op==op && req.ticket && req.chunk_bytes==1008);
    assert(!strcmp(req.device_id,station) && !memcmp(req.media_epoch,epoch,16));
    assert(req.photo.id==91 && req.photo.group==502 && !req.photo.slot && !req.photo.utc);
    if (op==A3PV_INIT) {
        assert(!req.upload_id);
        memcpy(whole,req.sha256,32);
    } else {
        assert(!strcmp(req.upload_id,upload) && !memcmp(whole,req.sha256,32));
    }
    if (op==A3PV_CHUNK) {
        assert(req.data && req.chunk_sha256 && !memcmp(req.data,image+req.offset,req.length));
    } else assert(!req.data && !req.chunk_sha256 && !req.length);
}

static void response(A3PhotoV1State state, uint32_t next)
{
    memset(&res,0,sizeof(res));
    res.upload_id=upload;
    res.state=state;
    res.next_offset=next;
    if (req.op==A3PV_INIT) res.chunk_bytes=1008;
    if (req.op==A3PV_STATUS || state==A3PV_DONE) res.bytes=source.bytes;
    if (state==A3PV_DONE) {
        receipt.device_id=station; receipt.media_epoch=epoch; receipt.sha256=whole;
        receipt.photo_id=91; receipt.group=502; receipt.slot=0; receipt.crc32=req.photo.crc;
        res.receipt=&receipt;
    }
}

static void reply(int expected)
{
    assert(A3PhotoV1_Reply(++tick,req.ticket,&res)==expected);
    assert(cursor==(expected==1 ? 91U : 90U));
}

static void lost(void)
{
    assert(A3PhotoV1_Reply(++tick,req.ticket,NULL)==0 && cursor==90);
}

static void vector(const char *s, uint32_t crc, const char *hex)
{
    prepare((uint32_t)strlen(s));
    memcpy(image,s,source.bytes);
    source.crc=crc;
    issue(A3PV_INIT);
    expect_hex(req.sha256,hex);
    response(A3PV_UPLOADING,0); reply(0);
    issue(A3PV_CHUNK);
    expect_hex(req.chunk_sha256,hex);
    assert(req.length==source.bytes);
}

static void big_transfer(void)
{
    uint32_t pos=0, ticket;
    unsigned count=0;
    prepare(LARGE);
    assert(source.crc==0xe166206fU);
    issue(A3PV_INIT);
    assert(reads==110);
    /* Independent hashlib reference for the deterministic pattern in prepare. */
    expect_hex(req.sha256,"b1d84bde2ee10fe6982e948da05a56a8c7e73098fe2d5754f1ec0647267ee505");
    response(A3PV_UPLOADING,0); reply(0);
    while (pos<LARGE) {
        issue(A3PV_CHUNK);
        assert(req.offset==pos && req.length==(pos==109872U ? 332U : 1008U));
        if (!pos) expect_hex(req.chunk_sha256,"ddc69291da1911d9fcfe9b29d938a5e1c5c3fb988a9eb439218081504b44db1f");
        if (pos==30240U) expect_hex(req.chunk_sha256,"627b59895f95ca4c4ee9aaee291cc41040616876e63582f1ec37aeb3950fa2e5");
        if (pos==109872U) expect_hex(req.chunk_sha256,"287f4a1f4c28ad3dc6adf7320552b7786f523e6ea69ad0e13eb6ac7cbed2f989");
        ++count;
        pos+=req.length;
        response(pos==LARGE ? A3PV_RECEIVED : A3PV_UPLOADING,pos); reply(0);
    }
    assert(count==110 && reads==220 && !saves);
    issue(A3PV_COMPLETE); ticket=req.ticket; lost();
    issue(A3PV_STATUS);
    response(A3PV_DONE,LARGE);
    assert(!A3PhotoV1_Reply(tick,ticket,&res) && !saves);
    response(A3PV_VERIFYING,LARGE); reply(0);
    assert(!strcmp(A3PhotoV1_Status(),"VERIFYING") && !step());
    issue(A3PV_STATUS); response(A3PV_DONE,LARGE); reply(1);
    assert(!A3PhotoV1_Reply(tick,req.ticket,&res) && !step());
    assert(reads==220 && saves==1 && cursor==91);
}

static void recovery(void)
{
    uint32_t old;
    prepare(LARGE);
    issue(A3PV_INIT); lost();
    issue(A3PV_INIT); response(A3PV_UPLOADING,30240); reply(0);
    issue(A3PV_CHUNK); assert(req.offset==30240); lost();
    issue(A3PV_STATUS); response(A3PV_UPLOADING,30240); reply(0);
    issue(A3PV_CHUNK); assert(req.offset==30240); old=req.ticket;
    assert(!step()); tick+=30000; assert(step()==-1);
    issue(A3PV_STATUS); response(A3PV_UPLOADING,31248); reply(0);
    issue(A3PV_CHUNK); assert(req.offset==31248);
    assert(!A3PhotoV1_Reply(tick,old,&res));
    response(A3PV_EXPIRED,0); reply(-1);
    issue(A3PV_INIT); response(A3PV_RECEIVED,LARGE); reply(0);
    issue(A3PV_COMPLETE); response(A3PV_VERIFYING,LARGE); reply(0);
    issue(A3PV_STATUS); lost();
    issue(A3PV_STATUS); old=req.ticket;
    A3PhotoV1_Reset(); assert(!step());
    assert(A3PhotoV1_Enable(station,epoch));
    issue(A3PV_INIT); response(A3PV_DONE,LARGE);
    assert(!A3PhotoV1_Reply(tick,old,&res) && !saves);
    reply(1); assert(saves==1);
}

static void tail_and_commit(void)
{
    uint32_t old;
    prepare(1009);
    issue(A3PV_INIT); response(A3PV_UPLOADING,1008); reply(0);
    issue(A3PV_CHUNK); assert(req.length==1); old=req.ticket; lost();
    issue(A3PV_STATUS); response(A3PV_RECEIVED,1009); reply(0);
    assert(!saves);
    issue(A3PV_COMPLETE); response(A3PV_DONE,1009);
    assert(!A3PhotoV1_Reply(tick,old,&res) && !saves);
    reply(1); assert(saves==1 && reads==3);
    /* Another original may be selected only after the stored cursor changes. */
    source.id=92;
    assert(!step() && !step() && !step() && step()==1);
    assert(req.op==A3PV_INIT && req.photo.id==92 && !req.upload_id);
    A3PhotoV1_Reset();
    assert(!A3PhotoV1_Reply(tick,req.ticket,&res) && saves==1);
}

static void invalid_progress(void)
{
    prepare(3025);
    issue(A3PV_INIT); response(A3PV_UPLOADING,1); reply(-1);
    issue(A3PV_INIT); response(A3PV_UPLOADING,4032); reply(-1);
    issue(A3PV_INIT); response(A3PV_UPLOADING,0); res.chunk_bytes=1024; reply(-1);
    issue(A3PV_INIT); response(A3PV_UPLOADING,0); reply(0);
    issue(A3PV_CHUNK); response(A3PV_UPLOADING,2016); reply(-1);
    issue(A3PV_STATUS); response(A3PV_UPLOADING,2016); reply(-1);
    issue(A3PV_STATUS); response(A3PV_UPLOADING,1008); res.bytes=0; reply(-1);
    issue(A3PV_STATUS); response(A3PV_RECEIVED,1008); reply(-1);
    issue(A3PV_STATUS); response(A3PV_UPLOADING,1008); reply(0);
    issue(A3PV_CHUNK); assert(req.offset==1008);
    response(A3PV_UPLOADING,2016); res.upload_id="other"; reply(-1);
    issue(A3PV_STATUS); response(A3PV_UPLOADING,0); reply(-1);
    issue(A3PV_STATUS); response(A3PV_CONFLICT,0); reply(-1);
    assert(step()==-1 && !saves);
}

static void final_checks(void)
{
    uint8_t bad[32]={0};
    int i;
    prepare(2016);
    issue(A3PV_INIT); response(A3PV_UPLOADING,1008); reply(0);
    issue(A3PV_CHUNK); assert(req.length==1008);
    response(A3PV_UPLOADING,2016); reply(0);
    issue(A3PV_COMPLETE); response(A3PV_RECEIVED,2016); reply(0);
    for (i=0;i<13;++i) {
        issue(A3PV_STATUS); response(A3PV_DONE,2016);
        switch (i) {
        case 0: res.receipt=NULL; break;
        case 1: receipt.media_epoch=NULL; break;
        case 2: receipt.media_epoch=bad; break;
        case 3: receipt.device_id="other"; break;
        case 4: receipt.photo_id++; break;
        case 5: receipt.group++; break;
        case 6: receipt.slot++; break;
        case 7: res.bytes--; break;
        case 8: receipt.sha256=bad; break;
        case 9: receipt.crc32++; break;
        case 10: res.next_offset--; break;
        case 11: res.upload_id="wrong"; break;
        case 12: receipt.sha256=NULL; break;
        }
        reply(-1);
        assert(!saves);
    }
    issue(A3PV_STATUS); response(A3PV_DONE,2016); available=-1; reply(-1);
    available=1; ++source.utc;
    issue(A3PV_STATUS); response(A3PV_DONE,2016); reply(-1); assert(!saves);
    --source.utc; save_ok=0;
    issue(A3PV_STATUS); response(A3PV_DONE,2016); reply(-1); assert(saves==1);
    save_ok=1;
    issue(A3PV_STATUS); response(A3PV_DONE,2016); reply(1); assert(saves==2);
}

static void local_faults(void)
{
    static const uint8_t empty[16]={0};
    assert(!step() && !scans && !reads);
    assert(!A3PhotoV1_Enable(station,empty) && !A3PhotoV1_Enable(station,NULL));
    assert(!A3PhotoV1_Enable(NULL,epoch) && !step() && !scans);
    prepare(1009);
    available=-1; assert(step()==-1 && !reads);
    available=0; tick+=4000; assert(!step() && !reads);
    available=1; source.bytes=A3PV_MAX_BYTES+1; tick+=4000; assert(step()==-1 && !reads);
    source.bytes=1009; source.crc^=1U; tick+=4000;
    assert(!step() && !step() && step()==-1 && !strcmp(A3PhotoV1_Status(),"CRC ERR"));
    prepare(A3PV_MAX_BYTES);
    read_ok=0; assert(!step() && step()==-1);
    read_ok=1; issue(A3PV_INIT);
    response(A3PV_UPLOADING,109872); reply(0);
    image[110527]^=1; assert(step()==-1 && !strcmp(A3PhotoV1_Status(),"CHANGED"));
    image[110527]^=1; issue(A3PV_CHUNK); assert(req.length==656); lost();
    issue(A3PV_STATUS); response(A3PV_UPLOADING,109872); reply(0);
    image[109872]^=1; assert(step()==-1 && !saves);
    ++cursor; assert(step()==-1 && !strcmp(A3PhotoV1_Status(),"OFF"));
}

int main(void)
{
    local_faults();
    vector("abc",0x352441c2U,"ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
    vector("123456789",0xcbf43926U,"15e2b0d3c33891ebb0f1ef609ec419420c20e320ce94c65fbc8c3312448eb225");
    vector("abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",0x171a3f5fU,
           "248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1");
    big_transfer();
    recovery();
    tail_and_commit();
    invalid_progress();
    final_checks();
    printf("PASS A3-Photo rc1: SHA256/CRC32 vectors, 110204 B (110 chunks, tail 332), max 110528 B, "
           "resume/loss/timeout/offsets/receipts/index/save\n");
    printf("Host core static writable sizes: state=%zu data=%zu hashes=%zu ticket=%zu total=%zu B; request=%zu B\n",
           sizeof(tx),sizeof(data_block),sizeof(hashes),sizeof(serial),
           sizeof(tx)+sizeof(data_block)+sizeof(hashes)+sizeof(serial),sizeof(req));
    return 0;
}

#include "photo_v1.h"
#include "a3_link.h"
#include "tf_logic.h"
#include <string.h>

/* FIPS 180-4 SHA-256. All inputs are bounded by A3PV_MAX_BYTES, so the
 * high 32 bits of the encoded bit count are always zero. */
typedef struct { uint32_t h[8], bytes; uint8_t block[64]; } Sha;

static uint32_t ror32(uint32_t x, unsigned n)
{
    return (x >> n) | (x << (32U - n));
}

static void transform(Sha *s)
{
    static const uint32_t k[64] = {
        0x428a2f98U,0x71374491U,0xb5c0fbcfU,0xe9b5dba5U,0x3956c25bU,0x59f111f1U,0x923f82a4U,0xab1c5ed5U,
        0xd807aa98U,0x12835b01U,0x243185beU,0x550c7dc3U,0x72be5d74U,0x80deb1feU,0x9bdc06a7U,0xc19bf174U,
        0xe49b69c1U,0xefbe4786U,0x0fc19dc6U,0x240ca1ccU,0x2de92c6fU,0x4a7484aaU,0x5cb0a9dcU,0x76f988daU,
        0x983e5152U,0xa831c66dU,0xb00327c8U,0xbf597fc7U,0xc6e00bf3U,0xd5a79147U,0x06ca6351U,0x14292967U,
        0x27b70a85U,0x2e1b2138U,0x4d2c6dfcU,0x53380d13U,0x650a7354U,0x766a0abbU,0x81c2c92eU,0x92722c85U,
        0xa2bfe8a1U,0xa81a664bU,0xc24b8b70U,0xc76c51a3U,0xd192e819U,0xd6990624U,0xf40e3585U,0x106aa070U,
        0x19a4c116U,0x1e376c08U,0x2748774cU,0x34b0bcb5U,0x391c0cb3U,0x4ed8aa4aU,0x5b9cca4fU,0x682e6ff3U,
        0x748f82eeU,0x78a5636fU,0x84c87814U,0x8cc70208U,0x90befffaU,0xa4506cebU,0xbef9a3f7U,0xc67178f2U
    };
    uint32_t a=s->h[0], b=s->h[1], c=s->h[2], d=s->h[3];
    uint32_t e=s->h[4], f=s->h[5], g=s->h[6], h=s->h[7];
    uint32_t w[16];
    unsigned i;
    for (i=0; i<64U; ++i) {
        unsigned j=i&15U;
        uint32_t t1,t2;
        if (i<16U) {
            const uint8_t *p=s->block+4U*i;
            w[j]=((uint32_t)p[0]<<24) | ((uint32_t)p[1]<<16) | ((uint32_t)p[2]<<8) | p[3];
        } else {
            uint32_t x=w[(i-15U)&15U], y=w[(i-2U)&15U];
            w[j]+=(ror32(x,7)^ror32(x,18)^(x>>3)) + w[(i-7U)&15U] +
                  (ror32(y,17)^ror32(y,19)^(y>>10));
        }
        t1=h+(ror32(e,6)^ror32(e,11)^ror32(e,25))+((e&f)^(~e&g))+k[i]+w[j];
        t2=(ror32(a,2)^ror32(a,13)^ror32(a,22))+((a&b)^(a&c)^(b&c));
        h=g; g=f; f=e; e=d+t1; d=c; c=b; b=a; a=t1+t2;
    }
    s->h[0]+=a; s->h[1]+=b; s->h[2]+=c; s->h[3]+=d;
    s->h[4]+=e; s->h[5]+=f; s->h[6]+=g; s->h[7]+=h;
}

static void sha_start(Sha *s)
{
    static const uint32_t iv[8]={0x6a09e667U,0xbb67ae85U,0x3c6ef372U,0xa54ff53aU,
                                 0x510e527fU,0x9b05688cU,0x1f83d9abU,0x5be0cd19U};
    memcpy(s->h,iv,sizeof(iv));
    s->bytes=0;
}

static void sha_update(Sha *s, const uint8_t *data, unsigned n)
{
    while (n) {
        unsigned used=s->bytes&63U, take=64U-used;
        if (take>n) take=n;
        memcpy(s->block+used,data,take);
        s->bytes+=take;
        if (used+take==64U) transform(s);
        data+=take;
        n-=take;
    }
}

static void put_be32(uint8_t *p, uint32_t x)
{
    p[0]=(uint8_t)(x>>24); p[1]=(uint8_t)(x>>16); p[2]=(uint8_t)(x>>8); p[3]=(uint8_t)x;
}

static void sha_finish(Sha *s, uint8_t out[A3PV_SHA])
{
    unsigned i=(s->bytes&63U);
    s->block[i++]=0x80;
    if (i>56U) {
        memset(s->block+i,0,64U-i);
        transform(s);
        i=0;
    }
    memset(s->block+i,0,60U-i);
    put_be32(s->block+60,s->bytes*8U);
    transform(s);
    for (i=0;i<8U;++i) put_be32(out+4U*i,s->h[i]);
}

#define BLOCKS ((A3PV_MAX_BYTES+A3PV_BLOCK-1U)/A3PV_BLOCK)
#define TIMEOUT_MS 30000U

enum Phase { OFF, FIND, SCAN, INIT, CHUNK, STATUS, COMPLETE, BLOCKED };
static struct {
    enum Phase phase;
    const char *status;
    char device[65], upload[65];
    uint8_t epoch[A3PV_EPOCH], digest[A3PV_SHA];
    A3Photo photo;
    Sha whole;
    uint32_t after, pos, limit, crc, ticket, since, delay;
    unsigned retries;
} tx;
/* Refilled before use. One active photo, no allocation or DMA frame alias. */
static uint8_t data_block[A3PV_BLOCK], hashes[BLOCKS][A3PV_SHA];
static uint32_t serial; /* survive cancellation to reject stale completions */

void A3PhotoV1_Reset(void)
{
    memset(&tx,0,sizeof(tx));
}

int A3PhotoV1_Enable(const char *device_id, const uint8_t media_epoch[A3PV_EPOCH])
{
    static const uint8_t empty[A3PV_EPOCH]={0};
    A3PhotoV1_Reset();
    if (!device_id || !device_id[0] || strlen(device_id)>=sizeof(tx.device) ||
        !media_epoch || !memcmp(media_epoch,empty,sizeof(empty))) return 0;
    memcpy(tx.device,device_id,strlen(device_id)+1U);
    memcpy(tx.epoch,media_epoch,sizeof(tx.epoch));
    tx.phase=FIND;
    tx.status="IDLE";
    return 1;
}

const char *A3PhotoV1_Status(void)
{
    return tx.status ? tx.status : "OFF";
}

static int retry(uint32_t now, enum Phase phase, const char *error)
{
    tx.phase=phase;
    tx.status=error;
    tx.since=now;
    tx.delay=1000U<<tx.retries;
    if (tx.retries<5U) ++tx.retries;
    return -1;
}

static int uncertain(uint32_t now, const char *error)
{
    tx.ticket=0;
    return retry(now,tx.phase==INIT ? INIT : STATUS,error);
}

static int scan_or_check(uint32_t now, unsigned n)
{
    uint8_t *expected=hashes[tx.pos/A3PV_BLOCK];
    uint8_t digest[A3PV_SHA];
    Sha part;
    if (!A3Cam_Read(&tx.photo,tx.pos,data_block,n)) return retry(now,tx.phase,"READ ERR");
    sha_start(&part);
    sha_update(&part,data_block,n);
    sha_finish(&part,digest);
    if (tx.phase==CHUNK) {
        /* Hold the original plan on a mismatch, even for a retransmission. */
        if (memcmp(expected,digest,sizeof(digest))) return retry(now,CHUNK,"CHANGED");
        return 1;
    }
    tx.status="CHECK";
    if (!tx.pos) {
        tx.crc=UINT32_MAX;
        sha_start(&tx.whole);
    }
    memcpy(expected,digest,sizeof(digest));
    sha_update(&tx.whole,data_block,n);
    tx.crc=TF_Crc32Update(tx.crc,data_block,n);
    tx.pos+=n;
    if (tx.pos==tx.photo.bytes) {
        tx.pos=0;
        if ((tx.crc^UINT32_MAX)!=tx.photo.crc) return retry(now,SCAN,"CRC ERR");
        sha_finish(&tx.whole,tx.digest);
        tx.phase=INIT;
        tx.retries=0;
    }
    return 0;
}

int A3PhotoV1_Step(uint32_t now, uint32_t after, A3PhotoV1Request *out)
{
    unsigned n;
    if (!out) return -1;
    memset(out,0,sizeof(*out));
    if (tx.phase==OFF) return 0;
    if (tx.phase==BLOCKED) return -1;
    if (tx.phase!=FIND && after!=tx.after) {
        A3PhotoV1_Reset();
        return -1;
    }
    if (tx.ticket) {
        if (now-tx.since>=TIMEOUT_MS) return uncertain(now,"TIMEOUT");
        return 0;
    }
    if (now-tx.since<tx.delay) return 0;
    tx.delay=0;
    if (tx.phase==FIND) {
        A3Photo p;
        int found=A3Cam_Next(after,&p);
        if (!found) {
            tx.since=now;
            tx.delay=3000U;
            tx.status="IDLE";
            return 0;
        }
        if (found!=1 || p.id<=after || !p.group || p.slot>3U || !p.bytes || p.bytes>A3PV_MAX_BYTES)
            return retry(now,FIND,"INDEX ERR");
        tx.photo=p;
        tx.after=after;
        tx.pos=tx.limit=0;
        tx.upload[0]=0;
        tx.phase=SCAN;
        tx.status="CHECK";
        return 0;
    }
    if (tx.phase==SCAN || tx.phase==CHUNK) {
        int result;
        n=tx.photo.bytes-tx.pos;
        if (n>A3PV_BLOCK) n=A3PV_BLOCK;
        result=scan_or_check(now,n);
        if (result<=0) return result;
        out->op=A3PV_CHUNK;
        out->offset=tx.pos;
        out->length=n;
        out->data=data_block;
        out->chunk_sha256=hashes[tx.pos/A3PV_BLOCK];
        tx.limit=tx.pos+n;
        tx.status="CHUNK";
    } else if (tx.phase==INIT) {
        out->op=A3PV_INIT;
        tx.status="INIT";
    } else if (tx.phase==STATUS) {
        out->op=A3PV_STATUS;
        tx.status="STATUS";
    } else if (tx.phase==COMPLETE) {
        out->op=A3PV_COMPLETE;
        tx.status="COMPLETE";
    } else return -1;
    if (!++serial) ++serial;
    out->ticket=tx.ticket=serial;
    out->device_id=tx.device;
    out->upload_id=tx.phase==INIT ? NULL : tx.upload;
    out->media_epoch=tx.epoch;
    out->photo=tx.photo;
    out->sha256=tx.digest;
    out->chunk_bytes=A3PV_BLOCK;
    tx.since=now;
    return 1;
}

static int commit_receipt(uint32_t now, const A3PhotoV1Response *r)
{
    const A3PhotoV1Receipt *f=r->receipt;
    const A3Photo *p=&tx.photo;
    A3Photo current;
    if (!f || !f->device_id || strcmp(f->device_id,tx.device) ||
        !f->media_epoch || memcmp(f->media_epoch,tx.epoch,A3PV_EPOCH) ||
        f->photo_id!=p->id || f->group!=p->group || f->slot!=p->slot ||
        r->bytes!=p->bytes || r->next_offset!=p->bytes || f->crc32!=p->crc ||
        !f->sha256 || memcmp(f->sha256,tx.digest,A3PV_SHA))
        return uncertain(now,"RECEIPT ERR");
    if (A3Cam_Next(tx.after,&current)!=1 || current.id!=p->id || current.group!=p->group ||
        current.slot!=p->slot || current.utc!=p->utc || current.bytes!=p->bytes || current.crc!=p->crc)
        return uncertain(now,"INDEX ERR");
    if (!A3_Uploaded(p->id)) return uncertain(now,"SAVE ERR");
    tx.phase=FIND;
    tx.status="SAVED";
    tx.retries=0;
    return 1;
}

int A3PhotoV1_Reply(uint32_t now, uint32_t ticket, const A3PhotoV1Response *r)
{
    uint32_t next;
    if (!tx.ticket || ticket!=tx.ticket) return 0;
    if (now-tx.since>=TIMEOUT_MS) return uncertain(now,"TIMEOUT");
    tx.ticket=0;
    if (!r) {
        (void)uncertain(now,"LOST");
        return 0;
    }
    if (r->state==A3PV_CONFLICT) {
        tx.phase=BLOCKED;
        tx.status="CONFLICT";
        return -1;
    }
    if (r->state==A3PV_EXPIRED) return retry(now,INIT,"EXPIRED");
    if (!r->upload_id || !r->upload_id[0] || strlen(r->upload_id)>=sizeof(tx.upload) ||
        (tx.phase!=INIT && strcmp(tx.upload,r->upload_id))) return uncertain(now,"UPLOAD ID ERR");
    next=r->next_offset;
    /* Only INIT may discover a longer persisted prefix. A lost CHUNK can
     * leave either the old prefix or exactly that one additional block. */
    if (next>tx.photo.bytes || (next!=tx.photo.bytes && next%A3PV_BLOCK) ||
        (tx.phase!=INIT && next!=tx.limit && !(tx.phase==STATUS && next==tx.pos)) ||
        (tx.phase==STATUS && r->bytes!=tx.photo.bytes) || (r->bytes && r->bytes!=tx.photo.bytes))
        return uncertain(now,"OFFSET ERR");
    if (r->state==A3PV_DONE) {
        if (tx.phase==CHUNK) return uncertain(now,"STATE ERR");
        return commit_receipt(now,r);
    }
    if ((tx.phase==INIT || r->chunk_bytes) && r->chunk_bytes!=A3PV_BLOCK)
        return uncertain(now,"SIZE ERR");
    if (r->state!=A3PV_UPLOADING && r->state!=A3PV_RECEIVED && r->state!=A3PV_VERIFYING)
        return uncertain(now,"STATE ERR");
    if (r->state!=A3PV_UPLOADING && next!=tx.photo.bytes) return uncertain(now,"STATE ERR");
    if (tx.phase==INIT) memcpy(tx.upload,r->upload_id,strlen(r->upload_id)+1U);
    tx.limit=tx.pos=next;
    tx.retries=0;
    if (r->state==A3PV_VERIFYING || tx.phase==COMPLETE) {
        tx.phase=STATUS;
        tx.status=r->state==A3PV_VERIFYING ? "VERIFYING" : "RECEIVED";
        tx.since=now;
        tx.delay=3000U;
    } else if (next==tx.photo.bytes) {
        tx.phase=COMPLETE;
        tx.status="RECEIVED";
    } else {
        tx.phase=CHUNK;
        tx.status="READY";
    }
    return 0;
}

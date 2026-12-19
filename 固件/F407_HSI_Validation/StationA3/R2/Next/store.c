/* R2 RAM-volume candidate only. Shared by the observation and state lab.
 * SHA-256 from ../photo_v1.c with a bounded length (<= 1500 bytes here).
 * R2_SHA_ONLY lets standalone host observation tests omit the FatFs owner. */
#include <stdint.h>
#include <string.h>
#ifndef R2_SHA_ONLY
#include "store.h"
#endif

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

static void sha_finish(Sha *s, uint8_t out[32])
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

void R2_Sha256(const void *data,unsigned bytes,uint8_t out[32])
{
    Sha s;
    sha_start(&s);
    sha_update(&s,(const uint8_t *)data,bytes);
    sha_finish(&s,out);
}

#ifndef R2_SHA_ONLY
typedef char R2_id_fits_page[sizeof(R2_DEVICE_ID)<=28U ? 1 : -1];
#include <stddef.h>
#include "ff.h"
#include "tf_logic.h"
#include "a2_air.h"
#include "a3_codec.h"

/* All files are CREATE_NEW. The independent authority publishes the ONE
 * accepted page by (station, epoch, generation, watermark, page SHA-256).
 * The previous checksum and digest are part of each next preimage. Page
 * contents include the immutable observation bytes, not a side-file path.
 * Revalidate the chain; never fall back, repair or adopt an orphan.
 * Like rc1 the body is little-endian ARMCC/host ABI. Rev the format for
 * any change to field layouts, even if the overall size is unchanged. */
#define STATE_DIR "0:/W3STATE"
#define LAB_ID R2_DEVICE_ID
#define SECTOR_BYTES 512U
#define SNAP_BYTES (3U*SECTOR_BYTES)
#define BODY_OFFSET 128U
#define SHA_OFFSET (SNAP_BYTES-36U)
#define CRC_OFFSET (SNAP_BYTES-4U)
#define DENY_A TF_NAME_MAX_INDEX
#define DENY_B (TF_NAME_MAX_INDEX-1U)
typedef char R2_layout[sizeof(A3State)==108 && offsetof(A3State,nextId)==24 &&
    offsetof(A3State,jobs)==36 && sizeof(V1Result)==20 && sizeof(V1Journal)==820 &&
    offsetof(V1Journal,last)==336 && offsetof(V1Journal,highest_n)==364 &&
    offsetof(V1Journal,permit)==376 && offsetof(V1Journal,obs)==404 &&
    sizeof(R2Obs)==416 && offsetof(R2Obs,raw)==48 && sizeof(R2Anchor)==60 &&
    sizeof(A3State)+sizeof(V1Journal)<=SHA_OFFSET-BODY_OFFSET ? 1 : -1];

static int (*read_anchor)(R2Anchor *);
static int (*write_anchor)(const R2Anchor *,const R2Anchor *);
static R2Anchor tip;
static const R2Anchor empty_anchor={0};
static const char *error="NO ANCHOR";
static uint32_t last_crc;
static FIL file;
static uint8_t page[SNAP_BYTES], check[SECTOR_BYTES];
static A3State decoded_state;
static V1Journal decoded_journal;

static int fail(const char *why)
{
    error=why;
    return 0;
}
const char *A3State_Error(void) { return error; }
int V1GroupError(void) { return fail("GROUP WRITE"); }
int V1AdmissionError(void) { return fail("L RECHECK"); }

/* No legacy-only read or write may bypass the authority. The pure defaults
 * and config validation agree with r1 without linking its fallback scanner. */
int A3State_Load(A3State *s) { (void)s; return fail("USE V1LOAD"); }
int A3State_Save(const A3State *s) { (void)s; return fail("USE V1SAVE"); }
void A3State_Default(A3State *s,uint32_t boot)
{
    memset(s,0,sizeof(*s));
    s->cfg.version=1;
    s->cfg.sample_s=30; s->cfg.upload_min=20; s->cfg.dark_s=120;
    s->cfg.brightness=80; s->cfg.count=2;
    s->cfg.minute[0]=480; s->cfg.minute[1]=960;
    s->nextId=boot ? boot : 1;
}
int A3State_Valid(const A3Config *c)
{
    unsigned i;
    if (!c || !c->version || c->sample_s<10 || c->sample_s>3600 ||
        !c->upload_min || c->upload_min>120 || c->dark_s<15 || c->dark_s>3600 ||
        c->brightness<5 || c->brightness>100 || c->count>4) return 0;
    for (i=0;i<c->count;i++)
        if (c->minute[i]>=1440 || (i && c->minute[i]<=c->minute[i-1])) return 0;
    return 1;
}

static int valid_body(const A3State *s,const V1Journal *j)
{
    return s && j && A3State_Valid(&s->cfg) && s->nextId && s->queued<=A3_JOBS &&
           memcmp(j->epoch,empty_anchor.epoch,16) && R2_Valid(s,j);
}

void R2_SetAnchor(int (*read)(R2Anchor *),
                  int (*cas)(const R2Anchor *,const R2Anchor *))
{
    read_anchor=read;
    write_anchor=cas;
    tip=empty_anchor;
    error="RELOAD";
}

static int trusted(R2Anchor *out)
{
    const char *id=A2Air_Device();
    return id && !strcmp(id,LAB_ID) && read_anchor && write_anchor && read_anchor(out)==1;
}
static int matches(const R2Anchor *expected)
{
    R2Anchor got;
    return trusted(&got) && !memcmp(&got,expected,sizeof(got));
}

static uint32_t crc(const uint8_t *p,unsigned bytes)
{
    return TF_Crc32Update(UINT32_MAX,p,bytes)^UINT32_MAX;
}

static void path_for(char out[32],const char *prefix,uint32_t index)
{
    memcpy(out,STATE_DIR "/",sizeof(STATE_DIR));
    TF_NameMake(out+sizeof(STATE_DIR),prefix,index);
}

/* Storage returns may be short even on FR_OK. The write side always closes,
 * then verifies every byte on a NEW handle before publication via CAS. */
static int read_file(const char *path,unsigned bytes,int compare)
{
    unsigned off;
    int ok;
    UINT n;
    if (f_open(&file,path,FA_READ)!=FR_OK) return 0;
    ok=f_size(&file)==bytes;
    for (off=0;ok && off<bytes;off+=SECTOR_BYTES) {
        uint8_t *dst=compare ? check : page+off;
        ok=f_read(&file,dst,SECTOR_BYTES,&n)==FR_OK && n==SECTOR_BYTES &&
           (!compare || !memcmp(dst,page+off,SECTOR_BYTES));
    }
    return f_close(&file)==FR_OK && ok;
}
static int create_file(const char *path,unsigned bytes)
{
    UINT n;
    int ok;
    if (f_open(&file,path,FA_CREATE_NEW|FA_WRITE)!=FR_OK) return 0;
    ok=f_write(&file,page,bytes,&n)==FR_OK && n==bytes && f_sync(&file)==FR_OK;
    if (f_close(&file)!=FR_OK || !ok) return 0;
    return read_file(path,bytes,1);
}

/* r1 skips a bad CRC and searches OLDER SC sectors. Each highest visible
 * SC is therefore two independently CRC-valid, deliberately incompatible
 * 512-byte sectors. Loss of both guards or a cut before the first one is
 * durable CANNOT be made safe for old firmware. Never mount there. */
static int guard(uint32_t index,const uint8_t epoch[16],int create)
{
    char path[32];
    unsigned off;
    path_for(path,"SC",index);
    for (off=0;off<2U*SECTOR_BYTES;off+=SECTOR_BYTES) {
        uint8_t *b=page+off;
        memset(b,0,SECTOR_BYTES);
        memcpy(b,"A3X3",4);
        memcpy(b+4,LAB_ID,sizeof(LAB_ID));
        memcpy(b+32,epoch,16);
        A3_Put32(b+48,index);
        A3_Put32(b+52,off/SECTOR_BYTES);
        A3_Put32(b+508,crc(b,508));
    }
    return create ? create_file(path,2U*SECTOR_BYTES) : read_file(path,2U*SECTOR_BYTES,1);
}

/* Keep room for media accounting, but no legacy state, GP, unrecognised
 * files, directories or out-of-range NS entries on this experimental volume.
 * The subsequent exact-name opens reject gaps. */
static int inventory(uint32_t generation)
{
    DIR dir;
    FILINFO info;
    FRESULT fr;
    uint32_t count=0;
    unsigned guards=0;
    int ok=1;
    if (f_opendir(&dir,STATE_DIR)!=FR_OK) return 0;
    while ((fr=f_readdir(&dir,&info))==FR_OK && info.fname[0]) {
        int32_t n=TF_NameIndex(info.fname,"NS");
        int32_t sc=TF_NameIndex(info.fname,"SC");
        if (info.fattrib&AM_DIR) ok=0;
        else if (n>0 && (uint32_t)n<=generation && info.fsize==SNAP_BYTES) ++count;
        else if (sc==(int32_t)DENY_A || sc==(int32_t)DENY_B) ++guards;
        else if (strcmp(info.fname,"MEDIA.BIN") &&
                 !(strlen(info.fname)==12 && strspn(info.fname,"0123456789ABCDEF")==8 &&
                   !strcmp(info.fname+8,".GRP"))) ok=0;
        if (!ok) break;
    }
    return f_closedir(&dir)==FR_OK && fr==FR_OK && ok && guards==2 && count==generation;
}

/* Generation 1 links to a zero digest and zero CRC. Each preimage is
 * [0, SHA_OFFSET); the CRC includes the trailing SHA-256. */
static void encode(const A3State *s,const V1Journal *j,const R2Anchor *prev,
                   uint32_t prev_crc,R2Anchor *next)
{
    next->generation=prev->generation+1U;
    next->high=j->recent[0].id;
    next->highest_n=j->highest_n;
    memcpy(next->epoch,j->epoch,16);
    memset(page,0,sizeof(page));
    memcpy(page,"A3S3",4);
    A3_Put32(page+4,3U);
    A3_Put32(page+8,SNAP_BYTES);
    A3_Put32(page+12,0x01020304U);
    A3_Put32(page+16,next->generation);
    A3_Put32(page+20,next->high);
    A3_Put32(page+24,sizeof(*s));
    A3_Put32(page+28,sizeof(*j));
    memcpy(page+32,next->epoch,16);
    memcpy(page+48,LAB_ID,sizeof(LAB_ID));
    memcpy(page+76,prev->digest,32);
    A3_Put32(page+108,s->nextId);
    A3_Put32(page+112,s->cfg.version);
    A3_Put32(page+116,s->uploaded);
    A3_Put32(page+120,prev_crc);
    A3_Put32(page+124,next->highest_n);
    memcpy(page+BODY_OFFSET,s,sizeof(*s));
    memcpy(page+BODY_OFFSET+sizeof(*s),j,sizeof(*j));
    R2_Sha256(page,SHA_OFFSET,next->digest);
    memcpy(page+SHA_OFFSET,next->digest,32);
    A3_Put32(page+CRC_OFFSET,crc(page,CRC_OFFSET));
}

static int advances(const A3State *old,const A3State *s,const V1Journal *before,
                    const V1Journal *j)
{
    return !memcmp(before->epoch,j->epoch,16) && before->recent[0].id<=j->recent[0].id &&
           before->highest_n<=j->highest_n && old->nextId<=s->nextId &&
           old->uploaded<=s->uploaded && old->cfg.version<=s->cfg.version &&
           (old->cfg.version!=s->cfg.version || !memcmp(&old->cfg,&s->cfg,sizeof(s->cfg))) &&
           R2_Transition(before,j);
}

/* Replay in order. Regenerating the entire canonical preimage also checks
 * unused bytes, length, ABI, file number, the parent link and header copies.
 * No bytes are returned to the caller until both ends of the scan agree. */
static int history(const R2Anchor *wanted)
{
    static V1Journal previous_journal;
    A3State previous_state;
    R2Anchor prev=empty_anchor, next;
    uint8_t digest[32];
    char path[32];
    uint32_t sum,prev_crc=0;
    if (!wanted->generation || wanted->generation>TF_NAME_MAX_INDEX ||
        !inventory(wanted->generation) || !guard(DENY_A,wanted->epoch,0) ||
        !guard(DENY_B,wanted->epoch,0)) return fail("STATE LAYOUT");
    while (prev.generation<wanted->generation) {
        path_for(path,"NS",prev.generation+1U);
        if (!read_file(path,SNAP_BYTES,0)) return fail("STATE READ");
        sum=A3_Get32(page+CRC_OFFSET);
        if (crc(page,CRC_OFFSET)!=sum) return fail("STATE CRC");
        R2_Sha256(page,SHA_OFFSET,digest);
        if (memcmp(digest,page+SHA_OFFSET,32)) return fail("STATE DIGEST");
        if (prev.generation) {
            previous_state=decoded_state;
            previous_journal=decoded_journal;
        }
        memcpy(&decoded_state,page+BODY_OFFSET,sizeof(decoded_state));
        memcpy(&decoded_journal,page+BODY_OFFSET+sizeof(decoded_state),sizeof(decoded_journal));
        if (!valid_body(&decoded_state,&decoded_journal) ||
            (prev.generation && !advances(&previous_state,&decoded_state,&previous_journal,&decoded_journal)))
            return fail("STATE INVALID");
        encode(&decoded_state,&decoded_journal,&prev,prev_crc,&next);
        if (memcmp(digest,next.digest,32)) return fail("STATE CHAIN");
        prev=next;
        prev_crc=sum;
    }
    if (memcmp(&prev,wanted,sizeof(prev)) || !matches(wanted)) return fail("ANCHOR CHANGED");
    last_crc=prev_crc;
    return 1;
}

int R2_Check(void)
{
    if (error) return 0;
    if (!matches(&tip)) return fail("NO TRUST");
    return history(&tip);
}

int V1Load(A3State *s,V1Journal *j)
{
    R2Anchor trusted_tip;
    tip=empty_anchor;
    if (!s || !j || !trusted(&trusted_tip) || !trusted_tip.generation) return fail("NO TRUST");
    if (!history(&trusted_tip)) return 0;
#ifdef A3_R2_SITE
    /* Check enrollment before any recovery write, including a spent intent. */
    {
        static const uint8_t epoch[16]=R2_SITE_EPOCH;
        if (memcmp(epoch,decoded_journal.epoch,16) || decoded_journal.review_generation!=R2_SITE_GENERATION ||
            decoded_journal.review_mask!=R2_SITE_MASK) return fail("SITE REVIEW");
    }
#endif
    tip=trusted_tip;
    *s=decoded_state;
    *j=decoded_journal;
    error=NULL;
    return 1;
}

/* CAS is the only publication step. If it or its readback is uncertain,
 * this mount stays locked even if the file is present and fully readable.
 * On remount a complete orphan still blocks. There is no automatic repair. */
static int publish(const A3State *s,const V1Journal *j)
{
    R2Anchor next;
    char path[32];
    if (tip.generation>=TF_NAME_MAX_INDEX) return fail("STATE FULL");
    encode(s,j,&tip,last_crc,&next);
    path_for(path,"NS",next.generation);
    if (!create_file(path,SNAP_BYTES)) return fail("STATE WRITE");
    if (!inventory(next.generation) || !guard(DENY_A,next.epoch,0) ||
        !guard(DENY_B,next.epoch,0)) return fail("STATE LAYOUT");
    if (!matches(&tip) || write_anchor(&tip,&next)!=1 || !matches(&next))
        return fail("ANCHOR COMMIT");
    tip=next;
    error=NULL;
    return 1;
}

int V1Save(const A3State *s,const V1Journal *j)
{
    if (!R2_Check()) return 0;
    if (!valid_body(s,j) || !advances(&decoded_state,s,&decoded_journal,j))
        return fail("STATE TRANSITION");
    return publish(s,j);
}

static int virgin(void)
{
    DIR dir;
    FILINFO info;
    int ok;
    if (f_opendir(&dir,"0:/")!=FR_OK) return 0;
    ok=f_readdir(&dir,&info)==FR_OK;
#if defined(A3_R2_ENROLLMENT) && defined(AM_SYS) && defined(AM_HID) && defined(AM_DIR)
    /* Windows may create this directory on an otherwise unused FAT volume.
     * Accept only one hidden system directory, never an arbitrary hidden entry. */
    if (ok && (info.fattrib & (AM_DIR|AM_HID|AM_SYS))==(AM_DIR|AM_HID|AM_SYS) &&
        (!strcmp(info.fname,"System Volume Information") || !strcmp(info.fname,"SYSTEM~1")))
        ok=f_readdir(&dir,&info)==FR_OK;
#endif
    ok=ok && !info.fname[0];
    return f_closedir(&dir)==FR_OK && ok;
}

/* Explicit fixture enrollment only. No salt generation, old-volume
 * conversion or directory creation is ever reachable via V1Load. */
int R2_Create(const A3State *s,const V1Journal *j)
{
    tip=empty_anchor;
    last_crc=0;
    if (!matches(&empty_anchor) || !valid_body(s,j) || !virgin()) return fail("NOT FRESH");
    if (f_mkdir(STATE_DIR)!=FR_OK || !guard(DENY_A,j->epoch,1) ||
        !guard(DENY_B,j->epoch,1)) return fail("GUARD WRITE");
    return publish(s,j);
}
#endif /* R2_SHA_ONLY */

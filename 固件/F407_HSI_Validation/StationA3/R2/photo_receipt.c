/* Isolated PhotoStore v1 response reader. One main-loop transaction at a time.
 * Accept only the flat, ASCII, unescaped field vocabulary emitted by the lab.
 * All lengths are byte counts. Do not scan an incomplete fragment as a string. */
#if !defined(A3_MEDIA_LAB) || !defined(A3_BRIDGE_LAB) || !defined(A3_FIXTURE)
#error Only build with the isolated photo fixture
#endif
#include "photo_receipt.h"
#include <string.h>

static struct {
    uint32_t ticket, length, used;
    unsigned status;
    A3PhotoV1Response reply;
    A3PhotoV1Receipt receipt;
    uint8_t epoch[A3PV_EPOCH], digest[A3PV_SHA];
    char body[A3_RECEIPT_BYTES];
} rx;

int V1Receipt_Begin(uint32_t ticket, unsigned status, uint32_t length)
{
    rx.ticket=0;
    if (!ticket || (status!=200U && status!=202U) || !length || length>sizeof(rx.body)) return 0;
    rx.status=status; rx.length=length; rx.used=0; rx.ticket=ticket;
    return 1;
}

int V1Receipt_Feed(uint32_t ticket,const void *bytes,unsigned count)
{
    if (!ticket || ticket!=rx.ticket) return 0;
    if (!bytes || !count || count>rx.length-rx.used) { rx.ticket=0; return 0; }
    memcpy(rx.body+rx.used,bytes,count);
    rx.used+=count;
    return 1;
}

typedef struct { char *p, *end; } Reader;
static void spaces(Reader *r)
{
    while (r->p<r->end && (*r->p==' ' || *r->p=='\t' || *r->p=='\r' || *r->p=='\n')) ++r->p;
}
static int take(Reader *r,char c)
{
    spaces(r);
    if (r->p==r->end || *r->p!=c) return 0;
    ++r->p; return 1;
}
static int literal(Reader *r,const char *s)
{
    size_t n=strlen(s);
    spaces(r);
    if ((size_t)(r->end-r->p)<n || memcmp(r->p,s,n)) return 0;
    r->p+=n; return 1;
}
static char *text(Reader *r)
{
    char *start;
    if (!take(r,'"')) return NULL;
    start=r->p;
    while (r->p<r->end) {
        unsigned char c=(unsigned char)*r->p;
        if (c=='"') { *r->p++=0; return start; }
        if (c<0x20U || c>0x7eU || c=='\\') return NULL;
        ++r->p;
    }
    return NULL;
}
static int number(Reader *r,uint32_t *out)
{
    uint32_t n=0;
    spaces(r);
    if (r->p==r->end || *r->p<'0' || *r->p>'9') return 0;
    do {
        uint32_t d=(uint32_t)(*r->p++-'0');
        if (n>(UINT32_MAX-d)/10U) return 0;
        n=n*10U+d;
        if (!n) break;  /* a leading zero must be the entire integer */
    } while (r->p<r->end && *r->p>='0' && *r->p<='9');
    *out=n; return 1;
}
static int hex_bytes(const char *s,unsigned n,uint8_t *out)
{
    unsigned i;
    if (!s || strlen(s)!=n*2U) return 0;
    for (i=0;i<n*2U;++i) {
        char c=s[i];
        unsigned v;
        if (c>='0' && c<='9') v=(unsigned)(c-'0');
        else if (c>='a' && c<='f') v=(unsigned)(c-'a')+10U;
        else return 0;
        if (out) {
            if (!(i&1U)) out[i/2]=(uint8_t)(v<<4);
            else out[i/2]|=(uint8_t)v;
        }
    }
    return 1;
}
static int equal_text(Reader *r,const char *expected)
{
    const char *s=text(r);
    return s && expected && !strcmp(s,expected);
}
static int equal_number(Reader *r,uint32_t expected)
{
    uint32_t n;
    return number(r,&n) && n==expected;
}

enum Field { VERSION, DEVICE, UPLOAD, NEXT_OFFSET, BLOCK_SIZE, TOTAL, STATE,
    MEDIA, PHOTO, GROUP_ID, SLOT, PLANNED, CAPTURED, TIME_VALID, WIDTH, HEIGHT,
    CRC32_FIELD, SHA, SOURCE, COMMAND, FIELD_COUNT };
static const char *const keys[FIELD_COUNT]={
    "v","device_id","upload_id","next_offset","chunk_bytes","bytes","state",
    "media_epoch","photo_id","group","slot","group_count","captured_at","time_valid",
    "width","height","crc32","sha256","source","command_id"
};

static int read_field(Reader *r,unsigned field,const A3PhotoV1Request *q)
{
    A3PhotoV1Response *a=&rx.reply;
    A3PhotoV1Receipt *f=&rx.receipt;
    const char *s;
    uint8_t b[4];
    switch (field) {
    case VERSION: return equal_number(r,1);
    case DEVICE:
        f->device_id=text(r);
        return f->device_id && !strcmp(f->device_id,q->device_id);
    case UPLOAD:
        a->upload_id=text(r);
        return hex_bytes(a->upload_id,16,NULL) &&
            (q->op==A3PV_INIT || (q->upload_id && !strcmp(a->upload_id,q->upload_id)));
    case NEXT_OFFSET: return number(r,&a->next_offset);
    case BLOCK_SIZE: return number(r,&a->chunk_bytes) && a->chunk_bytes==A3PV_BLOCK;
    case TOTAL: return number(r,&a->bytes) && a->bytes==q->photo.bytes;
    case STATE:
        s=text(r);
        if (!s) return 0;
        if (!strcmp(s,"uploading")) a->state=A3PV_UPLOADING;
        else if (!strcmp(s,"received")) a->state=A3PV_RECEIVED;
        else if (!strcmp(s,"verifying")) a->state=A3PV_VERIFYING;
        else if (!strcmp(s,"complete")) a->state=A3PV_DONE;
        else return 0;
        return 1;
    case MEDIA:
        f->media_epoch=rx.epoch;
        return hex_bytes(text(r),16,rx.epoch) && q->media_epoch && !memcmp(rx.epoch,q->media_epoch,16);
    case PHOTO: return number(r,&f->photo_id) && f->photo_id==q->photo.id;
    case GROUP_ID: return number(r,&f->group) && f->group==q->photo.group;
    case SLOT: return number(r,&f->slot) && f->slot==q->photo.slot;
    case PLANNED: return q->group_count ? equal_number(r,q->group_count) : literal(r,"null");
    case CAPTURED: return equal_number(r,q->photo.utc);
    case TIME_VALID: return literal(r,q->photo.utc ? "true" : "false");
    case WIDTH: return equal_number(r,1280);
    case HEIGHT: return equal_number(r,960);
    case CRC32_FIELD:
        if (!hex_bytes(text(r),4,b)) return 0;
        f->crc32=((uint32_t)b[0]<<24)|((uint32_t)b[1]<<16)|((uint32_t)b[2]<<8)|b[3];
        return f->crc32==q->photo.crc;
    case SHA:
        f->sha256=rx.digest;
        return hex_bytes(text(r),32,rx.digest) && q->sha256 && !memcmp(rx.digest,q->sha256,32);
    case SOURCE: return equal_text(r,q->source);
    case COMMAND: return q->command_id ? equal_number(r,q->command_id) : literal(r,"null");
    default: return 0;
    }
}

static int valid_origin(const A3PhotoV1Request *q)
{
    if (!q->source || !q->photo.group || !q->photo.id || q->photo.slot>3U) return 0;
    if (!strcmp(q->source,"unknown")) return !q->group_count && !q->command_id;
    if ((q->group_count!=1 && q->group_count!=4) || q->photo.slot>=q->group_count) return 0;
    if (!strcmp(q->source,"remote")) return q->command_id!=0;
    return !q->command_id && (!strcmp(q->source,"local") || !strcmp(q->source,"scheduled"));
}

const A3PhotoV1Response *V1Receipt_End(const A3PhotoV1Request *q)
{
    Reader r;
    uint32_t seen=0;
    A3PhotoV1Response *a=&rx.reply;
    if (!q || !rx.ticket || q->ticket!=rx.ticket || (rx.status!=200U && rx.status!=202U)) return NULL;
    rx.ticket=0;
    if (rx.used!=rx.length || !q->device_id || !*q->device_id || strlen(q->device_id)>64U ||
        q->op<A3PV_INIT || q->op>A3PV_COMPLETE || q->chunk_bytes!=A3PV_BLOCK ||
        !q->photo.bytes || q->photo.bytes>A3PV_MAX_BYTES) return NULL;
    r.p=rx.body; r.end=rx.body+rx.used;
    memset(a,0,sizeof(*a));
    memset(&rx.receipt,0,sizeof(rx.receipt));
    if (!take(&r,'{')) return NULL;
    do {
        unsigned k;
        const char *key=text(&r);
        if (!key || !take(&r,':')) return NULL;
        for (k=0;k<FIELD_COUNT && strcmp(key,keys[k]);++k) {}
        if (k==FIELD_COUNT || (seen&(1U<<k)) || !read_field(&r,k,q)) return NULL;
        seen|=1U<<k;
    } while (take(&r,','));
    if (!take(&r,'}')) return NULL;
    spaces(&r);
    if (r.p!=r.end || seen!=((1U<<(a->state==A3PV_DONE ? FIELD_COUNT : MEDIA))-1U)) return NULL;
    if ((rx.status==202U)!=(a->state==A3PV_VERIFYING)) return NULL;
    if (a->state==A3PV_UPLOADING) {
        if (a->next_offset>=a->bytes || a->next_offset%A3PV_BLOCK) return NULL;
    } else if (a->next_offset!=a->bytes) return NULL;
    if (q->op==A3PV_CHUNK && (!a->next_offset || (a->state!=A3PV_UPLOADING && a->state!=A3PV_RECEIVED))) return NULL;
    if (q->op==A3PV_COMPLETE && a->state!=A3PV_VERIFYING && a->state!=A3PV_DONE) return NULL;
    if (a->state==A3PV_DONE) {
        if (!valid_origin(q)) return NULL;
        a->receipt=&rx.receipt;
    }
    return a;
}

/* offset: 0 forbidden, 1 required, 2 required and nonzero. */
static const struct { const char *code; uint16_t http, offset; } errors[]={
    {"invalid_request",400,0}, {"invalid_device",400,0}, {"invalid_meta",400,0}, {"invalid_chunk",400,1},
    {"forbidden",403,0}, {"device_mismatch",403,0}, {"route_not_found",404,0}, {"upload_not_found",404,0},
    {"method",405,0}, {"identity_conflict",409,0}, {"offset_mismatch",409,1}, {"chunk_conflict",409,2},
    {"file_conflict",409,0}, {"upload_changed",409,0}, {"target_exists",409,0}, {"body_size",413,0},
    {"content_type",415,0}, {"chunk_digest_mismatch",422,1}, {"digest_mismatch",422,0}, {"invalid_jpeg",422,0},
    {"pending_limit",429,0}, {"verify_busy",429,0}, {"transaction_active",503,0}, {"damaged_file",503,0},
    {"storage_error",503,0}, {"unavailable",503,0}, {"quota_exceeded",507,0}, {"storage_full",507,0}
};

int V1Receipt_BeginError(uint32_t ticket,unsigned status,uint32_t length)
{
    unsigned i;
    rx.ticket=0;
    if (!ticket || !length || length>59U || length>sizeof(rx.body)) return 0;
    for (i=0;i<sizeof(errors)/sizeof(errors[0]);++i) if (errors[i].http==status) {
        rx.status=status; rx.length=length; rx.used=0; rx.ticket=ticket;
        return 1;
    }
    return 0;
}

const char *V1Receipt_EndError(uint32_t ticket)
{
    Reader r;
    unsigned seen=0,i;
    uint32_t offset=0;
    const char *code=NULL;
    if (!ticket || rx.ticket!=ticket || rx.status<400U) return NULL;
    rx.ticket=0;
    if (rx.used!=rx.length) return NULL;
    r.p=rx.body; r.end=rx.body+rx.used;
    if (!take(&r,'{')) return NULL;
    do {
        const char *key=text(&r);
        if (!key || !take(&r,':')) return NULL;
        if (!strcmp(key,"v")) {
            if ((seen&1U) || !equal_number(&r,1)) return NULL;
            seen|=1U;
        } else if (!strcmp(key,"code")) {
            if (seen&2U) return NULL;
            code=text(&r);
            if (!code) return NULL;
            seen|=2U;
        } else if (!strcmp(key,"next_offset")) {
            if ((seen&4U) || !number(&r,&offset) || offset>A3PV_MAX_BYTES) return NULL;
            seen|=4U;
        } else return NULL;
    } while (take(&r,','));
    if (!take(&r,'}') || r.p!=r.end || !code) return NULL;
    for (i=0;i<sizeof(errors)/sizeof(errors[0]);++i) {
        if (errors[i].http==rx.status && !strcmp(errors[i].code,code) &&
            seen==(errors[i].offset ? 7U : 3U) && (errors[i].offset!=2U || offset)) return errors[i].code;
    }
    return NULL;
}

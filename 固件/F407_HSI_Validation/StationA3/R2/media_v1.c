/* Lab-only pull adapter. All FatFs operations run on the station owner.
 * No implicit enrollment: a missing marker is never rebuilt over an album. */
#if !defined(A3_BRIDGE_LAB) || !defined(A3_FIXTURE) || !defined(A3_MEDIA_LAB)
#error Only build with the isolated control + photo fixture
#endif
#include "media_v1.h"
#include "a3_codec.h"
#include "a3_link.h"
#include "a3_schedule.h"
#include "a2_air.h"
#include "a2_store.h"
#include "station.h"
#include "tf_logic.h"
#include "ff.h"
#include <string.h>
#include <stdio.h>

#define STATE_MARK "0:/W3STATE/MEDIA.BIN"
#define ALBUM "0:/W3PHOTO"
#define PHOTO_MARK ALBUM "/MEDIA.BIN"
#define MARK_LEN 64U
static struct {
    uint8_t binding[MARK_LEN];
    uint32_t pending, group, slot, command, planned;
    const char *source;
    int enabled;
    const char *error;
} media;

void V1Media_Reset(void)
{
    A3PhotoV1_Reset();
    memset(&media,0,sizeof(media));
}

static int stop(const char *why)
{
    V1Media_Reset();
    media.error=why;
    return -1;
}

const char *V1Media_Status(void)
{
    return media.error ? media.error : A3PhotoV1_Status();
}

/* 1 exact-sized marker, 0 missing, -1 unreadable. A partial marker left by
 * an interrupted first enrollment requires review, not in-place repair. */
static int read_mark(const char *path, uint8_t *buf)
{
    FIL f;
    UINT n=0;
    FRESULT fr=f_open(&f,path,FA_READ);
    int ok;
    if (fr==FR_NO_FILE || fr==FR_NO_PATH) return 0;
    if (fr!=FR_OK) return -1;
    ok=f_size(&f)==MARK_LEN && f_read(&f,buf,MARK_LEN,&n)==FR_OK && n==MARK_LEN;
    return f_close(&f)==FR_OK && ok ? 1 : -1;
}

static int create_mark(const char *path,const uint8_t *data)
{
    FIL f;
    UINT n=0;
    int ok;
    uint8_t check[MARK_LEN];
    if (f_open(&f,path,FA_CREATE_NEW|FA_WRITE)!=FR_OK) return 0;
    ok=f_write(&f,data,MARK_LEN,&n)==FR_OK && n==MARK_LEN && f_sync(&f)==FR_OK;
    if (f_close(&f)!=FR_OK || !ok) return 0;
    return read_mark(path,check)==1 && !memcmp(check,data,MARK_LEN);
}

static int empty_album(void)
{
    DIR d;
    FILINFO fi;
    FRESULT fr=f_mkdir(ALBUM);
    int empty;
    if (fr!=FR_OK && fr!=FR_EXIST) return 0;
    if (f_opendir(&d,ALBUM)!=FR_OK) return 0;
    empty=f_readdir(&d,&fi)==FR_OK && !fi.fname[0];
    return f_closedir(&d)==FR_OK && empty;
}

static int permitted(void)
{
    return A3_Writable() && A3Station_CanSeal() && !A3Cam_Busy() && !A3_Current()->queued;
}

static int same_volume(void)
{
    uint8_t b[MARK_LEN];
    return !memcmp(media.binding+4,V1Media_StateEpoch(),16) &&
           !strcmp(A2Air_Device(),(const char *)media.binding+36) &&
           read_mark(STATE_MARK,b)==1 && !memcmp(media.binding,b,MARK_LEN) &&
           read_mark(PHOTO_MARK,b)==1 && !memcmp(media.binding,b,MARK_LEN);
}

int V1Media_Enable(int allow_create)
{
    const char *device=A2Air_Device();
    uint8_t other[MARK_LEN], zero[16]={0};
    uint8_t *b=media.binding;
    int state, album;
    uint32_t after;
    A3Photo last;
    V1Media_Reset();
    if (!permitted() || strcmp(device,"ws_dev_demo") || !memcmp(V1Media_StateEpoch(),zero,16)) return 0;
    after=A3_Current()->uploaded;
    state=read_mark(STATE_MARK,b);
    album=read_mark(PHOTO_MARK,other);
    if (!state && !album && allow_create && !after) {
        if (!empty_album()) { stop("OLD ALBUM"); return 0; }
        memcpy(b,"W3M1",4);
        memcpy(b+4,V1Media_StateEpoch(),16);
        if (!Board_Salt(b+20) || !memcmp(b+20,zero,16) || !memcmp(b+4,b+20,16)) {
            stop("NO RANDOM"); return 0;
        }
        memcpy(b+36,device,strlen(device));
        A3_Put32(b+60,TF_Crc32Update(UINT32_MAX,b,60)^UINT32_MAX);
        if (!create_mark(STATE_MARK,b) || !create_mark(PHOTO_MARK,b)) { stop("BIND ERROR"); return 0; }
    } else if (state!=1 || album!=1 || memcmp(b,other,MARK_LEN) || memcmp(b,"W3M1",4) ||
               memcmp(b+4,V1Media_StateEpoch(),16) || !memcmp(b+20,zero,16) ||
               memcmp(b+36,device,strlen(device)+1U) ||
               A3_Get32(b+60)!=(TF_Crc32Update(UINT32_MAX,b,60)^UINT32_MAX)) {
        stop("MEDIA MISMATCH"); return 0;
    }
    /* No deletion policy yet. Require the preceding committed item to exist. */
    if (after && (A3Cam_Next(after-1U,&last)!=1 || last.id!=after)) { stop("CURSOR MISSING"); return 0; }
    media.enabled=A3PhotoV1_Enable(device,b+20);
    return media.enabled;
}

/* A group intent is immutable and can outlive the 16-command history. If
 * a reset interrupts admission, only an identical intent may reuse the ID. */
static void group_path(char path[32],uint32_t group)
{
    snprintf(path,32,"0:/W3STATE/%08lX.GRP",(unsigned long)group);
}

int V1Media_RecordGroup(uint32_t group,unsigned count,uint32_t command,int scheduled)
{
    char path[32];
    uint8_t b[MARK_LEN]={0}, existing[MARK_LEN];
    int found;
    if (!group || (count!=1 && count!=4) || (command && scheduled)) return 0;
    group_path(path,group);
    memcpy(b,"W3G1",4);
    memcpy(b+4,V1Media_StateEpoch(),16);
    A3_Put32(b+20,group);
    A3_Put32(b+24,command);
    b[28]=(uint8_t)count;
    b[29]=command ? 3U : scheduled ? 2U : 1U;
    A3_Put32(b+60,TF_Crc32Update(UINT32_MAX,b,60)^UINT32_MAX);
    found=read_mark(path,existing);
    if (found) return found==1 && !memcmp(existing,b,MARK_LEN);
    return create_mark(path,b);
}

static int provenance(A3PhotoV1Request *r)
{
    char path[32];
    uint8_t b[MARK_LEN];
    int found;
    group_path(path,r->photo.group);
    found=read_mark(path,b);
    if (!found) { r->source="unknown"; return 1; }
    if (found<0 || memcmp(b,"W3G1",4) || memcmp(b+4,V1Media_StateEpoch(),16) ||
        A3_Get32(b+20)!=r->photo.group || (b[28]!=1 && b[28]!=4) ||
        r->photo.slot>=b[28] || b[29]<1 || b[29]>3 ||
        (b[29]==3)!=(A3_Get32(b+24)!=0) ||
        A3_Get32(b+60)!=(TF_Crc32Update(UINT32_MAX,b,60)^UINT32_MAX)) return 0;
    r->source=b[29]==3 ? "remote" : b[29]==2 ? "scheduled" : "local";
    r->group_count=b[28]; r->command_id=A3_Get32(b+24);
    return 1;
}

int V1Media_Next(A3PhotoV1Request *request)
{
    int rc;
    if (!request) return -1;
    memset(request,0,sizeof(*request));
    if (!media.enabled) return 0;
    if (!A3_Writable()) return stop("NO STATE");
    if (!permitted() || !V1Media_ControlReady() || A2Store_Count()) return 0;
    rc=A3PhotoV1_Step(Board_Now(),A3_Current()->uploaded,request);
    if (rc==1) {
        /* INIT, STATUS and COMPLETE can each return the full signed-off
         * metadata. Read the expected origin locally for all three. */
        if (!same_volume() || (request->op!=A3PV_CHUNK && !provenance(request))) {
            memset(request,0,sizeof(*request));
            return stop("RECHECK MEDIA");
        }
        /* A read may consume the rest of the safe interval. Defer this
         * offer without disabling an otherwise healthy album. */
        if (!A3Station_CanSeal()) {
            (void)A3PhotoV1_Reply(Board_Now(),request->ticket,NULL);
            memset(request,0,sizeof(*request));
            return 0;
        }
        media.pending=request->ticket;
        media.group=request->photo.group; media.slot=request->photo.slot;
        media.command=request->command_id; media.planned=request->group_count;
        media.source=request->source;
    } else if (rc<0) media.pending=0;
    return rc;
}

uint32_t V1Media_Pending(void) { return media.pending; }

/* The source record may change while a completed reply waits for safe I/O. */
static int same_origin(void)
{
    A3PhotoV1Request check={A3PV_INIT};
    check.photo.group=media.group; check.photo.slot=media.slot;
    return media.source && provenance(&check) && !strcmp(check.source,media.source) &&
           check.group_count==media.planned && check.command_id==media.command;
}

int V1Media_Reply(uint32_t ticket,const A3PhotoV1Response *reply)
{
    if (!media.enabled || !ticket || ticket!=media.pending) return 0;
    if (!A3_Writable()) return stop("NO STATE");
    if (!permitted() || !V1Media_ControlReady() || A2Store_Count()) return 2;
    if (reply && reply->state==A3PV_DONE) {
        if (!same_volume() || !same_origin()) return stop("MEDIA MISMATCH");
        if (!A3Station_CanSeal()) return 2;
    }
    media.pending=0;
    return A3PhotoV1_Reply(Board_Now(),ticket,reply);
}

int V1Media_Error(uint32_t ticket,unsigned status,const char *code)
{
    A3PhotoV1Response r={A3PV_CONFLICT};
    if (!media.enabled || !ticket || ticket!=media.pending) return 0;
    if (!code) return stop("BAD RESPONSE");
    if (status==404 && !strcmp(code,"upload_not_found")) {
        r.state=A3PV_EXPIRED;
        return V1Media_Reply(ticket,&r);
    }
    if ((status==409 && !strcmp(code,"offset_mismatch")) ||
        (status==422 && !strcmp(code,"chunk_digest_mismatch")) ||
        status==429 || (status==503 && strcmp(code,"damaged_file")))
        return V1Media_Reply(ticket,NULL);
    if (status==409) {
        r.state=A3PV_CONFLICT;
        return V1Media_Reply(ticket,&r);
    }
    if (status==507) return stop("STORAGE FULL");
    if (status==422) return stop("INVALID IMAGE");
    return stop("CHECK SERVICE");
}

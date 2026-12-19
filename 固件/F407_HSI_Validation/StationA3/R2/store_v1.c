/* Keep r1 helpers, but never fall back to an older command watermark when
 * the newest sector is ambiguous. A3S2 is a one-way LAB format on RAM FAT. */
#include "control_v1.h"
#include "a3_link.h"
#include "a3_codec.h"
#include "../Src/a3_state.c"
#include <stddef.h>

typedef char LayoutCheck[sizeof(A3State)==108 && sizeof(V1Result)==20 &&
    sizeof(V1Journal)==364 && offsetof(V1Journal,last)==336 ? 1 : -1];

int V1GroupError(void) { return fail("GROUP WRITE"); }
int V1AdmissionError(void) { return fail("L RECHECK"); }

static int consistent(const A3State *s, const V1Journal *j)
{
    unsigned i, k;
    static const uint8_t zero[16]={0};
    const V1Result *r=j->recent;
    if (!A3State_Valid(&s->cfg) || !s->nextId || s->queued>A3_JOBS ||
        !memcmp(j->epoch,zero,16) || j->unconfirmed>1U) return 0;
    for (i=0;i<s->queued;++i) {
        const A3Job *job=&s->jobs[i];
        if (!job->id || (job->count!=1 && job->count!=4) || job->slot>=job->count ||
            job->attempt>=3 || job->id>=s->nextId || (i && s->jobs[i-1].id>=job->id)) return 0;
    }
    for (k=0;k<V1_KEEP;++k) {
        const V1Result *a=&j->recent[k];
        if (a->id && ((k && a->id>=j->recent[k-1].id) || !a->code || a->code>13 ||
            !a->op || !strchr("CL14",a->op) || a->progress>12 || a->mask>15)) return 0;
    }
    if (!r->id) return !j->unconfirmed;
    if (r->op!=j->last[0] || r->id!=A3_Get32(j->last+5)) return 0;
    if (r->code!=1 && r->code!=8) return 1;
    if (!r->task || j->unconfirmed) return 0;
    if (r->op=='L') return 1;
    for (i=0;i<s->queued;++i) if (s->jobs[i].id==r->task)
        return s->jobs[i].count==r->op-'0' && r->mask==((1U<<s->jobs[i].slot)-1U);
    return 0;
}

int V1Save(const A3State *s,const V1Journal *j)
{
    UINT wrote=0;
    int ok;
    if (error) return 0;
    if (!consistent(s,j)) return fail("STATE INVALID");
    if (!rows || rows>=1024U) {
        if (index_no>=TF_NAME_MAX_INDEX) return fail("CFG LIMIT");
        name(++index_no);
        rows=0;
    }
    if (f_open(&file,path,rows ? FA_READ|FA_WRITE : FA_CREATE_NEW|FA_WRITE)!=FR_OK)
        return fail("CFG WRITE");
    ok=f_size(&file)==rows*SECTOR && (!rows || (get((rows-1U)*SECTOR,check) && !memcmp(check,page,SECTOR)));
    if (!ok || f_tell(&file)!=rows*SECTOR) { (void)f_close(&file); return fail("CFG CHANGED"); }
    memset(page,0,sizeof(page));
    memcpy(page,"A3S2",4);
    memcpy(page+4,A2Air_Device(),strlen(A2Air_Device()));
    memcpy(page+32,s,sizeof(*s));
    memcpy(page+140,j,sizeof(*j));
    A3_Put32(page+508,checksum());
    ok=f_write(&file,page,SECTOR,&wrote)==FR_OK && wrote==SECTOR && f_sync(&file)==FR_OK;
    if (f_close(&file)!=FR_OK || !ok) return fail("CFG SYNC");
    if (f_open(&file,path,FA_READ)!=FR_OK) return fail("CFG OPEN");
    ok=f_size(&file)==(rows+1U)*SECTOR && get(rows*SECTOR,check) && !memcmp(page,check,SECTOR);
    if (f_close(&file)!=FR_OK || !ok) return fail("CFG VERIFY");
    ++rows;
    return 1;
}

int V1Load(A3State *s,V1Journal *j)
{
    FRESULT fr;
    uint32_t bytes;
    int ok;
    rows=0; error=NULL;
    memset(j,0,sizeof(*j));
    if (strcmp(A2Air_Device(),"ws_dev_demo")) return fail("LAB ONLY");
    fr=f_mkdir(DIRNAME);
    if (fr!=FR_OK && fr!=FR_EXIST) return fail("CFG MKDIR");
    if (!previous(UINT32_MAX,&index_no)) return 0;
    if (index_no) {
        name(index_no);
        if (f_open(&file,path,FA_READ)!=FR_OK) return fail("CFG OPEN");
        bytes=f_size(&file);
        ok=bytes>=SECTOR && !(bytes%SECTOR) && get(bytes-SECTOR,page);
        if (f_close(&file)!=FR_OK || !ok || checksum()!=A3_Get32(page+508)) return fail("STATE DAMAGED");
        if (memcmp(page+4,A2Air_Device(),strlen(A2Air_Device())+1)) return fail("CFG STATION");
        memcpy(s,page+32,sizeof(*s));
        if (!memcmp(page,"A3S2",4)) {
            memcpy(j,page+140,sizeof(*j));
            return consistent(s,j) ? 1 : fail("STATE INVALID");
        }
        if (memcmp(page,"A3S1",4)) return fail("CFG FORMAT");
    }
    if (!Board_Salt(j->epoch)) return fail("NO RANDOM");
    return V1Save(s,j);
}

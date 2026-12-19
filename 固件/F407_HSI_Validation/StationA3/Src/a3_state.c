/* Exactly one writer. One new state segment per mount, read back each
 * snapshot. Never open an old segment for write, even after a short write. */
#include "a3_state.h"
#include "a2_air.h"
#include "tf_logic.h"
#include "ff.h"
#include <string.h>
#define DIRNAME "0:/W3STATE"
#define SECTOR 512U
static char path[32];
static FIL file;
static uint8_t page[SECTOR], check[SECTOR];
static uint32_t index_no, rows;
static const char *error;
typedef char SnapshotFits[sizeof(A3State)<=476 ? 1 : -1];
const char *A3State_Error(void) { return error; }
static int fail(const char *s) { error=s; return 0; }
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
    if (!c->version || c->sample_s<10 || c->sample_s>3600 ||
        !c->upload_min || c->upload_min>120 || c->dark_s<15 || c->dark_s>3600 ||
        c->brightness<5 || c->brightness>100 || c->count>4) return 0;
    for(i=0;i<c->count;i++)
        if(c->minute[i]>=1440 || (i && c->minute[i]<=c->minute[i-1])) return 0;
    return 1;
}
static void name(uint32_t id)
{
    memcpy(path,DIRNAME "/",sizeof(DIRNAME));
    TF_NameMake(path+sizeof(DIRNAME),"SC",id);
}
static int previous(uint32_t before,uint32_t *id)
{
    DIR dir; FILINFO info; FRESULT fr;
    int32_t n;
    *id=0;
    if(f_opendir(&dir,DIRNAME)!=FR_OK) return fail("CFG DIR");
    while((fr=f_readdir(&dir,&info))==FR_OK && info.fname[0]){
        n=TF_NameIndex(info.fname,"SC");
        if(n>0 && (uint32_t)n<before && (uint32_t)n>*id) *id=(uint32_t)n;
    }
    if(f_closedir(&dir)!=FR_OK || fr!=FR_OK) return fail("CFG SCAN");
    return 1;
}
static uint32_t checksum(void) {return TF_Crc32Update(0xffffffffU,page,508)^0xffffffffU;}
static int get(uint32_t off,uint8_t *dst)
{
    UINT n;
    return f_lseek(&file,off)==FR_OK && f_tell(&file)==off &&
           f_read(&file,dst,SECTOR,&n)==FR_OK && n==SECTOR;
}
int A3State_Load(A3State *s)
{
    uint32_t id,crc,n;
    A3State tmp;
    FRESULT fr=f_mkdir(DIRNAME);
    rows=0; error=NULL;
    if(!A2Air_Device()[0] || strlen(A2Air_Device())>27U) return fail("CFG DEVICE");
    if(fr!=FR_OK && fr!=FR_EXIST) return fail("CFG MKDIR");
    if(!previous(0xffffffffU,&id)) return 0;
    index_no=id;
    if(!id) return 1;
    do {
        name(id);
        if(f_open(&file,path,FA_READ)!=FR_OK) return fail("CFG OPEN");
        n=f_size(&file)/SECTOR;
        while(n) {
            if(!get(--n*SECTOR,page)){ (void)f_close(&file); return fail("CFG READ"); }
            memcpy(&crc,page+508,4);
            if(crc!=checksum()) continue;
            if(f_close(&file)!=FR_OK) return fail("CFG CLOSE");
            if(memcmp(page,"A3S1",4) || memcmp(page+4,A2Air_Device(),strlen(A2Air_Device())+1))
                return fail("CFG STATION");
            memcpy(&tmp,page+32,sizeof(tmp));
            if(!A3State_Valid(&tmp.cfg) || tmp.queued>A3_JOBS || !tmp.nextId)
                return fail("CFG INVALID");
            *s=tmp;
            return 1;
        }
        if(f_close(&file)!=FR_OK) return fail("CFG CLOSE");
        if(!previous(id,&id)) return 0;
    } while(id);
    return fail("CFG DAMAGED");
}
int A3State_Save(const A3State *s)
{
    UINT n;
    uint32_t crc;
    int ok;
    if(error) return 0;
    if(!s || !A3State_Valid(&s->cfg) || s->queued>A3_JOBS || !s->nextId ||
       strlen(A2Air_Device())>27U) return fail("CFG INVALID");
    if(!rows || rows>=1024U) {
        if(index_no>=TF_NAME_MAX_INDEX) return fail("CFG LIMIT");
        name(++index_no);
        rows=0;
    }
    if(f_open(&file,path,rows ? (FA_READ|FA_WRITE) : (FA_CREATE_NEW|FA_WRITE))!=FR_OK)
        return fail("CFG WRITE");
    if(f_size(&file)!=rows*SECTOR || (rows && (!get((rows-1U)*SECTOR,check) || memcmp(check,page,SECTOR)))) {
        (void)f_close(&file);
        return fail("CFG CHANGED");
    }
    memset(page,0,SECTOR);
    memcpy(page,"A3S1",4);
    memcpy(page+4,A2Air_Device(),strlen(A2Air_Device()));
    memcpy(page+32,s,sizeof(*s));
    crc=checksum(); memcpy(page+508,&crc,4);
    ok=f_tell(&file)==rows*SECTOR && f_write(&file,page,SECTOR,&n)==FR_OK && n==SECTOR && f_sync(&file)==FR_OK;
    if(f_close(&file)!=FR_OK || !ok) return fail("CFG SYNC");
    if(f_open(&file,path,FA_READ)!=FR_OK) return fail("CFG VERIFY");
    ok=f_size(&file)==(rows+1U)*SECTOR && get(rows*SECTOR,check) && !memcmp(page,check,SECTOR);
    if(f_close(&file)!=FR_OK || !ok) return fail("CFG VERIFY");
    rows++;
    return 1;
}

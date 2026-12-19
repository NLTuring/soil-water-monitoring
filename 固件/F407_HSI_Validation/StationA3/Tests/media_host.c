/* Only the simulated DMA source and the transport boundary are replaced.
 * The camera writer, image index, configuration and cursor all use RAM FAT. */
#include <stdint.h>
static int peer_frame(uint32_t *bytes);
#define disk_write ram_write
#define main control_fixture_main
#define A2Store_Count fixture_count
#define A2Upload_Request fixture_request
#include "control_host.c"
#undef A2Store_Count
#undef A2Upload_Request
uint32_t A2Store_Count(void);
void A2Upload_Request(void);
#undef main
#undef disk_write
#include "media_v1.h"

/* Force only the selected new state sector to fail before it is copied. */
static int reject_state;
DRESULT disk_write(BYTE drive,const BYTE *buf,DWORD sector,UINT count)
{
    if (reject_state && count && !memcmp(buf,"A3S2",4)) return RES_ERROR;
    return ram_write(drive,buf,sector,count);
}

static char **paths;
/* A2Upload_Poll owns the real S1 queue. Only the modem is simulated. */
static char outbound[321], incoming[64], receipt[64];
static int published;
void Board_Line(unsigned row,const char *text,int alert) { (void)row;(void)text;(void)alert; }
int A3GPS_Ack(const char *msg) { (void)msg;return 0; }
int A2Air_Init(void) { return 1; }
void A2Air_Poll(uint32_t now) { assert(now==tick); }
uint32_t A2Air_Session(void) { return session; }
const char *A2Air_State(void) { return "LAB"; }
int A2Air_Send(const char *payload)
{
    assert(!published && !outbound[0] && strlen(payload)<=320U);
    strcpy_s(outbound,sizeof(outbound),payload);published=1;return 1;
}
int A2Air_Result(void) { int ok=published;published=0;return ok; }
static int pop(char out[64],char in[64])
{
    if(!in[0]) return 0;
    strcpy_s(out,64,in);in[0]=0;return 1;
}
int A2Air_Read(char out[64]) { return pop(out,receipt); }
int A3Air_Down(char out[64]) { return pop(out,incoming); }

static void soil(unsigned first)
{
    unsigned i;
    StationRecord row={0};
    if(first==1U) {
        ++session;A2Upload_Init(tick);
        assert(StationLog_Begin() && A2Upload_Mount());
    }
    assert(!A2Store_Count());
    for(i=0;i<6U;++i) {
        row.boot=boot;row.seq=first+i;row.utc=i ? utc-60U+i*10U : 0U;
        row.uptime_ms=row.seq*10000U;row.water_x10=401;row.temp_x10=224;row.ec=510;row.ph_x10=70;
        assert(StationLog_Write(&row));A3Upload_Appended();
    }
    A2Upload_Request();
    assert(A2Upload_Poll(tick,1,can_io) && !outbound[0]);
    assert(!A3Upload_Unsealed() && A2Store_Count()==1U);
}

static void hide_origin(unsigned group)
{
    char src[40];
    const char *saved="0:/W3STATE/SAVED.GRP";
    snprintf(src,sizeof(src),"0:/W3STATE/%08X.GRP",group);
    assert(f_rename(src,saved)==FR_OK);
}

static int peer_frame(uint32_t *bytes)
{
    FILE *fp;
    assert(fake_shots>=1 && fake_shots<=9);
    assert(!fopen_s(&fp,paths[(fake_shots-1U)%4U],"rb"));
    *bytes=(uint32_t)fread(RAW,1,FRAME_BYTES,fp);
    assert(*bytes && fgetc(fp)==EOF && !ferror(fp) && !fclose(fp));
    return 1;
}

static void hex(const uint8_t *data,unsigned n)
{
    char text[2*A3PV_BLOCK+1];
    const char *alphabet="0123456789abcdef";
    unsigned i;
    assert(n<=A3PV_BLOCK);
    for (i=0;i<n;++i) {
        text[i*2]=alphabet[data[i]>>4]; text[i*2+1]=alphabet[data[i]&15];
    }
    text[n*2]=0; fputs(text,stdout);
}
static void unhex(uint8_t *out,const char *s,unsigned n)
{
    unsigned i,v;
    assert(strlen(s)==2U*n);
    for(i=0;i<n;++i) { assert(sscanf_s(s+2*i,"%2x",&v)==1);out[i]=(uint8_t)v; }
}

static void offer(void)
{
    A3PhotoV1Request r;
    int result=V1Media_Next(&r);
    if (result!=1) { printf("%d %s\n",result,V1Media_Status());return; }
    printf("%u %lu %s %s ",r.op,(unsigned long)r.ticket,r.device_id,r.upload_id?r.upload_id:"-");
    hex(r.media_epoch,16);
    printf(" %lu %lu %lu %lu %lu %08lx ",(unsigned long)r.photo.id,(unsigned long)r.photo.group,
        (unsigned long)r.photo.slot,(unsigned long)r.photo.utc,(unsigned long)r.photo.bytes,(unsigned long)r.photo.crc);
    hex(r.sha256,32);
    printf(" %lu %lu %lu",(unsigned long)r.chunk_bytes,(unsigned long)r.offset,(unsigned long)r.length);
    printf(" %s %lu %lu",r.source?r.source:"-",(unsigned long)r.group_count,(unsigned long)r.command_id);
    if (r.length) { putchar(' '); hex(r.chunk_sha256,32);putchar(' ');hex(r.data,r.length); }
    putchar('\n');
}

/* Private test pipe, not a proposed HTTP wire format. */
static int response(char *line)
{
    A3PhotoV1Response r={0};
    A3PhotoV1Receipt f={0};
    uint8_t epoch[16],sha[32];
    char *ctx=NULL, *fields[14];
    unsigned n=0;
    char *s=strtok_s(line," ",&ctx);
    while(s && n<14) {fields[n++]=s;s=strtok_s(NULL," ",&ctx);}
    assert(!s && (n==1 || n==6 || n==13));
    if (n==1) return V1Media_Reply(strtoul(fields[0],NULL,10),NULL);
    r.state=(A3PhotoV1State)strtoul(fields[1],NULL,10);
    r.upload_id=fields[2]; r.next_offset=strtoul(fields[3],NULL,10);
    r.chunk_bytes=strtoul(fields[4],NULL,10); r.bytes=strtoul(fields[5],NULL,10);
    if(n==13) {
        f.device_id=fields[6];unhex(epoch,fields[7],16);f.media_epoch=epoch;
        f.photo_id=strtoul(fields[8],NULL,10);f.group=strtoul(fields[9],NULL,10);
        f.slot=strtoul(fields[10],NULL,10);f.crc32=strtoul(fields[11],NULL,16);
        unhex(sha,fields[12],32);f.sha256=sha;r.receipt=&f;
    }
    return V1Media_Reply(strtoul(fields[0],NULL,10),&r);
}

static void verify_sources(void)
{
    unsigned i;
    static uint8_t bytes[A3PV_BLOCK],disk[A3PV_BLOCK];
    for (i=0;i<4;++i) {
        FILE *fp; A3Photo p; uint32_t off=0;
        assert(A3Cam_History(3-i,&p) && p.slot==i && p.id==i+1);
        assert(!fopen_s(&fp,paths[i],"rb"));
        while (off<p.bytes) {
            unsigned count=p.bytes-off>A3PV_BLOCK ? A3PV_BLOCK : p.bytes-off;
            assert(fread(bytes,1,count,fp)==count && A3Cam_Read(&p,off,disk,count));
            assert(!memcmp(bytes,disk,count)); off+=count;
        }
        assert(fgetc(fp)==EOF && !ferror(fp) && !fclose(fp));
    }
}

int main(int argc,char **argv)
{
    char line[512];
    assert(argc==5);paths=argv+1;
    setvbuf(stdout,NULL,_IONBF,0);
    restart(1);
    while(fgets(line,sizeof(line),stdin)) {
        unsigned x=(unsigned)strtoul(line+1,NULL,10);
        line[strcspn(line,"\r\n")]=0;
        switch(line[0]) {
        case 'N': {
            const char *frame;
            tick+=x;frame=A3Link_Next(tick);
            if(frame) A3Link_Sent(tick);
            puts(frame?frame:"-");continue;
        }
        case 'I': A3Link_Input(line+1);break;
        case 'M': A3_Mount(0);++boot;restart(x);break;
        case 'R': A3Link_Start(++session);break;
        case 'P': while(x--){tick+=5;A3_Poll(tick,can_io);}break;
        case 'H':
            fail_sync=1;
            assert(!A3_Shoot(1) && !A3_Writable() && !A3_Current()->queued);
            assert(A3State_Error() && !strcmp(A3State_Error(),"GROUP WRITE"));
            break;
        case 'C': assert(A3_Shoot(1)==1);break;
        case 'T': {
            A3Config c=*A3_Config();
            c.count=1; c.minute[0]=(uint16_t)((utc/60U+480U)%1440U);
            c.minute[1]=c.minute[2]=c.minute[3]=0;
            assert(A3_Apply(&c)==1);
            break;
        }
        case 'F': fail_sync=1;break;
        case 'K': { A3Config c=*A3_Config();c.brightness=65;assert(!A3_Apply(&c));break; }
        case 'J': reject_state=x;break;
        case 'U': printf("%d %lu %u\n",A3_Writable(),(unsigned long)A3_Current()->uploaded,fail_sync);continue;
        case 'G': {
            unsigned long ticket;unsigned status;char code[48];
            assert(sscanf_s(line+1,"%lu %u %47s",&ticket,&status,code,(unsigned)sizeof(code))==3);
            printf("%d\n",V1Media_Error(ticket,status,code));continue;
        }
        case 'B': can_io=x;break;
        case 'S': soil(x);break;
        case 'a': assert(!receipt[0]);strcpy_s(receipt,sizeof(receipt),line+1);break;
        case 'i': assert(!incoming[0]);strcpy_s(incoming,sizeof(incoming),line+1);break;
        case 'n':
            tick+=x;assert(A2Upload_Poll(tick,1,can_io));
            printf("%lu %s\n",(unsigned long)A2Store_Count(),outbound[0]?outbound:"-");
            outbound[0]=0;continue;
        case 'h': hide_origin(x);break;
        case 'x': {
            char path[40]; FIL f; UINT n;
            snprintf(path,sizeof(path),"0:/W3STATE/%08X.GRP",x);
            assert(f_open(&f,path,FA_CREATE_NEW|FA_WRITE)==FR_OK);
            assert(f_write(&f,"bad",3,&n)==FR_OK && n==3 && f_close(&f)==FR_OK);break;
        }
        case 'E': {
            int enabled=V1Media_Enable(x);
            printf("%d %s\n",enabled,V1Media_Status());continue;
        }
        case 'D': tick+=x;offer();continue;
        case 'A': printf("%d\n",response(line+1));continue;
        case 'Q': printf("%lu %u %u %s\n",(unsigned long)A3_Current()->uploaded,
                      fake_shots,A3_Current()->queued,V1Media_Status());continue;
        case 'L': { A3Config c=*A3_Config();c.brightness=(uint8_t)x;assert(A3_Apply(&c));break; }
        case 'V': verify_sources();break;
        case 'X': assert(f_rename("0:/W3PHOTO/MEDIA.BIN","0:/W3PHOTO/MOVED.BIN")==FR_OK);break;
        case 'Y': assert(f_rename("0:/W3STATE/MEDIA.BIN","0:/W3STATE/MOVED.BIN")==FR_OK);break;
        case 'Z': assert(f_rename("0:/W3PHOTO/MOVED.BIN","0:/W3PHOTO/MEDIA.BIN")==FR_OK);break;
        default:assert(0);
        }
        puts("OK");
    }
    return 0;
}

/* Virtual time, transport and one frozen batch. Exercise timeouts which
 * cannot be tested with the success-only in-memory broker. */
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "station.h"
#include "a2_store.h"
#include "a2_wire.h"
#include "a2_upload.h"
#include "a2_air.h"

static A2Batch b;
static uint32_t tick,session,pending;
static unsigned cap,query,frames,old,slot_count[40],too_few;
static char reply[64],status[200];
static int tx,mode;
enum { OLD, LOSS, FAULT };
static uint32_t result_at, last_tx;
const char *A2Air_Device(void){return "demo";}
uint32_t A2Air_Session(void){return session;}
const char *A2Air_State(void){return session?"ONLINE":"OFFLINE";}
int A2Air_Init(void){return 1;}
void A2Air_Poll(uint32_t t){assert(t == tick);}
uint32_t Board_Now(void){return tick;}
void Board_Line(unsigned row,const char *text,int alert){
    assert(row<12 && strlen(text)<=20);(void)alert;
}
void Board_Print(const char *line){
    if(!strncmp(line,"[A2]",4))snprintf(status,sizeof(status),"%s",line);
    if(strstr(line,"PROBE_LOW"))++too_few;
}
const char *A2Store_Error(void){return "OK";}
uint32_t A2Store_Count(void){return pending;}
int A2Store_Begin(const char *device){return !strcmp(device,"demo");}
int A2Store_Seal(void){return 1;}
int A2Store_Get(uint32_t i,A2Batch *out){assert(pending&&!i); *out=b;return 1;}
int A2Store_Ack(uint32_t i,uint64_t mask,uint32_t valid){
    assert(!i&&pending);
    b.mask|=mask; b.valid=valid;
    if(b.mask==0xffffffffffULL)pending=0;
    return 1;
}
int A2Air_Result(void){
    if(!tx||tick!=result_at)return 0;
    tx=0;
    return 1;
}
int A2Air_Read(char out[64]){
    if(!*reply)return 0;
    memcpy(out,reply,strlen(reply)+1U);*reply=0;return 1;
}
static void ack(const char *s){snprintf(reply,sizeof(reply),"%s",s);}
int A2Air_Send(const char *msg){
    unsigned n;
    char sample[321];
    assert(!tx && !*reply && session);
    assert(!last_tx || tick-last_tx>=700U);
    last_tx=tick;tx=1;result_at=tick+10U;
    if(strstr(msg,"soil_cap")){
        ++cap;
        if(mode==OLD){ ++old; if(old==1)ack("S1_CAP:other:40:320"); }
        else ack("S1_CAP:demo:40:320"); /* arrives before PUBACK */
    }else if(strstr(msg,"soil_end")){
        ++query;
        assert(mode!=OLD);
        if(query==1) ack("S1:0000000100000001:40:0:0:0000000000");
        else if(mode==FAULT)ack("S1:0000000100000001:40:40:37:ffffffffff");
        else if(query==2) { /* no S1 */ }
        else if(query==3)ack("S1:0000000200000001:40:40:40:ffffffffff"); /* foreign */
        else if(query==4)ack("S1:0000000100000001:40:37:37:1fffffffff");
        else ack("S1:0000000100000001:40:40:40:ffffffffff");
    }else{
        assert(mode!=OLD);
        for(n=0;n<40;n++){
            assert(A2Wire_Sample(sample,"demo",b.id,n,40,&b.rows[n]));
            if(!strcmp(msg,sample))break;
        }
        assert(n<40 && !(b.mask & (1ULL<<n)));
        slot_count[n]++;frames++;
    }
    return 1;
}
static void run(unsigned ms){while(ms--){++tick;assert(A2Upload_Poll(tick,1,1));}}
static void start(int test){
    unsigned i;
    mode=test; tick=0xfffff000U; last_tx=0; tx=0; *reply=0;
    cap=query=frames=old=too_few=0; session=pending=1;
    memset(&b,0,sizeof(b)); memset(slot_count,0,sizeof(slot_count));
    memcpy(b.id,"0000000100000001",17);
    b.total=40;
    for(i=0;i<40;++i){
        b.rows[i].seq=i+1;b.rows[i].boot=1;
        if(mode==FAULT&&i>=37)b.rows[i].error=1;
    }
    A2Upload_Init(tick);
    assert(A2Upload_Mount());
}
int main(void){
    unsigned i;
    start(OLD);run(95000);A2Upload_Status();
    assert(old==3 && !frames && !query && pending && strstr(status,"NO CAP"));
    puts("PASS old service, foreign CAP, capped retry and tick wrap: no sample sent");
    start(LOSS);run(41000);
    assert(pending && frames==40 && !b.mask);
    run(34000);
    assert(!pending && frames==43 && query==5 && cap==1 && !too_few);
    for(i=0;i<40;i++)assert(slot_count[i]==(i<37?1U:2U));
    puts("PASS early reply, PUBACK without S1, foreign batch, two queries then 37/40: only missing 3 retried");
    start(FAULT);run(90000);
    assert(!pending && too_few==1 && query==2 && frames==40);
    puts("PASS 40 saved / 37 valid: signal low quality without endlessly publishing failed samples");
    return 0;
}

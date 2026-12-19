/* Pipe driver for the public ws_dev_demo fixture. Keep its RAM FatFs, anchor,
 * admission assertions, start counter and real G2 implementation intact. */
#if !defined(A3_FIXTURE) || !defined(A3_BRIDGE_LAB) || !defined(A3_MEDIA_LAB)
#error Only the isolated R2 host build is supported
#endif
#define main device_control_selftest_main
#include "Tests/Next/control_host.c"
#undef main

static int valid_salt(const char *text)
{
    return text && strlen(text)==32 && strspn(text,"0123456789abcdefABCDEF")==32 &&
           strspn(text,"0")<32;
}

static int decimal(const char *text,uint32_t *out)
{
    uint32_t value=0;
    if (!text || !*text) return 0;
    for (; *text; ++text) {
        unsigned digit=(unsigned)(*text-'0');
        if (digit>9 || value>(UINT32_MAX-digit)/10U) return 0;
        value=value*10U+digit;
    }
    *out=value;
    return 1;
}

static void stats(void)
{
    const R2Permit *p=&journal.permit;
    unsigned i;
    /* pack() updates clock state. Read the busy bit at its source instead. */
    printf("{\"starts\":%d,\"invoked\":%d,\"high\":%u,\"local\":%u,\"n\":%u,\"phase\":%d,"
           "\"unconfirmed\":%d,\"boot\":%u,\"busy\":%d,\"ready\":%d,\"proven\":%u,"
           "\"installed\":%u,\"checked\":%u,\"permit_ok\":%u,\"prior\":%u,\"review\":%d,"
           "\"nextId\":%u,\"up\":%u,\"down\":%u,\"generation\":%u,\"highest_n\":%u,"
           "\"cmd\":%u,\"recent_code\":%d,\"recent_task\":%u,\"waiting\":%d,\"dirty\":%d,"
           "\"planned\":%u,\"op\":%u,\"u\":%u,\"d\":%u,\"p\":%u,\"tick\":%u,\"salt\":\"",
           starts,invoked,anchor.high,p->local,p->n,p->phase,
           journal.unconfirmed,ctrl.boot,A3GPS_Busy(),ctrl.ready,ctrl.proven,
           ctrl.installed,ctrl.checked,ctrl.permit_ok,ctrl.prior,p->review,
           current.nextId,ctrl.up,ctrl.down,anchor.generation,anchor.highest_n,
           command_of(p),journal.recent->code,journal.recent->task,ctrl.waiting,ctrl.dirty,
           ctrl.planned,ctrl.op,ctrl.u,ctrl.d,ctrl.p,tick);
    for (i=0;i<sizeof(ctrl.salt);++i) printf("%02x",(unsigned)ctrl.salt[i]);
    puts("\"}");
}

static int handle_line(char *line)
{
    const char *sep=" \t\r\n";
    const char *cmd=strtok(line,sep);
    const char *a=strtok(NULL,sep);
    const char *b=strtok(NULL,sep);
    uint32_t value;
    if (!cmd || strtok(NULL,sep)) {
        puts("ERR");
    } else if (!strcmp(cmd,"QUIT") && !a) {
        puts("OK");
        return 1;
    } else if (!strcmp(cmd,"SEED") && valid_salt(a) && !b) {
        memcpy(row[1].salt,a,sizeof(row[1].salt));
        seed();
        puts("OK");
    } else if (!strcmp(cmd,"REMOUNT") && decimal(a,&value) && value>=2 && !b) {
        boot(value);
        puts("OK");
    } else if (!ctrl.boot) {
        puts("ERR");
    } else if (!strcmp(cmd,"BOOT") && decimal(a,&value) && value>=2 && valid_salt(b)) {
        memcpy(row[22].salt,b,sizeof(row[22].salt));
        boot(value);
        activate(value);
        puts("OK");
    } else if (!strcmp(cmd,"TIME") && !b && decimal(a,&value)) {
        tick=value;
        puts("OK");
    } else if (!strcmp(cmd,"IN") && a && !b) {
        A3Link_Input(a);
        puts("OK");
    } else if (!strcmp(cmd,"ACK") && a && !b && A3GPS_Ack(a)) {
        puts("OK");
    } else if (a) {
        puts("ERR");
    } else if (!strcmp(cmd,"NEXT")) {
        const char *wire=A3Link_Next(tick);
        puts(wire ? wire : "-");
        if (wire) A3Link_Sent(tick);
    } else if (!strcmp(cmd,"ADMIT")) {
        int admitted=R2_Admit();
        if (admitted) TEST(G2_NextCommand(tick)==G2_POWER_ON);
        puts(admitted ? "1" : "0");
    } else if (!strcmp(cmd,"INTERRUPT") && R2_Interrupt()) {
        G2_CommandResult(G2_DISABLE_URC,1,tick);
        G2_CommandResult(G2_POWER_OFF,1,tick);
        TEST(G2_NextCommand(tick)==G2_NONE);
        puts("OK");
    } else if (!strcmp(cmd,"REKEY")) {
        A3Link_Start(ctrl.session+1U);
        TEST(ctrl.active);
        puts("OK");
    } else if (!strcmp(cmd,"LOCAL")) {
        TEST(A3_Locate()==1);
        puts("OK");
    } else if (!strcmp(cmd,"COLLECT")) {
        TEST(starts==1 && journal.permit.phase==R2_INTENT);
        G2_CommandResult(G2_POWER_ON,1,tick);
        G2_CommandResult(G2_ENABLE_URC,1,tick);
        collect(12);
        G2_CommandResult(G2_DISABLE_URC,1,tick);
        G2_CommandResult(G2_POWER_OFF,1,tick);
        printf("%u\n",tick);
    } else if (!strcmp(cmd,"OBS")) {
        unsigned i;
        printf("{\"ack\":%u,\"closed\":%u,\"tag\":%u,\"digest\":\"",
               journal.obs.ack,journal.obs.closed,journal.obs.tag);
        for (i=0;i<sizeof(journal.obs.digest);++i) printf("%02x",(unsigned)journal.obs.digest[i]);
        puts("\"}");
    } else if (!strcmp(cmd,"STATS")) {
        stats();
    } else {
        puts("ERR");
    }
    return 0;
}

int main(void)
{
    char line[512];
    int done=0;
    while (!done && fgets(line,sizeof(line),stdin)) {
        if (!strchr(line,'\n') && !feof(stdin)) {
            int ch;
            do { ch=getchar(); } while (ch!='\n' && ch!=EOF);
            puts("ERR");
        } else {
            done=handle_line(line);
        }
        if (fflush(stdout)==EOF) return 1;
    }
    return ferror(stdin) ? 1 : 0;
}

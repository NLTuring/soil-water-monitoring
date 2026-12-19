/* Console commands only. Reuse the real Next owner, RAM FAT32, CAS and
 * counted G2 startup. Never run the embedded vector-based self-test. */
#if !defined(A3_FIXTURE) || !defined(A3_BRIDGE_LAB) || !defined(A3_MEDIA_LAB)
#error Isolated ws_dev_demo host only
#endif
#define main unused_control_selftest
#include "control_host.c"
#undef main
#include <time.h>

static void hex(const uint8_t *p,unsigned len)
{
    while (len--) printf("%02x",(unsigned)*p++);
}

/* Read the first possible new group on an otherwise empty album. A rejected
 * enqueue must leave neither a state change nor a stray provenance file. */
static unsigned group_source(void)
{
    FIL f;
    UINT used;
    uint8_t data[64];
    FRESULT result=f_open(&f,"0:/W3STATE/000001CC.GRP",FA_READ);
    if (result==FR_NO_FILE) return 0;
    TEST(result==FR_OK && f_read(&f,data,sizeof(data),&used)==FR_OK &&
         used==sizeof(data) && f_close(&f)==FR_OK);
    TEST(!memcmp(data,"W3G1",4) && !memcmp(data+4,epoch,16) && A3_Get32(data+20)==460);
    return data[29];
}

static void snapshot(void)
{
    const R2Permit *p=&journal.permit;
    TEST(!strcmp(A2Air_Device(),"ws_dev_demo") && fs.fs_type==FS_FAT32);
    TEST(G2_NextCommand(tick)==G2_NONE && !A3GPS_Busy());
    printf("{\"boot\":%u,\"ms\":%u,\"utc\":%u,\"active\":%d,\"ready\":%d,\"checked\":%u,"
           "\"up\":%u,\"down\":%u,\"op\":%u,\"planned\":%u,\"installed\":%u,\"permit_ok\":%u,"
           "\"starts\":%d,\"invoked\":%d,\"writable\":%d,\"mediaReady\":%d,\"generation\":%u,"
           "\"high\":%u,\"highest_n\":%u,\"last\":%u,\"max_n\":%u,\"unconfirmed\":%u,"
           "\"policy\":%u,\"mask\":%u,\"originalPolicy\":%u,\"cmd\":%u,\"expiry\":%u,"
           "\"requested\":%u,\"local\":%u,\"n\":%u,\"phase\":%u,\"review\":%u,"
           "\"nextId\":%u,\"queued\":%u,\"job\":%u,\"count\":%u,\"groupSource\":%u,"
           "\"minute\":%u,\"version\":%u,\"brightness\":%u,\"uploaded\":%u,\"L\":\"",
           ctrl.boot,tick,StationTime_Utc(),ctrl.active,ctrl.ready,ctrl.checked,
           ctrl.up,ctrl.down,ctrl.op,ctrl.planned,ctrl.installed,ctrl.permit_ok,
           starts,invoked,A3_Writable(),V1Media_ControlReady(),anchor.generation,
           anchor.high,anchor.highest_n,journal.recent->id,journal.highest_n,journal.unconfirmed,
           journal.review_generation,journal.review_mask,p->policy,command_of(p),A3_Get32(p->request+1),
           p->requested,p->local,p->n,p->phase,p->review,
           current.nextId,current.queued,current.jobs[0].id,current.jobs[0].count,group_source(),
           current.lastMinute,current.cfg.version,current.cfg.brightness,current.uploaded);
    hex(p->request,sizeof(p->request));
    printf("\",\"salt\":\""); hex(ctrl.salt,sizeof(ctrl.salt));
    printf("\",\"tip\":\""); hex(anchor.digest,sizeof(anchor.digest));
    puts("\"}");
}

static int valid(const char *s)
{
    return strlen(s)==32 && strspn(s,"0123456789abcdef")==32 && strspn(s,"0")<32;
}

static unsigned state_entries(void)
{
    DIR dir;
    FILINFO info;
    unsigned count=0;
    TEST(f_opendir(&dir,"0:/W3STATE")==FR_OK);
    for (;;) {
        TEST(f_readdir(&dir,&info)==FR_OK);
        if (!info.fname[0]) break;
        ++count;
    }
    TEST(f_closedir(&dir)==FR_OK);
    return count;
}

static unsigned free_clusters(void)
{
    DWORD free_count=0;
    FATFS *mounted=NULL;
    TEST(f_getfree("0:/",&free_count,&mounted)==FR_OK && mounted==&fs);
    return (unsigned)free_count;
}

static int benchmark(unsigned count)
{
    unsigned i,entries_before=0,free_before=0,entries_after,free_after;
#ifdef A3_RAM_BENCH_IO
    uint64_t read_calls,read_sectors,write_calls,write_sectors,sync_calls;
#endif
    double total=0.0,max_us=0.0;
    clock_t all=clock();
    TEST(count && count<=250);
#ifdef A3_RAM_BENCH_IO
    entries_before=state_entries();
    free_before=free_clusters();
    A3_RAM_BENCH_RESET();
#endif
    for (i=0;i<count;++i) {
        clock_t one=clock();
        TEST(V1Save(&current,&journal));
        {
            double us=1000000.0*(double)(clock()-one)/(double)CLOCKS_PER_SEC;
            total+=us; if (us>max_us) max_us=us;
        }
    }
#ifdef A3_RAM_BENCH_IO
    read_calls=a3_ram_bench_io.read_calls;
    read_sectors=a3_ram_bench_io.read_sectors;
    write_calls=a3_ram_bench_io.write_calls;
    write_sectors=a3_ram_bench_io.write_sectors;
    sync_calls=a3_ram_bench_io.sync_calls;
#endif
    {
        double append_ms=1000.0*(double)(clock()-all)/(double)CLOCKS_PER_SEC;
        clock_t mount=clock();
        boot(ctrl.boot+1U);
        TEST(A3_Writable() && R2_Review(epoch,journal.review_generation,journal.review_mask));
        {
            double mount_ms=1000.0*(double)(clock()-mount)/(double)CLOCKS_PER_SEC;
            entries_after=state_entries();
            free_after=free_clusters();
#ifdef A3_RAM_BENCH_IO
            printf("BENCH samples=%u generation=%u avg_append_us=%.1f max_append_us=%.1f batch_ms=%.3f remount_load_ms=%.3f committed_bytes=%u starts=%d files_before=%u files_after=%u files_added=%u data_bytes=%u cluster_bytes=%u free_clusters_before=%u free_clusters_after=%u free_clusters_delta=%d read_calls=%llu read_sectors=%llu read_bytes_est=%llu write_calls=%llu write_sectors=%llu write_bytes_est=%llu sync_calls=%llu sector_io_est_bytes=%llu\n",
                   count,anchor.generation,total/count,max_us,append_ms,mount_ms,anchor.generation*1536U,starts,
                   entries_before,entries_after,entries_after-entries_before,count*1536U,
                   (unsigned)(fs.csize*512U),free_before,free_after,(int)free_after-(int)free_before,
                   (unsigned long long)read_calls,(unsigned long long)read_sectors,(unsigned long long)read_sectors*512ULL,
                   (unsigned long long)write_calls,(unsigned long long)write_sectors,(unsigned long long)write_sectors*512ULL,
                   (unsigned long long)sync_calls,
                   (unsigned long long)(read_sectors+write_sectors)*512ULL);
#else
            printf("BENCH samples=%u generation=%u avg_append_us=%.1f max_append_us=%.1f batch_ms=%.3f remount_load_ms=%.3f committed_bytes=%u starts=%d\n",
                   count,anchor.generation,total/count,max_us,append_ms,mount_ms,anchor.generation*1536U,starts);
#endif
        }
    }
    return 0;
}

int main(void)
{
    char line[384],text[33];
    unsigned id;
    while (fgets(line,sizeof(line),stdin)) {
        TEST(strchr(line,'\n'));
        line[strcspn(line,"\r\n")]=0;
        if (!strcmp(line,"QUIT")) return 0;
        if (!strncmp(line,"SEED ",5) && valid(line+5)) {
            memcpy(row[1].salt,line+5,33);
            seed();
            puts("OK");
        } else if (!ctrl.boot) return 2;
        else if (sscanf(line,"BENCH %u",&id)==1) { benchmark(id); }
        else if (sscanf(line,"BOOT %u %32s",&id,text)==2 && id>1 && valid(text)) {
            boot(id); /* Unmount, discard owner RAM, reload from FAT and CAS. */
            TEST(A3_Writable() && R2_Review(epoch,journal.review_generation,3));
            decode(text,salt);
            A3Link_Start(id);
            fprintf(stderr,"BOOT=%u active=%d authorized=%u review=%u phase=%u n=%u high=%u starts=%d tip=%u\n",ctrl.boot,ctrl.active,authorized,journal.permit.review,journal.permit.phase,journal.permit.n,anchor.high,starts,anchor.generation);
            TEST(ctrl.active == !journal.permit.review);
            puts("OK");
        } else if (!strcmp(line,"REVOKE")) {
            TEST(R2_Review(epoch,8,0) && !ctrl.active && !R2_Admit());
            puts("OK");
        } else if (!strcmp(line,"REAPPROVE")) {
            TEST(!R2_Review(epoch,7,3) && R2_Review(epoch,9,3) && !R2_Admit());
            puts("OK");
        } else if (!strncmp(line,"REKEY ",6) && valid(line+6)) {
            decode(line+6,salt);
            A3Link_Start(ctrl.session+1U);
            TEST(ctrl.active == !journal.permit.review);
            puts("OK");
        } else if (sscanf(line,"TIME %u",&id)==1 && id>=tick) {
            tick=id;
            puts("OK");
        } else if (!strncmp(line,"IN A3.",6)) {
            A3Link_Input(line+3);
            printf("%u\n",ctrl.down);
        } else if (!strcmp(line,"NEXT")) {
            const char *wire=A3Link_Next(tick);
            puts(wire ? wire : "-");
            if (wire) A3Link_Sent(tick);
        } else if (!strcmp(line,"STATS")) snapshot();
        else if (!strcmp(line,"ADMIT")) printf("%d\n",R2_Admit());
        else if (!strcmp(line,"LOCATE")) printf("%d\n",A3_Locate());
        else if (!strcmp(line,"CANCEL")) printf("%d\n",R2_CancelLocal());
        else if (!strcmp(line,"PHOTO")) printf("%d\n",A3_Shoot(1));
        else if (!strcmp(line,"S1")) printf("%d\n",A3_Upload()); /* request only, mock uploader */
        else if (!strcmp(line,"MEDIA")) printf("%d\n",A3_Uploaded(91));
        else if (!strcmp(line,"CONFIG")) {
            A3Config edited=*A3_Config();
            edited.brightness=77;
            printf("%d\n",A3_Apply(&edited));
        } else if (!strcmp(line,"POLL")) {
            A3_Poll(tick,0);
            A3_Poll(tick,1);
            printf("%u\n",current.queued);
        } else return 2;
        if (fflush(stdout)==EOF) return 1;
    }
    return ferror(stdin) ? 1 : 0;
}

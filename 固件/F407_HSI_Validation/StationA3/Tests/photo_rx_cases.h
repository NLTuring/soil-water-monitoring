/* Included only by the file-driven photo_receipt.c host. No peripheral I/O. */
static unsigned read_http(Body *body)
{
    uint32_t status;
    assert(read_item(&status,sizeof(status))==sizeof(status));
    read_body(body);return status;
}

static void success_widths(void)
{
    static const unsigned width[]={11,19,23,64};
    static const unsigned lengths[]={150,155,154,155,475,468,472,473};
    static const char *const origins[]={"remote","local","scheduled","unknown"};
    static const unsigned allowed[]={0xFF,0x06,0xFF,0xF8};
    unsigned j,k,split,op,splits=0,remote=0;
    char site[65],upload[33];uint8_t media[16],hash[32];Body b;
    memset(upload,'a',32);upload[32]=0;memset(media,0xbb,16);memset(hash,0xdd,32);
    for (j=0;j<4;++j) {
        memset(site,'x',width[j]);site[width[j]]=0;
        memset(&q,0,sizeof(q));q.device_id=site;q.ticket=501;q.media_epoch=media;q.sha256=hash;
        q.photo.id=q.photo.group=q.photo.crc=q.photo.utc=UINT32_MAX;q.photo.slot=3;
        q.photo.bytes=A3PV_MAX_BYTES;q.chunk_bytes=A3PV_BLOCK;
        for (k=0;k<8;++k) {
            unsigned status=read_http(&b);
            assert(status==(k==3 ? 202U : 200U) && b.size==lengths[k]+width[j]-11U);
            if (k>=4) {
                q.source=origins[k-4];q.command_id=k==4 ? UINT32_MAX : 0;q.group_count=k==7 ? 0 : 4;
            }
            for (op=1;op<=4;++op) {
                const A3PhotoV1Response *a;
                q.op=(A3PhotoV1Op)op;q.upload_id=op==A3PV_INIT ? NULL : upload;
                a=parse(&b,status,1);
                assert((a!=NULL)==!!(allowed[op-1]&(1U<<k)));
                if (a) {
                    assert((a->receipt!=NULL)==(k>=4));
                    assert(a->next_offset==(k==0 ? 0U : k==1 ? 109872U : 110528U));
                }
                assert(!parse(&b,status==200 ? 202 : 200,11));
            }
            q.op=A3PV_STATUS;q.upload_id=upload;
            for (split=1;split<b.size;++split) {
                assert(V1Receipt_Begin(q.ticket,status,b.size));
                assert(V1Receipt_Feed(q.ticket,b.data,split));
                assert(V1Receipt_Feed(q.ticket,b.data+split,b.size-split));
                assert(V1Receipt_End(&q));
                assert(V1Receipt_Begin(q.ticket,status,b.size) && V1Receipt_Feed(q.ticket,b.data,split));
                assert(!V1Receipt_End(&q));++splits;if (k==4) ++remote;
            }
        }
        printf("PASS max station %u: progress <=%u, complete %u/%u/%u/%u (remote/local/scheduled/unknown)\n",
               width[j],width[j]+144,width[j]+464,width[j]+457,width[j]+461,width[j]+462);
    }
    assert(remote==1969);
    printf("PASS 32 original bodies x 4 operations x 2 status codes, %u split points + short reads, remote %u, no card commits\n",splits,remote);
}

static const char *error_body(const char *s,unsigned status)
{
    unsigned n=(unsigned)strlen(s);
    if (!V1Receipt_BeginError(9,status,n)) return NULL;
    assert(V1Receipt_Feed(9,s,n));return V1Receipt_EndError(9);
}
static void invalid_errors(void)
{
    static const char *const malformed[]={
        "{\"v\":1,\"code\":\"unknown\"}","{\"v\":1,\"code\":\"offset_mismatch\"}",
        "{\"v\":1,\"code\":\"chunk_conflict\",\"next_offset\":0}",
        "{\"v\":1,\"code\":\"file_conflict\",\"next_offset\":23}",
        "{\"v\":1,\"code\":\"offset_mismatch\",\"next_offset\":110529}",
        "{\"v\":1,\"code\":\"offset_mismatch\",\"next_offset\":-1}",
        "{\"v\":1,\"code\":\"offset_mismatch\",\"next_offset\":\"1\"}",
        "{\"v\":1,\"v\":1,\"code\":\"file_conflict\"}","{\"v\":1,\"code\":\"file_conflict\",\"x\":1}",
        "{\"v\":1,\"code\":\"file_conflict\"}x","{\"v\":2,\"code\":\"file_conflict\"}"
    };
    unsigned i;
    for (i=0;i<sizeof(malformed)/sizeof(malformed[0]);++i) assert(!error_body(malformed[i],409));
    assert(!error_body("{\"v\":1,\"code\":\"unavailable\"}",429));
    assert(!error_body("{\"v\":1,\"code\":\"upload_not_found\"}",410));
    assert(error_body("{\"next_offset\":0,\"code\":\"offset_mismatch\",\"v\":1}",409));
    puts("PASS invalid error offset, status, unknown code, duplicate/extra keys, type, version and trailing bytes rejected");
}
static V1PhotoHeaders headers(unsigned status,const char *length)
{
    V1PhotoHeaders h={0};h.status=status;h.json=1;h.length=length;return h;
}
static void deliver_body(const Body *b,unsigned step)
{
    unsigned i,n;
    for (i=0;i<b->size;i+=n) {
        n=b->size-i<step ? b->size-i : step;
        assert(V1Rx_Feed(q.ticket,i,b->data+i,n));
    }
    V1Rx_End(q.ticket,1);assert(V1Rx_State()==V1RX_WAIT);
}
static void start_chunk(void)
{
    const A3PhotoV1Response *a;
    assert(V1Media_Enable(0));request(A3PV_INIT);a=parse(&init[0],200,3);
    assert(a && V1Media_Reply(q.ticket,a)==0);request(A3PV_CHUNK);assert(q.offset==0);
}
static void errors_on_card(void)
{
    static const unsigned http[]={400,400,400,400,403,403,404,404,405,409,409,409,409,409,409,413,415,422,422,422,429,429,503,503,503,507,507,503};
    unsigned i,j;
    Body b;
    prepare(0);
    for (i=0;i<28;++i) {
        unsigned status=read_http(&b);char len[12];const char *code,*expect;
        V1PhotoHeaders h;int result;
        assert(status==http[i] && b.size<=59U);
        for (j=0;j<28;++j) if (http[j]!=status) assert(!error_body(b.data,http[j]));
        assert(!V1Receipt_Begin(9,status,b.size));
        assert(V1Receipt_BeginError(9,status,b.size));
        for (j=0;j<b.size;++j) assert(V1Receipt_Feed(9,b.data+j,1));
        code=V1Receipt_EndError(9);assert(code && strstr(b.data,code));
        assert(V1Receipt_BeginError(9,status,b.size) && V1Receipt_Feed(9,b.data,b.size-1));
        assert(!V1Receipt_EndError(9));
        start_chunk();snprintf(len,sizeof(len),"%u",b.size);h=headers(status,len);
        assert(V1Rx_Begin(&q,1,&h));deliver_body(&b,7);result=V1Rx_Poll(q.ticket,1);
        assert(result!=1 && V1Rx_State()==V1RX_IDLE && A3_Current()->uploaded==90);
        if (i==7) expect="EXPIRED";
        else if (i==10 || i==17 || status==429 || (status==503 && i!=23)) expect="LOST";
        else if (status==409) expect="CONFLICT";
        else if (status==507) expect="STORAGE FULL";
        else if (status==422) expect="INVALID IMAGE";
        else expect="CHECK SERVICE";
        assert(!strcmp(V1Media_Status(),expect));
        printf("PASS HTTP %u %s %u B -> %s, cursor 90\n",status,code,b.size,expect);
        if (!strcmp(expect,"LOST")) {
            request(A3PV_STATUS);assert(!strcmp(q.upload_id,alias));
            assert(!V1Media_Reply(q.ticket,parse(&init[0],200,17)));request(A3PV_CHUNK);assert(!q.offset);
        } else if (i==7) {tick+=1100;request(A3PV_INIT);assert(q.photo.id==91);}
    }
    assert(fgetc(stdin)==EOF);mount_lab(0);assert(A3_Current()->uploaded==90);
    puts("PASS 28 error bodies, all wrong status pairings and truncations rejected, offsets ignored, remount 90");
}

static void drop_and_check(void)
{
    uint32_t ticket=q.ticket;
    assert(V1Rx_State()==V1RX_RECONNECT && V1Rx_Poll(ticket,1)==2);
    V1Rx_Reconnected(ticket+1);assert(V1Rx_State()==V1RX_RECONNECT);
    V1Rx_Reconnected(ticket);assert(V1Rx_Poll(ticket,1)==0);
    assert(V1Rx_State()==V1RX_IDLE && A3_Current()->uploaded==90);
    request(A3PV_STATUS);assert(!strcmp(q.upload_id,alias));
}
static void segments(void)
{
    static const char *const bad[]={"0","","-1","+453","0453","453,453","453x","4294967296","9999999999","2049"};
    const Body *b=&done[0];V1PhotoHeaders h;unsigned i;uint32_t old;
    char excess[2049],length[12];
    memset(excess,'x',sizeof(excess));
    prepare(0);request(A3PV_INIT);
    h=headers(200,NULL);assert(!V1Rx_Begin(&q,1,&h) && V1Rx_State()==V1RX_DRAIN);
    assert(!V1Rx_Feed(q.ticket,0,b->data,b->size));V1Rx_End(q.ticket,1);
    assert(!V1Rx_Poll(q.ticket,1) && A3_Current()->uploaded==90);tick+=1200;request(A3PV_INIT);
    /* A trusted modem total alone is permitted only with a separate end event. */
    h.decoded_length=tail[0].size;assert(V1Rx_Begin(&q,1,&h));deliver_body(&tail[0],1);
    assert(!V1Rx_Poll(q.ticket,1));request(A3PV_COMPLETE);
    for (i=0;i<sizeof(bad)/sizeof(bad[0]);++i) {
        h=headers(200,bad[i]);assert(!V1Rx_Begin(&q,1,&h));drop_and_check();
    }
    for (i=0;i<5;++i) {
        h=headers(200,"453");
        if (!i) h.duplicate_length=1;
        if (i==1) h.compressed=1;
        if (i==2) h.transfer_encoded=1;
        if (i==3) {h.length=NULL;h.transfer_encoded=1;}
        if (i==4) h.decoded_length=452;
        assert(!V1Rx_Begin(&q,1,&h));drop_and_check();
    }
    h=headers(200,"452");assert(V1Rx_Begin(&q,1,&h));
    assert(!V1Rx_Feed(q.ticket,0,b->data,b->size));drop_and_check();
    h=headers(200,"454");assert(V1Rx_Begin(&q,1,&h));
    assert(V1Rx_Feed(q.ticket,0,b->data,b->size));V1Rx_End(q.ticket,1);drop_and_check();
    h=headers(200,"453");assert(V1Rx_Begin(&q,1,&h));
    assert(V1Rx_Feed(q.ticket,0,b->data,23));V1Rx_End(q.ticket,0);drop_and_check();
    assert(V1Rx_Begin(&q,1,&h));assert(!V1Rx_Feed(q.ticket,1,b->data,2));drop_and_check();
    assert(V1Rx_Begin(&q,1,&h));tick+=30000;assert(V1Rx_Poll(q.ticket,1)==2);
    assert(V1Rx_State()==V1RX_RECONNECT);V1Rx_Reconnected(q.ticket);
    assert(V1Rx_Poll(q.ticket,1)==-1);request(A3PV_STATUS);
    puts("PASS unknown total refused, trusted modem total, short/long/conflicting lengths, chunked with/without CL, compression, stream break/order/timeout -> reconnect and STATUS");
    h=headers(200,NULL);assert(!V1Rx_Begin(&q,1,&h));
    assert(!V1Rx_Feed(q.ticket,0,excess,2048) && V1Rx_State()==V1RX_DRAIN);
    assert(!V1Rx_Feed(q.ticket,2048,excess,1));drop_and_check();
    snprintf(length,sizeof(length),"%u",A3_RECEIPT_BYTES+1U);h=headers(200,length);
    assert(!V1Rx_Begin(&q,1,&h) && V1Rx_State()==V1RX_DRAIN);
    assert(!V1Rx_Feed(q.ticket,0,excess,256));
    assert(!V1Rx_Feed(q.ticket,256,excess,A3_RECEIPT_BYTES+1U-256U));
    V1Rx_End(q.ticket,1);assert(!V1Rx_Poll(q.ticket,1));request(A3PV_STATUS);
    h=headers(200,"453");h.json=0;assert(!V1Rx_Begin(&q,1,&h));
    assert(!V1Rx_Feed(q.ticket,0,b->data,3));V1Rx_End(q.ticket,0);drop_and_check();
    h=headers(200,"453");assert(V1Rx_Begin(&q,1,&h));
    assert(!V1Rx_Feed(q.ticket,0,"\r\n+URC:",7));V1Rx_End(q.ticket,0);drop_and_check();
    puts("PASS oversized announced body discarded to verified end, unknown drain capped at 2048 B, wrong MIME/URC and broken drain force clean transport");
    old=q.ticket;h=headers(200,"453");assert(V1Rx_Begin(&q,1,&h));deliver_body(b,17);
    remaining_ms=2000;assert(V1Rx_Poll(old,1)==2);assert(!V1Rx_Begin(&q,1,&h));
    remaining_ms=2001;pending_soil=1;assert(V1Rx_Poll(old,1)==2);pending_soil=0;
    assert(V1Rx_Poll(old,0)==-1 && A3_Current()->uploaded==90);
    assert(V1Media_Enable(0));request(A3PV_INIT);assert(V1Rx_Begin(&q,2,&h));
    assert(!V1Rx_Feed(old,0,b->data,1));deliver_body(b,17);
    assert(V1Rx_Poll(q.ticket,3)==-1 && A3_Current()->uploaded==90);
    assert(V1Media_Enable(0));request(A3PV_INIT);old=q.ticket;
    assert(V1Rx_Begin(&q,3,&h));deliver_body(b,17);connect_lab(0);
    assert(!V1Rx_Poll(old,3) && A3_Current()->uploaded==90);
    request(A3PV_INIT);assert(V1Rx_Begin(&q,4,&h));
    assert(V1Rx_Feed(q.ticket,0,b->data,b->size) && V1Rx_Poll(q.ticket,4)==2);
    assert(V1Rx_State()==V1RX_BODY && A3_Current()->uploaded==90);
    V1Rx_End(q.ticket,1);remaining_ms=2000;assert(V1Rx_Poll(q.ticket,4)==2);
    remaining_ms=2001;assert(V1Rx_Poll(q.ticket,4)==1 && A3_Current()->uploaded==91);
    assert(!V1Rx_Poll(q.ticket,4));mount_lab(0);assert(A3_Current()->uploaded==91);
    puts("PASS stale ticket/session, expiry or revocation and generation change: no commit; 2000 ms and S1 defer, 2001 ms and end commit 91 once");
    prepare(0);request(A3PV_INIT);assert(V1Rx_Begin(&q,1,&h));deliver_body(b,3);
    assert(f_rename("0:/W3STATE/000001F6.GRP","0:/W3STATE/HIDDEN.GRP")==FR_OK);
    assert(V1Rx_Poll(q.ticket,1)==-1 && A3_Current()->uploaded==90);
    assert(!strcmp(V1Media_Status(),"MEDIA MISMATCH"));
    puts("PASS source changed after response, commit refused with cursor 90");
}

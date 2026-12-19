/* Isolated, single-response adapter. No UART, sockets, HTTP server or DMA.
 * Each input segment already excludes modem prompts and unsolicited lines. */
#if !defined(A3_MEDIA_LAB) || !defined(A3_BRIDGE_LAB) || !defined(A3_FIXTURE)
#error Lab photo transport only
#endif
#include "photo_rx.h"
#include "media_v1.h"
#include "a2_store.h"
#include "station.h"
#include <string.h>

#define DRAIN_LIMIT 2048U
#define RX_MS 30000U
static struct {
    A3PhotoV1Request q;
    uint32_t total, used, grant, since;
    V1PhotoRxState phase;
    unsigned status;
    const char *error;
    const A3PhotoV1Response *reply;
} stream;

static int announced(const char *s,uint32_t *result)
{
    uint32_t n=0;
    unsigned i;
    if (!s || !*s || *s=='0') return 0;
    for (i=0;s[i];++i) {
        uint32_t digit=(uint32_t)(s[i]-'0');
        if (i>=10U || digit>9U || n>(UINT32_MAX-digit)/10U) return 0;
        n=n*10U+digit;
    }
    *result=n;return 1;
}

static int success(void) { return stream.status==200U || stream.status==202U; }
static int live(uint32_t ticket) { return ticket && ticket==stream.q.ticket; }
V1PhotoRxState V1Rx_State(void) { return stream.phase; }
void V1Rx_Cancel(void)
{
    if (live(V1Media_Pending())) V1Media_Reset();
    memset(&stream,0,sizeof(stream));
}

int V1Rx_Begin(const A3PhotoV1Request *q,uint32_t grant,const V1PhotoHeaders *h)
{
    uint32_t total;
    if (stream.phase!=V1RX_IDLE || !q || !q->ticket || q->ticket!=V1Media_Pending() || !h || !grant) return 0;
    stream.q=*q;stream.grant=grant;stream.status=h->status;stream.since=Board_Now();
    stream.phase=V1RX_RECONNECT;
    /* A second framing or conflicting totals cannot safely delimit this body. */
    if (h->duplicate_length || h->transfer_encoded || h->compressed) return 0;
    if (h->length) {
        if (!announced(h->length,&total) || (h->decoded_length && total!=h->decoded_length)) return 0;
    } else total=h->decoded_length;
    if (total>DRAIN_LIMIT) return 0;
    stream.total=total;stream.phase=V1RX_DRAIN;
    if (!total || !h->json || total>A3_RECEIPT_BYTES) return 0;
    if (success()) {
        if (total>528U || !V1Receipt_Begin(q->ticket,h->status,total)) return 0;
    } else if (!V1Receipt_BeginError(q->ticket,h->status,total)) return 0;
    stream.phase=V1RX_BODY;
    return 1;
}

int V1Rx_Feed(uint32_t ticket,uint32_t offset,const void *bytes,unsigned count)
{
    const uint8_t *p=(const uint8_t *)bytes;
    unsigned i;
    if (!live(ticket) || (stream.phase!=V1RX_BODY && stream.phase!=V1RX_DRAIN)) return 0;
    if (!bytes || !count || offset!=stream.used || count>DRAIN_LIMIT-stream.used ||
        (stream.total && count>stream.total-stream.used) || Board_Now()-stream.since>=RX_MS) {
        stream.phase=V1RX_RECONNECT;
        return 0;
    }
    stream.used+=count;
    if (stream.phase==V1RX_DRAIN) return 0;
    /* Only compact v1 ASCII is defined. No keys or values contain spaces. */
    for (i=0;i<count;++i) if (p[i]<0x21U || p[i]>0x7eU || p[i]=='\\') {
        stream.phase=V1RX_DRAIN;
        return 0;
    }
    if (!V1Receipt_Feed(ticket,bytes,count)) { stream.phase=V1RX_DRAIN;return 0; }
    return 1;
}

void V1Rx_End(uint32_t ticket,int complete)
{
    if (!live(ticket) || (stream.phase!=V1RX_BODY && stream.phase!=V1RX_DRAIN)) return;
    if (!complete || (stream.total && stream.used!=stream.total) || Board_Now()-stream.since>=RX_MS) {
        stream.phase=V1RX_RECONNECT;
        return;
    }
    if (stream.phase==V1RX_BODY && V1Media_Pending()==ticket) {
        if (success()) {
            stream.reply=V1Receipt_End(&stream.q);
            if (stream.reply && !stream.reply->receipt && stream.used>208U) stream.reply=NULL;
        } else stream.error=V1Receipt_EndError(ticket);
    }
    stream.phase=V1RX_WAIT;
}

void V1Rx_Reconnected(uint32_t ticket)
{
    if (live(ticket) && stream.phase==V1RX_RECONNECT) stream.phase=V1RX_WAIT;
}

int V1Rx_Poll(uint32_t ticket,uint32_t current_grant)
{
    int result;
    if (!live(ticket)) return 0;
    if (V1Media_Pending()!=ticket) { V1Rx_Cancel();return 0; }
    if (!current_grant || current_grant!=stream.grant) { V1Rx_Cancel();return -1; }
    if ((stream.phase==V1RX_BODY || stream.phase==V1RX_DRAIN) && Board_Now()-stream.since>=RX_MS)
        stream.phase=V1RX_RECONNECT;
    if (stream.phase!=V1RX_WAIT || A2Store_Count()) return 2;
    /* An error offset is deliberately not carried past the error parser. */
    if (stream.error) result=V1Media_Error(ticket,stream.status,stream.error);
    else result=V1Media_Reply(ticket,stream.reply);
    if (result!=2) memset(&stream,0,sizeof(stream));
    return result;
}

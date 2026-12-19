#ifndef A3_PHOTO_RX_H
#define A3_PHOTO_RX_H
#include "photo_receipt.h"

/* Lab transport events, not V1182 commands. One main-loop owner. The caller
 * supplies the checked route/peer and a nonzero authorization generation.
 * Zero or changed generation invalidates the original media operation. */
typedef struct {
    unsigned status;
    const char *length;           /* NULL if no Content-Length */
    uint32_t decoded_length;      /* 0 absent; independent, trusted modem total */
    int json, duplicate_length, transfer_encoded, compressed;
} V1PhotoHeaders;

typedef enum {
    V1RX_IDLE, V1RX_BODY, V1RX_DRAIN, V1RX_RECONNECT, V1RX_WAIT
} V1PhotoRxState;

V1PhotoRxState V1Rx_State(void);
int V1Rx_Begin(const A3PhotoV1Request *q,uint32_t grant,const V1PhotoHeaders *h);
int V1Rx_Feed(uint32_t ticket,uint32_t offset,const void *bytes,unsigned count);
/* End is a transport completion indication, never a fragment boundary.
 * Pass complete=0 on a timeout or broken stream. Do not reuse a dirty stream. */
void V1Rx_End(uint32_t ticket,int complete);
/* Call only after discarding the old stream and opening a clean transport. */
void V1Rx_Reconnected(uint32_t ticket);
/* 2 deferred, 1 durable, 0 no commit, -1 paused/retry scheduled. Retry only
 * Poll while WAIT. Do not call Next or the low-level reader until IDLE. */
int V1Rx_Poll(uint32_t ticket,uint32_t current_grant);
/* Cancel with the retired media/session, including any deferred result. */
void V1Rx_Cancel(void);
#endif

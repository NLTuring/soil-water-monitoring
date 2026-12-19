#ifndef A3_PHOTO_RECEIPT_H
#define A3_PHOTO_RECEIPT_H
#include "photo_v1.h"

/* Lab budget for a single decoded HTTP body. No headers, AT text or trailing
 * NUL. The modem adapter must verify the peer, route, type and final EOF. */
#ifndef A3_RECEIPT_BYTES
#define A3_RECEIPT_BYTES 768U
#endif

/* Main loop only. Begin replaces the prior body. Feed ordered raw bytes from
 * the same ticket. Call End once at the verified transport boundary. It also
 * requires the original, still-live request. NULL means uncertain, never DONE.
 * Pass the result to V1Media_Reply with that ticket. If deferred, keep the
 * result until consumed. All returned storage expires at the next Begin. */
int V1Receipt_Begin(uint32_t ticket, unsigned status, uint32_t length);
int V1Receipt_Feed(uint32_t ticket, const void *bytes, unsigned count);
const A3PhotoV1Response *V1Receipt_End(const A3PhotoV1Request *request);

/* Separate error grammar, same one-body allocation and Feed. Return only a
 * validated constant code. The peer's offset never enters the photo cursor. */
int V1Receipt_BeginError(uint32_t ticket, unsigned status, uint32_t length);
const char *V1Receipt_EndError(uint32_t ticket);
#endif

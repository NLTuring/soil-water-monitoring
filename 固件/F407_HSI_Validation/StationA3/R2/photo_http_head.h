#ifndef A3_PHOTO_HTTP_HEAD_H
#define A3_PHOTO_HTTP_HEAD_H
#include "photo_rx.h"
#include <stddef.h>

/* Lab HTTP/1.x only, after independent TLS peer and route verification.
 * Supply exactly one isolated header block including final CRLF CRLF.
 * trusted_total is zero unless independently reported by a trusted transport.
 * On failure discard stream. On success keep result in place through V1Rx_Begin;
 * this is neither a body completion signal nor a receipt decision. */
typedef struct {
    V1PhotoHeaders headers;
    char digits[11];
} V1HttpHead;
int V1Http_ParseHead(V1HttpHead *out,const void *block,size_t size,uint32_t trusted_total);
#endif

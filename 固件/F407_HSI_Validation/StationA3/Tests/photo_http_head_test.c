#include "photo_http_head.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>
#define STATUS "HTTP/1.1 202 Accepted\r\n"
#define JSON "Content-Type: application/json\r\n"
#define LEN "Content-Length: 528\r\n"
#define GOOD STATUS JSON LEN "\r\n"
#define PARSE(s,t) V1Http_ParseHead(&r,s,sizeof(s)-1,t)
int main(void)
{
    V1HttpHead r;
    size_t i;
    static const char *bad[]={
        STATUS JSON LEN LEN "\r\n", STATUS JSON LEN "content-length: 12\r\n\r\n",
        STATUS JSON "Content-Length: 4294967296\r\n\r\n", STATUS JSON "Content-Length: 2,2\r\n\r\n",
        STATUS JSON "Content-Length: +2\r\n\r\n", STATUS JSON "Content-Length: 02\r\n\r\n",
        STATUS JSON LEN "Transfer-Encoding: chunked\r\n\r\n", STATUS JSON LEN "Content-Encoding: gzip\r\n\r\n",
        STATUS JSON LEN " Content-Length: 12\r\n\r\n", STATUS JSON LEN "Content-Length : 12\r\n\r\n",
        STATUS JSON JSON LEN "\r\n", STATUS LEN "Content-Type: text/html\r\n\r\n",
        STATUS LEN "\r\n", STATUS JSON "\r\n", GOOD "{}", "OK\r\n" GOOD,
        "HTTP/1.1 100 Continue\r\n" JSON LEN "\r\n", STATUS JSON LEN "X: a\nb\r\n\r\n"
    };
    assert(PARSE(GOOD,528));
    assert(r.headers.status==202 && r.headers.json && !strcmp(r.headers.length,"528"));
    assert(!PARSE(GOOD,527) && !r.headers.status && !r.headers.length);
    assert(PARSE(STATUS JSON "\r\n",208) && !r.headers.length && r.headers.decoded_length==208);
    assert(PARSE("HTTP/1.0 403 Forbidden\r\nX-Test: abc\r\ncOnTeNt-TyPe: Application/JSON; charset=UTF-8\r\nCONTENT-LENGTH:\t59 \r\n\r\n",0));
    assert(r.headers.status==403 && !strcmp(r.headers.length,"59"));
    assert(!PARSE(STATUS JSON LEN "X: a\0b\r\n\r\n",0));
    for (i=0;i<sizeof(GOOD)-1;i++) assert(!V1Http_ParseHead(&r,GOOD,i,0));
    for (i=0;i<sizeof(bad)/sizeof(*bad);i++) assert(!V1Http_ParseHead(&r,bad[i],strlen(bad[i]),0));
    puts("PASS photo HTTP headers: status, type, length, framing, all truncated prefixes");
    return 0;
}

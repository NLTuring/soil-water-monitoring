#include "photo_http_head.h"
#include <string.h>

static int equal(const char *p,size_t n,const char *lower)
{
    size_t i;
    for (i=0;i<n;i++) {
        int c=p[i];
        if (c>='A' && c<='Z') c+='a'-'A';
        if (!lower[i] || c!=lower[i]) return 0;
    }
    return lower[n]==0;
}

static int field(V1HttpHead *r,const char *p,const char *end)
{
    const char *key=p;
    size_t n;
    uint32_t value=0;
    while (p<end && *p!=':') {
        if (!((*p>='a' && *p<='z') || (*p>='A' && *p<='Z') ||
              (*p>='0' && *p<='9') || strchr("!#$%&'*+-.^_`|~",*p))) return 0;
        p++;
    }
    if (p==end || p==key) return 0;
    n=(size_t)(p-key);
    p++;
    while (p<end && (*p==' ' || *p=='\t')) p++;
    while (end>p && (end[-1]==' ' || end[-1]=='\t')) end--;
    if (equal(key,n,"transfer-encoding") || equal(key,n,"content-encoding") ||
        equal(key,n,"trailer")) return 0;
    if (equal(key,n,"content-type")) {
        n=(size_t)(end-p);
        if (r->headers.json || !(equal(p,n,"application/json") ||
            equal(p,n,"application/json; charset=utf-8") ||
            equal(p,n,"application/json;charset=utf-8"))) return 0;
        r->headers.json=1;
    } else if (equal(key,n,"content-length")) {
        n=(size_t)(end-p);
        if (r->digits[0] || !n || n>10 || *p=='0') return 0;
        memcpy(r->digits,p,n);
        for (;p<end;p++) {
            unsigned d=(unsigned)(*p-'0');
            if (d>9 || value>(UINT32_MAX-d)/10U) return 0;
            value=value*10U+d;
        }
        if (r->headers.decoded_length && value!=r->headers.decoded_length) return 0;
    }
    return 1;
}

int V1Http_ParseHead(V1HttpHead *out,const void *block,size_t size,uint32_t trusted_total)
{
    V1HttpHead r;
    const char *p=(const char *)block,*end,*line;
    if (!out) return 0;
    memset(out,0,sizeof(*out));
    if (!p || size>2048) return 0;
    memset(&r,0,sizeof(r));
    r.headers.decoded_length=trusted_total;
    end=p+size;
    while (p<end) {
        line=p;
        while (p<end && *p!='\r') {
            if ((*p<' ' && *p!='\t') || *p>'~') return 0;
            p++;
        }
        if (end-p<2 || p[1]!='\n') return 0;
        if (!r.headers.status) {
            if (p-line<13 || (memcmp(line,"HTTP/1.1 ",9) && memcmp(line,"HTTP/1.0 ",9)) ||
                line[9]<'2' || line[9]>'5' || line[10]<'0' || line[10]>'9' ||
                line[11]<'0' || line[11]>'9' || line[12]!=' ') return 0;
            r.headers.status=(unsigned)((line[9]-'0')*100+(line[10]-'0')*10+line[11]-'0');
        } else if (line==p) {
            if (p+2!=end || !r.headers.json || (!r.digits[0] && !trusted_total)) return 0;
            *out=r;
            if (out->digits[0]) out->headers.length=out->digits;
            return 1;
        } else if (!field(&r,line,p)) return 0;
        p+=2;
    }
    return 0;
}

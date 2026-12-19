/* Business invariants at the single A3S3 publication point, including loads. */
#include "control_v1.h"
#include "a3_codec.h"
#include <string.h>

static int running(unsigned c) { return c==1 || c==8; }
static int zero(const void *data,unsigned n)
{
    const uint8_t *p=(const uint8_t *)data;
    while (n--) if (*p++) return 0;
    return 1;
}
static int queue_ok(const A3State *s,const V1Result *r)
{
    unsigned i;
    int linked=0;
    if (!A3State_Valid(&s->cfg) || !s->nextId || s->queued>A3_JOBS) return 0;
    for (i=0;i<s->queued;++i) {
        const A3Job *q=s->jobs+i;
        if (!q->id || q->id>=s->nextId || (i && s->jobs[i-1].id>=q->id) ||
            (q->count!=1 && q->count!=4) || q->slot>=q->count || q->attempt>=3) return 0;
#ifdef A3_R2_SITE
        if (q->reserved && (q->reserved!=1 || i || !running(r->code) ||
            q->id!=r->task || q->count+'0'!=r->op)) return 0;
#else
        if (q->reserved) return 0;
#endif
        if (r->task==q->id && q->count+'0'==r->op && r->mask==((1U<<q->slot)-1U)) linked=1;
    }
    return !running(r->code) || r->op=='L' || linked;
}

int R2_Valid(const A3State *s,const V1Journal *j)
{
    const R2Permit *p=&j->permit;
    const R2Obs *o=&j->obs;
    const V1Result *r=j->recent;
    unsigned i;
    uint32_t cmd=A3_Get32(p->request+5), deadline=A3_Get32(p->request+1);
    if (!queue_ok(s,r) || zero(j->epoch,16) || !zero(j->pad,2) || j->unconfirmed>1 ||
        (j->review_mask && (!j->review_generation || (j->review_mask!=1 && j->review_mask!=3)))) return 0;
    for (i=0;i<V1_KEEP;i++) {
        const V1Result *x=r+i;
        if (!x->id) { if (!zero(x,sizeof(*x))) return 0; continue; }
        if ((i && x->id>=r[i-1].id) || !x->op || !strchr("CL14",x->op) ||
            !x->code || x->code>13 || x->mask>15 || x->progress>12 ||
            !zero(x->reserved,3) || (running(x->code) && (!x->task || i || j->unconfirmed))) return 0;
    }
    if (r->id ? (j->last[0]!=r->op || A3_Get32(j->last+5)!=r->id) :
        (j->unconfirmed || !zero(j->last,25))) return 0;
    if (r->op=='L' && running(r->code) && (p->phase!=R2_INTENT || !cmd)) return 0;
    if (r->id && r->op!='C' && !zero(j->last+9,16)) return 0;
    if (!p->phase) return zero(p,sizeof(*p)) && zero(o,sizeof(*o));
    if (p->phase>R2_CANCELLED || !p->local || p->local>=s->nextId ||
        !p->policy || p->policy>j->review_generation || p->review>11 || p->cancel>1 ||
        (p->n && p->n!=j->highest_n) || (p->phase==R2_WAIT && p->n) ||
        (p->phase>=R2_RESERVED && p->phase<=R2_FINAL && !p->n)) return 0;
    if (cmd) {
        if (p->request[0]!='L' || !p->requested || deadline<=p->requested ||
            deadline-p->requested>3600U || p->cancel || p->phase==R2_CANCELLED) return 0;
        if (p->phase<=R2_BOUND) {
            if (cmd<=r->id || j->unconfirmed || running(r->code)) return 0;
        } else {
            if (cmd>r->id || (cmd==r->id && memcmp(j->last,p->request,9))) return 0;
            if (p->phase==R2_INTENT && (cmd!=r->id || !running(r->code))) return 0;
            if (cmd==r->id) {
                if (p->phase==R2_EXPIRED) {
                    if (r->task || r->code!=9) return 0;
                } else if (r->task!=p->n || (p->phase==R2_FINAL &&
                    (r->code!=(o->tag ? (o->tag==2 ? 2 : 3) : 7) || r->progress!=o->closed))) return 0;
            }
        }
    } else if (!zero(p->request,9) || p->phase==R2_EXPIRED) return 0;
    if (p->phase==R2_INTENT || p->phase==R2_FINAL)
        return o->local==p->local && o->n==p->n && o->cmd==cmd &&
            !p->cancel && (p->phase==R2_FINAL || !o->tag) && R2_ObsValid(o);
    return zero(o,sizeof(*o));
}

/* A later local identity may replace only a retired record. Keep the old
 * immutable snapshot on disk; no unacked terminal or sample can be evicted. */
int R2_Transition(const V1Journal *old,const V1Journal *next)
{
    const R2Permit *a=&old->permit,*b=&next->permit;
    const V1Result *prev=old->recent,*now=next->recent;
    unsigned tail=(V1_KEEP-1U)*sizeof(V1Result);
    int moved=memcmp(&old->obs,&next->obs,sizeof(R2Obs))!=0;
    /* No administrative write may replace an existing terminal, erase a
     * pending receipt by advancing the high watermark, or rewrite history. */
    if (prev->id==now->id) {
        if (memcmp(old->last,next->last,25) || memcmp(prev+1,now+1,tail)) return 0;
        if (running(prev->code)) {
            if (prev->task!=now->task || (now->mask&prev->mask)!=prev->mask ||
                (!running(now->code) && !next->unconfirmed)) return 0;
        } else if (memcmp(prev,now,sizeof(*now)) || next->unconfirmed>old->unconfirmed) return 0;
    } else if (prev->id>now->id || old->unconfirmed || running(prev->code) ||
               memcmp(prev,now+1,tail) || (!running(now->code) && !next->unconfirmed)) return 0;
    if (old->review_generation>next->review_generation ||
        (old->review_generation==next->review_generation && old->review_mask!=next->review_mask) ||
        old->highest_n>next->highest_n || (next->highest_n>old->highest_n && !b->n)) return 0;
    if (a->local!=b->local) {
        return b->phase==R2_WAIT && b->local>a->local && !old->unconfirmed &&
            (!a->phase || a->phase>=R2_FINAL) && !a->review &&
            (!old->obs.tag || old->obs.ack==old->obs.closed+1);
    }
    if (!a->phase) return !b->phase;
    if (a->phase<=R2_BOUND && prev->id!=now->id &&
        (b->phase!=R2_INTENT && b->phase!=R2_EXPIRED)) return 0;
    if (memcmp(a->request,b->request,9) || a->requested!=b->requested || a->policy!=b->policy ||
        (a->n && a->n!=b->n) || (!a->n && b->n && b->n<=old->highest_n) ||
        (a->review && memcmp(a,b,sizeof(*a))) || a->cancel>b->cancel) return 0;
    if (a->phase!=b->phase) {
        switch (a->phase) {
        case R2_WAIT: if (b->phase!=R2_RESERVED && b->phase!=R2_EXPIRED && b->phase!=R2_CANCELLED) return 0; break;
        case R2_RESERVED: if (b->phase!=R2_BOUND && b->phase!=R2_EXPIRED && b->phase!=R2_CANCELLED) return 0; break;
        case R2_BOUND: return b->phase==R2_EXPIRED || (b->phase==R2_INTENT && !b->review && !b->cancel &&
            b->policy==next->review_generation && next->review_mask && !next->obs.closed && !next->obs.tag);
        case R2_INTENT: if (b->phase!=R2_FINAL) return 0; break;
        default: return 0;
        }
    }
    return !moved || ((a->phase==R2_INTENT || (a->phase==R2_FINAL && old->obs.tag)) &&
                      R2_ObsStep(&old->obs,&next->obs));
}

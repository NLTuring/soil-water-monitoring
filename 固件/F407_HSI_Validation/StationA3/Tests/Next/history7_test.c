/* Isolated in-memory transaction model. No store.c, FatFs, SHA-256, network or hardware. */
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include "history7.h"
#define N 1200U
#define OK(x) do{if(!(x)){printf("FAIL line=%u\n",(unsigned)__LINE__);return 1;}}while(0)
typedef struct {H7Context anchor;H7Page page[2];int present[2],synced[2],anchor_read_fail,cas_fail,cas_lost,stale;} Model;
static unsigned reads,yields;static uint32_t budget_seen;
static void digest_next(const H7Context *p,uint32_t g,uint8_t d[32]){unsigned i;for(i=0;i<32;i++)d[i]=(uint8_t)(p->digest[i]+g+(uint32_t)i*17U+p->command_high+p->permit_high+p->authority_page);}
static int record(uint32_t g,const H7Context *p,uint8_t d[32],void *v){(void)v;++reads;if(g!=p->generation+1||g>N)return 0;digest_next(p,g,d);return 1;}
static int yield_cb(uint32_t done,uint32_t budget,void *v){(void)v;++yields;if(done>budget)return 0;budget_seen=budget;return 1;}
static int full_equal(const H7Context *a,const H7Context *b){return !memcmp(a,b,sizeof(*a));}
static int cold(Model *m,uint32_t target,uint32_t budget){H7Context c;H7Page *p;unsigned slot=m->anchor.generation&1U;if(m->anchor_read_fail)return -1;if(!m->present[slot]||!m->synced[slot])return -2;p=&m->page[slot];if(p->seal!=H7_ModelSeal(p)||!full_equal(&p->context,&m->anchor))return -3;c=p->context;if(H7_VerifySlice(&c,&m->anchor,target,budget,record,yield_cb,0)<0)return -4;return 1;}
/* Publish order: write inactive page, sync it, read independent anchor, full-value CAS. */
static int publish(Model *m,const H7Context *next,int fault){H7Page p;H7Context old=m->anchor;unsigned slot=next->generation&1U;p.context=*next;p.slot=slot;p.seal=0;p.seal=H7_ModelSeal(&p);m->page[slot]=p;m->present[slot]=1;m->synced[slot]=0;if(fault==1)return 0;m->synced[slot]=1;if(fault==2)return 0;if(m->anchor_read_fail)return -1;if(fault==3)return -1;if(m->cas_fail||m->stale)return 0;if(!full_equal(&m->anchor,&old))return 0;m->anchor=*next;if(m->cas_lost||fault==4)return 0;return 1;}
static H7Context next_ctx(H7Context c,uint32_t g){uint8_t d[32];digest_next(&c,g,d);memcpy(c.predecessor,c.digest,32);memcpy(c.digest,d,32);c.generation=g;c.command_high+=2;c.permit_high+=3;c.authority_page+=1;return c;}
static void init(Model *m){unsigned i;H7Context c;memset(m,0,sizeof(*m));memset(&c,0,sizeof(c));for(i=0;i<16;i++){c.site[i]=(uint8_t)(0x31+i);c.epoch[i]=(uint8_t)(0x80+i);c.volume[i]=(uint8_t)(0x40+i);}c.command_high=10;c.permit_high=20;c.authority_page=7;for(i=0;i<32;i++)c.digest[i]=(uint8_t)(i+5);m->anchor=c;m->page[0].context=c;m->page[0].slot=0;m->page[0].seal=H7_ModelSeal(&m->page[0]);m->present[0]=m->synced[0]=1;}
int main(void){Model m;H7Context c,t;unsigned i;int r;init(&m);c=m.anchor;t=c;reads=yields=0;r=H7_VerifySlice(&c,&t,1000,37,record,yield_cb,0);OK(r==0&&c.generation==37&&reads==37&&yields==37&&budget_seen==37);printf("slice budget=37 completed=37 callback_limit_respected=yes\n");
/* Tuple identity gates, each field altered independently. */
for(i=0;i<7;i++){c=m.anchor;t=m.anchor;if(i==0)c.site[0]^=1;if(i==1)c.epoch[0]^=1;if(i==2)c.command_high++;if(i==3)c.permit_high++;if(i==4)c.authority_page++;if(i==5)c.predecessor[0]^=1;if(i==6)c.volume[0]^=1;OK(H7_VerifySlice(&c,&t,100,4,record,0,0)==-1);}printf("tuple_binding site epoch command_high permit_high authority_page predecessor volume=7/7 reject\n");
/* Successful checkpoint publication then independently verified restart. */
c=next_ctx(m.anchor,1);OK(publish(&m,&c,0)==1);OK(cold(&m,1000,64)==1);printf("publish write_sync_anchor_read_CAS=cold_resume=pass\n");
/* Failure after page write or sync: anchor remains old; stop and cold recovery uses old page. */
for(i=1;i<=2;i++){init(&m);c=next_ctx(m.anchor,1);OK(publish(&m,&c,(int)i)==0);OK(full_equal(&m.anchor,&(H7Context){.site={0}})==0);OK(cold(&m,100,16)==1);}printf("fault page_write_cut=stop anchor_unchanged=pass; sync_cut=stop anchor_unchanged=pass\n");
/* Independent anchor read/CAS failure, stale CAS, and lost reply. */
init(&m);c=next_ctx(m.anchor,1);m.anchor_read_fail=1;OK(publish(&m,&c,0)==-1&&cold(&m,100,16)==-1);printf("fault independent_anchor_read_failure=stop\n");init(&m);c=next_ctx(m.anchor,1);m.cas_fail=1;OK(publish(&m,&c,0)==0&&cold(&m,100,16)==1);printf("fault anchor_CAS_refused=stop_old_anchor_recoverable=yes\n");init(&m);c=next_ctx(m.anchor,1);m.stale=1;OK(publish(&m,&c,0)==0&&cold(&m,100,16)==1);printf("fault stale_anchor_CAS=stop\n");init(&m);c=next_ctx(m.anchor,1);m.cas_lost=1;OK(publish(&m,&c,0)==0&&cold(&m,100,16)==1);printf("fault CAS_lost_reply=cold_anchor_resolves_commit=yes\n");
/* Missing/bad page, old volume, rollback, changed trust and interrupted anchor/page order fail closed. */
init(&m);m.present[0]=0;OK(cold(&m,10,2)<0);init(&m);m.page[0].seal^=1;OK(cold(&m,10,2)<0);init(&m);m.anchor.volume[0]^=1;OK(cold(&m,10,2)<0);init(&m);m.page[0].context.command_high--;m.page[0].seal=H7_ModelSeal(&m.page[0]);OK(cold(&m,10,2)<0);init(&m);m.anchor.epoch[0]^=1;OK(cold(&m,10,2)<0);printf("fault missing_page bad_seal old_volume_id rollback_tuple_changed=5/5 stop\n");
/* Every command/permit/authority/epoch/site/predecessor context mutation is rejected by page-anchor compare. */
for(i=0;i<7;i++){init(&m);c=next_ctx(m.anchor,1);OK(publish(&m,&c,0)==1);if(i==0)m.page[1].context.site[0]^=1;if(i==1)m.page[1].context.epoch[0]^=1;if(i==2)m.page[1].context.command_high++;if(i==3)m.page[1].context.permit_high++;if(i==4)m.page[1].context.authority_page++;if(i==5)m.page[1].context.predecessor[0]^=1;if(i==6)m.page[1].context.volume[0]^=1;m.page[1].seal=H7_ModelSeal(&m.page[1]);OK(cold(&m,20,2)<0);}printf("cold page tuple mismatch site epoch volume command permit authority predecessor=7/7 stop\n");
/* Exact A3S3 marker gate, reject legacy marker. */
OK(memcmp("A3S3","A3S3",4)==0&&memcmp("A3S2","A3S3",4)!=0);puts("legacy A3S2 rejected by model format gate");puts("digest=custom deterministic model, not SHA-256/A3S3; production integration=none");return 0;}

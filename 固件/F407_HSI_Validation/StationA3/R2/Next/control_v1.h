#ifndef R2_CONTROL_H
#define R2_CONTROL_H
#if defined(A3_R2_SITE)
#include "app_config.h"
#if !defined(R2_PRIVATE_CONFIG) || defined(A3_FIXTURE) || defined(A3_BRIDGE_LAB) || !defined(A3_FLASH_BOARD) || A3_FLASH_BOARD != 1
#error Isolated R2 site requires dedicated credentials and the board anchor
#endif
#define R2_DEVICE_ID CLOUD_DEVICE_ID
#elif defined(A3_FIXTURE) && defined(A3_BRIDGE_LAB)
#define R2_DEVICE_ID "ws_dev_demo"
#else
#error R2 build profile missing
#endif
#include "a3_state.h"
#include "gps.h"
#define V1_KEEP 16U
typedef struct {
    uint32_t id,task,version;
    uint8_t op,code,reason,mask,progress,reserved[3];
} V1Result;

enum { R2_EMPTY, R2_WAIT, R2_RESERVED, R2_BOUND, R2_INTENT, R2_FINAL, R2_EXPIRED, R2_CANCELLED };
typedef struct {
    uint32_t local,n,requested,policy;
    uint8_t request[9]; /* original L or all zero for on-site */
    uint8_t phase,review,cancel;
} R2Permit;
typedef struct {
    uint8_t epoch[16];
    V1Result recent[V1_KEEP];
    uint8_t last[25], unconfirmed, pad[2];
    uint32_t highest_n,review_generation,review_mask;
    R2Permit permit;
    R2Obs obs;
} V1Journal;

int R2_Valid(const A3State *s,const V1Journal *j);
int R2_Transition(const V1Journal *old,const V1Journal *next);
int V1GroupError(void);
int V1AdmissionError(void);
int V1Load(A3State *state,V1Journal *journal);
int V1Save(const A3State *state,const V1Journal *journal);
unsigned V1GPS_Progress(void);
/* Caller must attest bilateral opt-in for this specific epoch; disabled by default. */
int R2_Review(const uint8_t epoch[16],uint32_t generation,unsigned mask);
int R2_GuardWrite(void);
int R2_BlockWrite(void);
int R2_CancelLocal(void);
int R2_Interrupt(void); /* abort only an existing, spent intent */
int R2_Admit(void); /* main loop only; no actuator in the receive path */
#endif

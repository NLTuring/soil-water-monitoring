#ifndef A3_STATE_H
#define A3_STATE_H
#include "a3_app.h"
#define A3_JOBS 6U
typedef struct { uint32_t id,utc; uint8_t count,slot,attempt,reserved; } A3Job;
typedef struct {
    A3Config cfg;
    uint32_t lastMinute, nextId, uploaded;
    uint8_t queued;
    A3Job jobs[A3_JOBS];
} A3State;
int A3State_Load(A3State *s);
int A3State_Save(const A3State *s);
int A3State_Valid(const A3Config *cfg);
void A3State_Default(A3State *s,uint32_t boot);
const char *A3State_Error(void);
#endif

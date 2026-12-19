#ifndef A2_AIR_H
#define A2_AIR_H

#include <stdint.h>

/* Main loop only, in this order: Poll, Session, Read/Result/Send.
 * A change of Session invalidates both outstanding results and negotiation.
 * On each nonzero session, query capabilities before sending any batch. */
int A2Air_Init(void);
void A2Air_Poll(uint32_t now);
uint32_t A2Air_Session(void);         /* 0 until both SUBACKs */
int A2Air_Send(const char *payload);  /* 1 accepted, 0 busy/offline, -1 invalid */
int A2Air_Result(void);               /* 1 PUBACK, 0 none, -1 transport failure */
int A2Air_Read(char out[64]);         /* 1 if one message on the station /ack */
const char *A2Air_State(void);
const char *A2Air_Device(void);
#endif

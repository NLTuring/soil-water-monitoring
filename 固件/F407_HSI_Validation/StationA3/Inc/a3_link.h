#ifndef A3_LINK_H
#define A3_LINK_H
#include "a3_state.h"
int Board_Salt(uint8_t out[16]); /* hardware random, no fallback */
void A3Link_Init(uint32_t boot);
void A3Link_Start(uint32_t session);
void A3Link_Dirty(void);
int A3Link_Snapshot(const uint8_t salt[16], uint32_t seq, char out[321]);
const char *A3Link_Next(uint32_t now);
void A3Link_Sent(uint32_t now);
void A3Link_Input(const char *msg);
void A3Link_Complete(uint32_t task,int success);
const A3State *A3_Current(void);
int A3_Writable(void);
int A3_Uploaded(uint32_t id);
int A3Air_Down(char text[64]);
#endif

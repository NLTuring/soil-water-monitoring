#ifndef A3_MEDIA_V1_H
#define A3_MEDIA_V1_H
#include "photo_v1.h"

/* Local lab adapter. The caller owns the transport and only calls Next
 * when a transaction can be started. Never call from a UART interrupt.
 * Reset cancels all tickets; re-enable explicitly after a new mount.
 * Enable(1) can bind a NEW empty album; Enable(0) only reopens a binding. */
/* Control owner supplies the current durable state identity and gating. */
const uint8_t *V1Media_StateEpoch(void);
int V1Media_ControlReady(void);
/* Called only for the new queue tail. State commit must precede execution. */
int V1Media_RecordGroup(uint32_t group, unsigned count, uint32_t command, int scheduled);
void V1Media_Reset(void);
int V1Media_Enable(int allow_create);
const char *V1Media_Status(void);
int V1Media_Next(A3PhotoV1Request *request);
/* Zero on retirement. The receive adapter must not dispatch an old ticket. */
uint32_t V1Media_Pending(void);
/* 2: deferred in the acquisition guard, retain response and retry later.
 * 1: cursor committed. 0: no commit. -1: blocked or retry scheduled. */
int V1Media_Reply(uint32_t ticket, const A3PhotoV1Response *reply);
/* Classified error from the bound adapter. Never trust an error offset. */
int V1Media_Error(uint32_t ticket, unsigned status, const char *code);
#endif

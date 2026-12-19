#ifndef A3_TRANSFER_H
#define A3_TRANSFER_H
#include "a3_camera.h"

/* Main loop only. Gate I/O on mounted, writable, can_io and camera idle.
 * Reset on boot, media change or connection change. No open files retained. */
void A3Transfer_Reset(void);
/* after = current durable uploaded ID. Supply at least 168 bytes. Only a
 * positive return offers data, valid until the caller reuses its buffer.
 * 0 = no block this turn, -1 = error. Poll again even during backoff. */
int A3Transfer_Step(uint32_t now, uint32_t after, A3Photo *photo,
                    uint32_t *offset, uint8_t *buf, unsigned capacity);
/* Call once after the adapter accepts this offer for transmission. */
void A3Transfer_Sent(uint32_t now);
/* Adapter must authenticate, check session, expiry and replay before Ack.
 * next = durable contiguous byte count. 1 accepted, 0 ignored, -1 failed
 * to persist the final ID. The latter leaves the same photo pending. */
int A3Transfer_Ack(uint32_t now, uint32_t id, uint32_t crc, uint32_t next);
const char *A3Transfer_Status(void);
#endif

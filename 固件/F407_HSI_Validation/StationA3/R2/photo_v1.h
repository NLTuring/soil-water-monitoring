#ifndef A3_PHOTO_V1_H
#define A3_PHOTO_V1_H
#include "a3_camera.h"

/* A3-Photo rc1, main loop only. These are local operations, not wire formats.
 * The adapter owns authenticated request/response binding, parsing, transport
 * and scheduling. It must reject missing fields, truncation and out-of-range
 * values before calling Reply. Never use an untrusted reply to select a card. */
#define A3PV_BLOCK 1008U
#define A3PV_EPOCH 16U
#define A3PV_SHA 32U
#define A3PV_MAX_BYTES 110528U

typedef enum { A3PV_INIT = 1, A3PV_CHUNK, A3PV_STATUS, A3PV_COMPLETE } A3PhotoV1Op;
typedef struct {
    A3PhotoV1Op op;
    uint32_t ticket;                 /* local correlation only */
    const char *device_id, *upload_id; /* upload_id NULL on INIT */
    const uint8_t *media_epoch, *sha256;
    A3Photo photo;                   /* W3P1 only. utc=0 unset. */
    /* The media owner supplies INIT metadata and the expected origin for
     * STATUS/COMPLETE checks. Unknown origin uses "unknown" and two zeros. */
    const char *source;
    uint32_t group_count, command_id;
    uint32_t chunk_bytes;            /* requested size, including on resume */
    uint32_t offset, length;          /* CHUNK only, length may be shorter */
    const uint8_t *data, *chunk_sha256;
} A3PhotoV1Request;

typedef enum {
    A3PV_UPLOADING = 1, A3PV_RECEIVED, A3PV_VERIFYING, A3PV_DONE,
    A3PV_EXPIRED,                    /* upload no longer known, repeat INIT */
    A3PV_CONFLICT                    /* immutable identity conflict, stop */
} A3PhotoV1State;

/* Only a parsed, explicit complete may supply this receipt. All fields are
 * mandatory, including the original media_epoch and both IDs. device_id may
 * come from the authenticated station context. Never fill in missing photo
 * fields from the request. sha256 is the verified whole-file digest. */
typedef struct {
    const char *device_id;
    const uint8_t *media_epoch, *sha256;
    uint32_t photo_id, group, slot, crc32;
} A3PhotoV1Receipt;

typedef struct {
    A3PhotoV1State state;             /* DONE means explicit complete only */
    const char *upload_id;            /* required, NUL-terminated, 1..64 chars */
    uint32_t next_offset;             /* durable contiguous prefix */
    uint32_t chunk_bytes;             /* required on INIT progress */
    uint32_t bytes;                   /* required on STATUS progress and DONE */
    const A3PhotoV1Receipt *receipt;   /* required on DONE */
} A3PhotoV1Response;

/* Disabled at boot. Enable copies the station ID (1..64 chars) and nonzero,
 * persistent 16-byte media identity. Reset disables and cancels any ticket.
 * Reset BEFORE unmount, media/identity change or local cursor replacement. */
int A3PhotoV1_Enable(const char *device_id, const uint8_t media_epoch[A3PV_EPOCH]);
void A3PhotoV1_Reset(void);
const char *A3PhotoV1_Status(void);
/* Call with TF available and adapter ready. after is the persisted cursor.
 * 1 one request issued, 0 no work yet, -1 blocked/error. Pointers remain valid
 * until Reply, Reset/Enable or timeout (30 s). Do not retain them after that.
 * A single step reads at most one 1008-byte portion of the saved original. */
int A3PhotoV1_Step(uint32_t now, uint32_t after, A3PhotoV1Request *out);
/* Call with TF available. NULL response means lost/uncertain, including an
 * unsent request. 1 cursor saved, 0 no commit, -1 rejected or local failure. */
int A3PhotoV1_Reply(uint32_t now, uint32_t ticket, const A3PhotoV1Response *response);
#endif

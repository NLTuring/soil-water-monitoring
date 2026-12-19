#include "a3_transfer.h"
#include "a3_link.h"
#include "tf_logic.h"
#include <string.h>

/* Transport adapters own encoding, authentication and publication timing.
 * Keep immutable block boundaries across reconnects, including final replay. */
#define BLOCK_BYTES 168U
#define MAX_BYTES (108U * 1024U)
#define ACK_MS 10000U
#define EMPTY_MS 3000U
#define SCAN_BLOCKS 6U

enum Phase { FIND, CHECK, READY, OFFER, WAIT_ACK };
static struct {
    enum Phase phase;
    A3Photo photo;
    uint32_t after, pos, crc, since, delay;
    unsigned retries;
    const char *status;
} tx;
/* One entry per block, populated before READY. Keep the table out of Reset
 * and reject changes between preflight, transmission and retransmission. */
static uint32_t checks[(MAX_BYTES + BLOCK_BYTES - 1U) / BLOCK_BYTES];

void A3Transfer_Reset(void)
{
    memset(&tx, 0, sizeof(tx));
}

const char *A3Transfer_Status(void)
{
    return tx.status ? tx.status : "IDLE";
}

static unsigned block_size(uint32_t left)
{
    return left < BLOCK_BYTES ? (unsigned)left : BLOCK_BYTES;
}

static void retry(uint32_t now, enum Phase phase, const char *status)
{
    tx.phase = phase;
    tx.status = status;
    tx.since = now;
    tx.delay = 1000U << tx.retries;
    if (tx.retries < 5U) ++tx.retries;
}

static void begin_check(void)
{
    tx.pos = 0;
    tx.crc = UINT32_MAX;
    tx.phase = CHECK;
    tx.status = "CHECK";
}

static int read_error(uint32_t now, const char *status)
{
    /* Never ask for a later photo on failure, even if this file disappears. */
    begin_check();
    retry(now, CHECK, status);
    return -1;
}

static int check_step(uint32_t now)
{
    uint8_t data[SCAN_BLOCKS * BLOCK_BYTES];
    uint32_t left = tx.photo.bytes - tx.pos;
    unsigned n = left < sizeof(data) ? (unsigned)left : (unsigned)sizeof(data);
    unsigned i = 0;
    tx.status = "CHECK";
    if (!A3Cam_Read(&tx.photo, tx.pos, data, n)) return read_error(now, "READ ERR");
    tx.crc = TF_Crc32Update(tx.crc, data, n);
    while (i < n) {
        unsigned count = block_size(n - i);
        checks[(tx.pos + i) / BLOCK_BYTES] = TF_Crc32Update(UINT32_MAX, data + i, count);
        i += count;
    }
    tx.pos += n;
    if (tx.pos == tx.photo.bytes) {
        if ((tx.crc ^ UINT32_MAX) != tx.photo.crc) return read_error(now, "CRC ERR");
        tx.pos = 0;
        tx.phase = READY;
        tx.status = "PROBE";
    }
    return 0;
}

static int expired(uint32_t now)
{
    if (now - tx.since < ACK_MS) return 0;
    retry(now, READY, "TIMEOUT");
    return 1;
}

int A3Transfer_Step(uint32_t now, uint32_t after, A3Photo *photo,
                    uint32_t *offset, uint8_t *buf, unsigned capacity)
{
    unsigned n;
    if (!photo || !offset || !buf || capacity < BLOCK_BYTES) return -1;
    if (tx.phase != FIND && after != tx.after) return -1;
    if (tx.delay && now - tx.since < tx.delay) return 0;
    tx.delay = 0;
    if (tx.phase == WAIT_ACK) {
        (void)expired(now);
        return 0;
    }
    if (tx.phase == FIND) {
        A3Photo p;
        int found = A3Cam_Next(after, &p);
        if (found < 0) {
            retry(now, FIND, "INDEX ERR");
            return -1;
        }
        if (!found) {
            tx.since = now;
            tx.delay = EMPTY_MS;
            tx.status = "IDLE";
            return 0;
        }
        if (p.id <= after || !p.group || p.slot > 3U || !p.bytes || p.bytes > MAX_BYTES) {
            retry(now, FIND, "INDEX ERR");
            return -1;
        }
        tx.after = after;
        tx.photo = p;
        begin_check();
        return 0;
    }
    if (tx.phase == CHECK) return check_step(now);
    /* READY or an offer the adapter has not sent. Never move the cursor here. */
    n = block_size(tx.photo.bytes - tx.pos);
    if (!A3Cam_Read(&tx.photo, tx.pos, buf, n)) return read_error(now, "READ ERR");
    if (TF_Crc32Update(UINT32_MAX, buf, n) != checks[tx.pos / BLOCK_BYTES])
        return read_error(now, "CHANGED");
    *photo = tx.photo;
    *offset = tx.pos;
    tx.phase = OFFER;
    tx.status = tx.pos ? "SEND" : "PROBE";
    return (int)n;
}

void A3Transfer_Sent(uint32_t now)
{
    if (tx.phase != OFFER) return;
    tx.phase = WAIT_ACK;
    tx.since = now;
    tx.status = "WAIT ACK";
}

int A3Transfer_Ack(uint32_t now, uint32_t id, uint32_t crc, uint32_t next)
{
    uint32_t end;
    if (tx.phase != WAIT_ACK || expired(now)) return 0;
    if (id != tx.photo.id || crc != tx.photo.crc || next > tx.photo.bytes) return 0;
    end = tx.pos + block_size(tx.photo.bytes - tx.pos);
    if (next != end) {
        /* Only a first-block probe can discover a longer contiguous prefix.
         * Assume an authenticated receiver binds device + immutable metadata,
         * compares duplicate bytes and acknowledges only durable data. P has
         * no request token. Session/replay filtering belongs to the adapter.
         * Even a complete prefix must be confirmed by replaying the tail. */
        if (tx.pos || next < end) return 0;
        if (next == tx.photo.bytes)
            next = ((next - 1U) / BLOCK_BYTES) * BLOCK_BYTES;
        else if (next % BLOCK_BYTES) return 0;
    } else if (end == tx.photo.bytes) {
        /* A3_Uploaded guards ordering by ID. Also reject an index entry
         * replaced under the same ID during a long transfer. */
        A3Photo current;
        if (A3Cam_Next(tx.after, &current) != 1 || current.id != id ||
            current.crc != crc || current.bytes != tx.photo.bytes ||
            current.group != tx.photo.group || current.slot != tx.photo.slot ||
            current.utc != tx.photo.utc) {
            retry(now, READY, "INDEX ERR");
            return -1;
        }
        if (!A3_Uploaded(id)) {
            retry(now, READY, "SAVE ERR");
            return -1;
        }
        A3Transfer_Reset();
        tx.status = "SAVED";
        return 1;
    }
    tx.pos = next;
    tx.phase = READY;
    tx.retries = 0;
    tx.status = "READY";
    return 1;
}

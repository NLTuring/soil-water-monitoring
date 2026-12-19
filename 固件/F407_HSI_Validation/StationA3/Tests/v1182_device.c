/* Emit the real rc1 CHUNK requests for ten repetitions of the lab pattern.
 * Only the in-memory source and photo progress replies are simulated. */
#include <assert.h>
#include <stdio.h>
#include <string.h>
#include "photo_v1.h"
#include "a3_link.h"
#include "tf_logic.h"

static uint8_t data[10 * 1008];
static A3Photo image;

int A3Cam_Next(uint32_t after, A3Photo *out)
{
    assert(after == 0);
    *out = image;
    return 1;
}

int A3Cam_Read(const A3Photo *p, uint32_t offset, void *buf, unsigned count)
{
    assert(p->id == image.id && count == 1008 && offset % count == 0);
    assert(offset <= sizeof(data) - count);
    memcpy(buf, data + offset, count);
    return 1;
}

int A3_Uploaded(uint32_t id)
{
    (void)id;
    assert(0 && "echo cannot commit a photo cursor");
    return 0;
}

static void hex(const uint8_t *p, unsigned n)
{
    while (n--) printf("%02x", (unsigned)*p++);
}

int main(void)
{
    static const uint8_t epoch[A3PV_EPOCH] = {1};
    A3PhotoV1Request req;
    A3PhotoV1Response progress = {0};
    uint32_t tick = 0, i;
    for (i = 0; i < sizeof(data); ++i) data[i] = (uint8_t)(i % 1008U);
    image.id = image.group = 1;
    image.bytes = sizeof(data);
    image.crc = TF_Crc32Update(UINT32_MAX, data, sizeof(data)) ^ UINT32_MAX;
    assert(A3PhotoV1_Enable("echo_fixture", epoch));
    /* One index lookup, ten scan reads and one INIT. */
    for (i = 0; i < 11; ++i) assert(A3PhotoV1_Step(++tick, 0, &req) == 0);
    assert(A3PhotoV1_Step(++tick, 0, &req) == 1 && req.op == A3PV_INIT);
    assert(req.chunk_bytes == 1008);
    progress.upload_id = "simulated";
    progress.chunk_bytes = 1008;
    progress.state = A3PV_UPLOADING;
    for (i = 0; i < 10; ++i) {
        assert(A3PhotoV1_Reply(++tick, req.ticket, &progress) == 0);
        assert(A3PhotoV1_Step(++tick, 0, &req) == 1 && req.op == A3PV_CHUNK);
        assert(req.length == 1008 && req.offset == i * 1008U);
        printf("%lu %lu ", (unsigned long)req.offset, (unsigned long)req.length);
        hex(req.chunk_sha256, 32);
        putchar(' ');
        hex(req.data, req.length);
        putchar('\n');
        progress.next_offset = req.offset + req.length;
    }
    A3PhotoV1_Reset(); /* no last ACK, no complete and no cursor advance */
    return 0;
}

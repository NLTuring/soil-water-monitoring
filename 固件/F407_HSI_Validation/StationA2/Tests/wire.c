/* Built on the host only. wire.mjs drives both ends of this fixture. */
#include "a2_wire.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>

#define ID "ws_dev_demo"
#define BATCH "ab12000700000001"
#define SHORT_BATCH "ab12000700000029"

static void invalid_frames(void)
{
    const char *bad[] = {
        "", "saved:" BATCH, "S1:ab12000700000002:4:4:4:000000000f",
        "S1:" BATCH ":3:3:3:0000000007", "S1:" BATCH ":4:+1:1:0000000001",
        "S1:" BATCH ":4:5:3:000000001f", "S1:" BATCH ":4:1:2:0000000001",
        "S1:" BATCH ":4:2:2:0000000001", "S1:" BATCH ":4:1:1:0000000010",
        "S1:" BATCH ":4:1:1:000000001",  "S1:" BATCH ":4:1:1:00000000001",
        "S1:" BATCH ":4:1:1:0000000001 ", "S1:" BATCH ":4:0:0:000000000g",
        "S1:" BATCH ":4:01:1:0000000001", "S1:" BATCH ":4:4294967296:0:0000000000"
    };
    const char good[] = "S1:" BATCH ":4:4:4:000000000f";
    char partial[sizeof(good)], out[321];
    uint64_t mask = 123;
    uint32_t valid = 456;
    StationRecord r = {0};
    size_t i;
    assert(!A2Wire_Cap(out, "") && !A2Wire_Cap(out, "bad\"") &&
           !A2Wire_Cap(out, "123456789012345678901234"));
    assert(!A2Wire_HasCap("S1_CAP:ws_dev_other:40:320", ID));
    assert(!A2Wire_HasCap("S1_CAP:" ID ":40:320X", ID));
    assert(!A2Wire_HasCap("S1_CAP:" ID ":40:310", ID));
    assert(!A2Wire_End(out, ID, BATCH, 0) && !A2Wire_End(out, ID, BATCH, 41));
    assert(!A2Wire_End(out, ID, BATCH "a", 4) && !A2Wire_End(out, ID, "Ab12000700000001", 4));
    assert(!A2Wire_Sample(out, ID, BATCH, 0, 1, &r)); /* zero seq */
    r.seq = 1;
    assert(!A2Wire_Sample(out, ID, BATCH, 1, 1, &r));
    for (i = 0; i < sizeof(bad) / sizeof(bad[0]); ++i)
        assert(!A2Wire_Ack(bad[i], BATCH, 4, &mask, &valid));
    for (i = 0; i < sizeof(good) - 1U; ++i) {
        memcpy(partial, good, i);
        partial[i] = '\0';
        assert(!A2Wire_Ack(partial, BATCH, 4, &mask, &valid));
    }
    assert(mask == 123 && valid == 456);
    assert(A2Wire_Ack(good, BATCH, 4, &mask, &valid) && mask == 15 && valid == 4);
}

int main(int argc, char **argv)
{
    char out[321];
    StationRecord r = {0};
    unsigned i;
    if (argc == 2) return A2Wire_HasCap(argv[1], ID) ? 0 : 1;
    if (argc == 3) {
        uint64_t bits;
        uint32_t good;
        unsigned total = strcmp(argv[1], BATCH) == 0 ? 40U : 4U;
        if (!A2Wire_Ack(argv[2], argv[1], total, &bits, &good)) return 1;
        printf("%02lx%08lx %lu\n", (unsigned long)(bits >> 32),
               (unsigned long)(uint32_t)bits, (unsigned long)good);
        return 0;
    }
    invalid_frames();
    assert(A2Wire_Cap(out, ID)); puts(out);
    assert(A2Wire_End(out, ID, BATCH, 40)); puts(out);
    r.boot = 0xab120007U;
    for (i = 0; i < 40; ++i) {
        r.seq = 1U + i;
        r.utc = 1797120000U + i * 30U;
        r.uptime_ms = 3992U + i * 30000U;
        r.temp_x10 = (int16_t)((int)i - 1);
        assert(A2Wire_Sample(out, ID, BATCH, i, 40, &r)); puts(out);
    }
    assert(A2Wire_End(out, ID, SHORT_BATCH, 4)); puts(out);
    r.utc = 0;
    for (i = 0; i < 4; ++i) {
        r.seq = 41U + i;
        r.uptime_ms = 1203992U + i * 300000U;
        r.error = (uint16_t)(i == 1U ? 1U : 0U);
        r.ph_x10 = (uint16_t)(i == 2U ? 141U : 140U);
        assert(A2Wire_Sample(out, ID, SHORT_BATCH, i, 4, &r)); puts(out);
    }
    r.boot = r.seq = r.uptime_ms = 0xffffffffU;
    r.temp_x10 = -32768;
    r.ec = 65535U;
    r.water_x10 = 1000;
    assert(A2Wire_Sample(out, "abcdefghijklmnopqrst_12", BATCH, 39, 40, &r)); puts(out);
    return 0;
}

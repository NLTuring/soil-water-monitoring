/* Offline host only. Read the ASCII fixture emitted by gnss_vectors.mjs.
 * Link only the authenticated codec, Monocypher and G2.1 computation. */
#if !defined(A3_FIXTURE) || !defined(A3_BRIDGE_LAB) || !defined(R8_HAL_HOST_STUB_H)
#error Public host fixture required
#endif
#include "app_config.h"
#include "a2_air.h"
#include "a3_codec.h"
#include "gnss_g2.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifndef A3_LAB_CONFIG_H
#error Expected the isolated R2 configuration
#endif

const char *A2Air_Device(void) { return CLOUD_DEVICE_ID; }
static unsigned row;
#define REQUIRE(ok) do { if (!(ok)) { fprintf(stderr, "FAIL line %d, input row %u: %s\n", \
    __LINE__, row, #ok); exit(1); } } while (0)

static void line(char *out, int capacity)
{
    size_t n;
    ++row;
    REQUIRE(fgets(out, capacity, stdin));
    n = strcspn(out, "\r\n");
    REQUIRE(n && out[n] == '\n' && !out[n+1]);
    out[n] = 0;
}

static unsigned unhex(uint8_t *out, unsigned capacity)
{
    static const char digits[] = "0123456789abcdef";
    char text[402];
    unsigned i, n;
    line(text, sizeof(text));
    n = (unsigned)strlen(text);
    REQUIRE(!(n % 2) && n / 2 <= capacity);
    for (i = 0; i < n; i += 2) {
        const char *hi = strchr(digits, text[i]), *lo = strchr(digits, text[i+1]);
        REQUIRE(hi && lo);
        out[i/2] = (uint8_t)((hi - digits) * 16 + (lo - digits));
    }
    return n / 2;
}

static void codec(const char *ops, int synthetic)
{
    uint8_t salt[16], plain[200], decoded[25], wrong[16];
    uint32_t seq, up = 0, down = 0;
    char wire[322], encoded[321];
    REQUIRE(unhex(salt, sizeof(salt)) == 16);
    memcpy(wrong, salt, 16);
    wrong[0] ^= 1;
    for (; *ops; ++ops) {
        unsigned len = unhex(plain, sizeof(plain));
        line(wire, sizeof(wire));
        REQUIRE(plain[0] == *ops);
        if (strchr("SVG", *ops)) {
            REQUIRE(A3_Encode(salt, ++up, plain, len, encoded));
            REQUIRE(!strcmp(encoded, wire));
        } else {
            REQUIRE(len <= sizeof(decoded));
            REQUIRE(A3_Decode(salt, wire, &seq, decoded) == (int)len);
            REQUIRE(seq == ++down && !memcmp(decoded, plain, len));
            if (synthetic) REQUIRE(len == 20 && decoded[3] == down && A3_Get32(decoded+16) == 20 + down);
            if (*ops == 'g' || *ops == 'e') REQUIRE(synthetic || A3_Get32(decoded+16) == up);
            REQUIRE(!A3_Decode(wrong, wire, &seq, decoded));
            REQUIRE(strlen(wire) > 12);
            wire[12] = wire[12] == 'A' ? 'B' : 'A';
            REQUIRE(!A3_Decode(salt, wire, &seq, decoded));
        }
    }
    if (synthetic) REQUIRE(up == 0 && down == 11);
    else REQUIRE(up == 10 && down == 15);
}

static unsigned window(unsigned test)
{
    char id[10], kind[3], expected[322], got[321], fields[200];
    unsigned slot, count = 0;
    const char *final;
    line(id, sizeof(id));
    line(kind, sizeof(kind));
    REQUIRE(strlen(id) == 8 && strlen(kind) == 1 && strchr("WTE", kind[0]));
    G2_Init(0);
    G2_CommandResult(G2_POWER_ON, kind[0] != 'E', 0);
    if (kind[0] != 'E') G2_CommandResult(G2_ENABLE_URC, 1, 0);
    if (kind[0] == 'T') G2_Tick(600000);
    if (kind[0] != 'W') {
        REQUIRE(!G2_SamplePayload(id, 1, got, sizeof(got)));
    } else {
        /* A valid fix starts the window. A later explicit no-fix can clear
         * the first slot, so a fully closed all-no-fix window is possible. */
        G2_Observe("1,1,20261216010000.000,0,0,10,0,0,3,,1.00,2,1,,15,8,0,,44,,");
        for (slot = 1; slot <= G2_SLOT_COUNT; ++slot) {
            line(fields, sizeof(fields));
            line(expected, sizeof(expected));
            G2_Tick(slot * 10000U - 1000U);
            G2_Observe(fields);
            if (test == 0 && slot == 1) /* a changed point within the same UTC second */
                G2_Observe("1,1,20261216010009.999,12,13,10,0,0,3,,0.90,2,1,,15,9,0,,44,,");
            G2_Tick(slot * 10000U - 1U);
            REQUIRE(!G2_LocationPayload(id));
            REQUIRE(!G2_SamplePayload(id, slot, got, sizeof(got)));
            G2_Tick(slot * 10000U);
            REQUIRE(G2_SamplePayload(id, slot, got, sizeof(got)));
            REQUIRE(!strcmp(expected, got));
            ++count;
        }
    }
    line(expected, sizeof(expected));
    final = G2_LocationPayload(id);
    REQUIRE(final && !strcmp(expected, final));
    return count + 1;
}

int main(void)
{
    unsigned i, original = 0, edges = 0;
    REQUIRE(!strcmp(A2Air_Device(), "ws_dev_demo"));
    codec("SBSKVvGgGgGgGgGeQSKGgCL14", 0);
    codec("eeeeeeeeeee", 1);
    puts("PASS firmware A3_Encode 10/10 original uplinks, A3_Decode 15/15 original downlinks + 11 synthetic e; wrong salt/modified downlinks rejected");
    for (i = 0; i < 6; ++i) original += window(i);
    for (; i < 10; ++i) edges += window(i);
    REQUIRE(original == 54 && edges == 52 && getchar() == EOF && !ferror(stdin));
    puts("PASS firmware G2.1 54/54 public sample/final payloads + 52/52 geometry payloads, no early final, same-second change ignored");
    return 0;
}

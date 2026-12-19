/* Host-only A3 codec check. Input is wire_input.py, including the lost frame.
 * Keep cryptographic verification separate from delivery and device policy. */
#if !defined(A3_BRIDGE_LAB) || !defined(A3_FIXTURE) || !defined(R8_HAL_HOST_STUB_H)
#error Host fixture required
#endif
#include "app_config.h"
#include "a2_air.h"
#include "a3_codec.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#ifndef A3_LAB_CONFIG_H
#error Isolated R2 configuration required
#endif

static unsigned row, wrong_station, corrupt, truncated;
const char *A2Air_Device(void) { return wrong_station ? "ws_alt_demo" : CLOUD_DEVICE_ID; }
#define CHECK(test) do { if (!(test)) { fprintf(stderr, "FAIL wire.c:%d, frame %u, %s\n", \
    __LINE__, row, #test); exit(1); } } while (0)

static unsigned unhex(const char *text, uint8_t *out, unsigned max)
{
    static const char digits[] = "0123456789abcdef";
    unsigned n = (unsigned)strlen(text), i;
    CHECK(n && !(n % 2) && n / 2 <= max);
    for (i = 0; i < n; i += 2) {
        const char *hi = strchr(digits, text[i]), *lo = strchr(digits, text[i + 1]);
        CHECK(hi && lo);
        out[i / 2] = (uint8_t)((hi - digits) * 16 + (lo - digits));
    }
    return n / 2;
}

static unsigned number(const char *s)
{
    unsigned n = 0;
    CHECK(*s && strlen(s) <= 9 && (s[0] != '0' || !s[1]));
    while (*s) {
        CHECK(*s >= '0' && *s <= '9');
        n = n * 10 + (unsigned)(*s++ - '0');
    }
    return n;
}

static void read_fields(char *fields[7])
{
    static char line[640];
    unsigned i;
    char *p;
    CHECK(fgets(line, sizeof(line), stdin));
    p = strchr(line, '\n');
    CHECK(p && !p[1]);
    *p = '\0';
    fields[0] = line;
    for (i = 1; i < 7; ++i) {
        p = strchr(fields[i-1], ' ');
        CHECK(p && p > fields[i-1]);
        *p = '\0';
        fields[i] = p + 1;
    }
    CHECK(*fields[6] && !strchr(fields[6], ' '));
}

static void reject_bad_downlinks(const uint8_t salt[16], const uint8_t other[16], char *wire)
{
    uint8_t plain[25];
    uint32_t seq;
    unsigned i;
    CHECK(!A3_Decode(other, wire, &seq, plain));
    wrong_station = 1;
    CHECK(!A3_Decode(salt, wire, &seq, plain));
    wrong_station = 0;
    for (i = 0; wire[i]; ++i) {
        char saved = wire[i];
        wire[i] = saved == 'A' ? 'B' : 'A';
        CHECK(!A3_Decode(salt, wire, &seq, plain));
        ++corrupt;
        wire[i] = 0;
        CHECK(!A3_Decode(salt, wire, &seq, plain));
        ++truncated;
        wire[i] = saved;
    }
}

int main(void)
{
    static const char ops[] = "SBSKVvQSKVvLVvGgGgQSK" "SBSKQSKVvVvGgSKSKQSK";
    uint8_t salt[2][16], incoming[16], plain[200], decoded[25];
    char *fields[7], encoded[321];
    unsigned up[2] = {0}, down[2] = {0}, received[2] = {0}, delivered = 0;
    CHECK(!strcmp(A2Air_Device(), "ws_dev_demo") && sizeof(ops) == 42);
    CHECK(unhex("926597872fc3fe102ab91263668abc05", salt[0], 16) == 16);
    CHECK(unhex("29120b28b78333f9db7f026c76d564d5", salt[1], 16) == 16);
    for (row = 1; row <= 41; ++row) {
        unsigned session = row > 21, len, seq, lost;
        unsigned elapsed = row < 13 ? 0 : row < 19 ? 701 : row < 39 ? 10701 : 11501;
        const uint8_t *current = salt[session];
        char op = ops[row - 1];
        read_fields(fields);
        CHECK(unhex(fields[0], incoming, 16) == 16 && !memcmp(incoming, current, 16));
        CHECK(number(fields[1]) == elapsed);
        seq = number(fields[3]);
        lost = number(fields[4]);
        CHECK(lost == (row == 11));
        len = unhex(fields[5], plain, sizeof(plain));
        CHECK(plain[0] == op);
        if (strchr("SVG", op)) {
            CHECK(!strcmp(fields[2], "up") && seq == ++up[session]);
            CHECK(!A3_Encode(current, 0, plain, len, encoded));
            CHECK(A3_Encode(current, seq, plain, len, encoded));
            CHECK(!strcmp(encoded, fields[6]));
            CHECK(!A3_Decode(current, encoded, &seq, decoded));
        } else {
            uint32_t actual;
            CHECK(!strcmp(fields[2], "down") && seq == ++down[session]);
            CHECK(len <= sizeof(decoded));
            CHECK(A3_Decode(current, fields[6], &actual, decoded) == (int)len);
            CHECK(actual == seq && !memcmp(plain, decoded, len));
            reject_bad_downlinks(current, salt[1 - session], fields[6]);
            if (lost) {
                CHECK(op == 'v' && seq == 6 && received[0] == 5);
                continue;
            }
            CHECK(actual == received[session] + (row == 12 ? 2 : 1));
            received[session] = actual;
        }
        ++delivered;
    }
    CHECK(getchar() == EOF && !ferror(stdin));
    CHECK(up[0] == 9 && down[0] == 12 && up[1] == 9 && down[1] == 11 && delivered == 40);
    puts("PASS firmware A3_Encode 18/18 exact uplinks, A3_Decode 23/23 authenticated downlinks");
    puts("PASS separate counters per salt, zero-seq encode + uplink-as-downlink rejected, lost frame 11 verified only, next downlink 5 -> 7");
    printf("PASS firmware wrong station + cross-salt rejected 23/23 each, %u text mutations and %u truncated prefixes rejected\n",
           corrupt, truncated);
    return 0;
}

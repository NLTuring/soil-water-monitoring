/* A3 TFT preview. One pixel = one luma 8x8 block's DC mean, sharing
 * chroma per MCU. Skip the AC values but consume every run and bit.
 * Single baseline YCbCr scan, 4:4:4 / 4:2:2 / 4:2:0, no heap or RGB frame. */
#include "a3_ui_jpeg.h"
#include "screen_lcd.h"
#include "tf_logic.h"
#include <string.h>

typedef struct {
    uint8_t lengths[16], symbols[162];
    unsigned used;
} Huffman;

static struct {
    A3Photo p;
    uint8_t buffer[1024], qdc[4];
    uint32_t pos, end, crc;
    unsigned nbits, value, bad, started;
    unsigned h, v, w8, h8, x, y, restart, interval, number;
    unsigned qt[3], dc[3], ac[3];
    int predictor[3];
    Huffman huff[2][2]; /* class, selector */
} j;

static unsigned octet(void)
{
    if (j.bad || j.pos >= j.p.bytes) { j.bad = 1; return 0; }
    if (j.pos == j.end) {
        unsigned n = j.p.bytes - j.pos;
        if (n > sizeof(j.buffer)) n = sizeof(j.buffer);
        if (!A3Cam_Read(&j.p, j.pos, j.buffer, n)) { j.bad = 1; return 0; }
        j.crc = TF_Crc32Update(j.crc, j.buffer, n);
        j.end += n;
    }
    return j.buffer[j.pos++ % sizeof(j.buffer)];
}

static unsigned word(void)
{
    unsigned high = octet();
    return high * 256U + octet();
}

static int tables(unsigned marker, uint32_t stop)
{
    while (!j.bad && j.pos < stop) {
        unsigned a = octet(), i, n = 0, space = 1;
        Huffman *h;
        if (marker == 0xdbU) {
            if (a >= 4U || stop - j.pos < 64U) return 0;
            j.qdc[a] = (uint8_t)octet();
            for (i = 1; i < 64U; ++i) (void)octet();
        } else {
            if ((a & ~0x11U) || stop - j.pos < 16U) return 0;
            h = &j.huff[a >> 4][a & 1U];
            for (i = 0; i < 16U; ++i) {
                h->lengths[i] = (uint8_t)octet();
                space *= 2U;
                if (h->lengths[i] >= space) return 0; /* disallow all-ones code */
                space -= h->lengths[i];
                n += h->lengths[i];
            }
            if (!n || n > sizeof(h->symbols) || stop - j.pos < n) return 0;
            for (i = 0; i < n; ++i) h->symbols[i] = (uint8_t)octet();
            h->used = n;
        }
    }
    return !j.bad && j.pos == stop;
}

static int header(void)
{
    unsigned i, m, size, a, b;
    uint32_t stop;
    if (word() != 0xffd8U) return 0;
    while (!j.bad && j.pos < 4096U) {
        if (octet() != 255U) return 0;
        m = octet();
        size = word();
        if (size < 2U || size > 4096U) return 0;
        stop = j.pos + size - 2U;
        if (stop > 4096U || stop > j.p.bytes) return 0;
        if (m == 0xdbU || m == 0xc4U) {
            if (!tables(m, stop)) return 0;
        } else if (m == 0xc0U) {
            if (j.h || size != 17U || octet() != 8U) return 0;
            j.h8 = (word() + 7U) / 8U;
            j.w8 = (word() + 7U) / 8U;
            if (!j.w8 || j.w8 > 160U || !j.h8 || j.h8 > 120U || octet() != 3U) return 0;
            for (i = 0; i < 3U; ++i) {
                if (octet() != i + 1U) return 0;
                a = octet();
                if (i) { if (a != 0x11U) return 0; }
                else {
                    if (a != 0x11U && a != 0x21U && a != 0x22U) return 0;
                    j.h = a >> 4;
                    j.v = a & 15U;
                }
                j.qt[i] = octet();
                if (j.qt[i] >= 4U) return 0;
            }
        } else if (m == 0xddU) {
            if (size != 4U) return 0;
            j.interval = word();
        } else if (m == 0xdaU) {
            if (!j.h || size != 12U || octet() != 3U) return 0;
            for (i = 0; i < 3U; ++i) {
                if (octet() != i + 1U) return 0;
                a = octet();
                b = a & 15U;
                a >>= 4;
                if (a > 1U || b > 1U || !j.qdc[j.qt[i]] ||
                    !j.huff[0][a].used || !j.huff[1][b].used) return 0;
                j.dc[i] = a;
                j.ac[i] = b;
            }
            return word() == 63U && !octet() && !j.bad;
        } else if (m == 0xfeU || (m >= 0xe0U && m <= 0xefU)) {
            while (j.pos < stop && !j.bad) (void)octet();
        } else return 0;
    }
    return 0;
}

static unsigned bits(unsigned n)
{
    unsigned out = 0;
    while (n--) {
        if (!j.nbits) {
            j.value = octet();
            if (j.value == 255U && octet() != 0U) j.bad = 1;
            j.nbits = 8U;
        }
        out = (out << 1) | ((j.value >> --j.nbits) & 1U);
    }
    return out;
}

static unsigned symbol(const Huffman *h)
{
    unsigned i, base = 0, code = 0;
    for (i = 0; i < 16U; ++i) {
        code = code * 2U + bits(1U);
        if (code < h->lengths[i]) return h->symbols[base + code];
        code -= h->lengths[i];
        base += h->lengths[i];
    }
    j.bad = 1;
    return 0;
}

static int block(unsigned c)
{
    unsigned n, s, k = 1U;
    int diff, dc;
    n = symbol(&j.huff[0][j.dc[c]]);
    if (n > 11U) { j.bad = 1; return 0; }
    diff = (int)bits(n);
    if (n && diff < (1 << (n - 1U))) diff -= (1 << n) - 1;
    j.predictor[c] += diff;
    if (j.predictor[c] < -2048 || j.predictor[c] > 2047) { j.bad = 1; return 0; }
    while (k < 64U && !j.bad) {
        s = symbol(&j.huff[1][j.ac[c]]);
        if (!s) break;
        n = s & 15U;
        k += (s >> 4) + 1U;
        if ((!n && s != 240U) || n > 10U || k > 64U) { j.bad = 1; return 0; }
        (void)bits(n);
    }
    dc = j.predictor[c] * (int)j.qdc[j.qt[c]];
    return (dc + (dc < 0 ? -4 : 4)) / 8;
}

static unsigned clamp(int x)
{
    return x < 0 ? 0U : x > 255 ? 255U : (unsigned)x;
}

static int mcu(void)
{
    int lum[4], cb, cr;
    unsigned i;
    if (j.interval && j.number && !(j.number % j.interval)) {
        j.nbits = 0;
        if (word() != 0xffd0U + (j.restart++ & 7U)) return 0;
        memset(j.predictor, 0, sizeof(j.predictor));
    }
    for (i = 0; i < j.h * j.v; ++i) lum[i] = block(0) + 128;
    cb = block(1);
    cr = block(2);
    if (j.bad) return 0;
    for (i = 0; i < j.h * j.v; ++i) {
        unsigned x = j.x + i % j.h, y = j.y + i / j.h;
        unsigned r = clamp(lum[i] + 359 * cr / 256);
        unsigned g = clamp(lum[i] - (88 * cb + 183 * cr) / 256);
        unsigned b = clamp(lum[i] + 454 * cb / 256);
        if (x < j.w8 && y < j.h8)
            LCD_Pixel((uint16_t)((240U - j.w8) / 2U + x), (uint16_t)(83U + (120U - j.h8) / 2U + y),
                      (uint16_t)((r >> 3 << 11) | (g >> 2 << 5) | (b >> 3)));
    }
    ++j.number;
    j.x += j.h;
    if (j.x >= j.w8) { j.x = 0; j.y += j.v; }
    return 1;
}

void A3Thumb_Start(const A3Photo *photo)
{
    memset(&j, 0, sizeof(j));
    j.p = *photo;
    j.crc = 0xffffffffU;
}

int A3Thumb_Step(void)
{
    unsigned n;
    if (j.bad) return -1;
    if (!j.started) {
        if (!header()) { j.bad = 1; return -1; }
        j.started = 1;
    }
    for (n = 0; n < 12U && j.y < j.h8; ++n) {
        if (!mcu()) { j.bad = 1; return -1; }
    }
    if (j.y < j.h8) return 0;
    if (word() != 0xffd9U || j.bad || j.pos != j.p.bytes || (~j.crc) != j.p.crc) {
        j.bad = 1;
        return -1;
    }
    return 1;
}

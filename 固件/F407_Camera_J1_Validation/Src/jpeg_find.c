#include "jpeg_find.h"
/* Baseline JPEG structure (ITU-T T.81 B.1): SOI, length-prefixed marker
 * segments, SOS, entropy-coded data where a literal 0xFF is followed by 0x00
 * (stuffing) or RST0..7, then EOI. Only the first image after SOI is taken. */
int jpeg_locate(const uint8_t *buf, uint32_t len, uint32_t *start, uint32_t *size)
{
  uint32_t i, s, limit = len < JPEG_SOI_SEARCH ? len : JPEG_SOI_SEARCH;
  for (s = 0U; s + 1U < limit; ++s)
    if (buf[s] == 0xFFU && buf[s + 1U] == 0xD8U) break;
  if (s + 1U >= limit) return JPEG_NO_SOI;
  i = s + 2U;
  for (;;) {                                    /* header segments up to SOS */
    uint8_t m; uint32_t seg;
    if (i + 4U > len) return JPEG_NO_EOI;
    if (buf[i] != 0xFFU) return JPEG_BAD_HEADER;
    m = buf[i + 1U];
    if (m == 0xFFU) { ++i; continue; }          /* fill byte before a marker */
    if (m == 0xD8U || m == 0xD9U || m == 0x00U || (m >= 0xD0U && m <= 0xD7U)) return JPEG_BAD_HEADER;
    seg = ((uint32_t)buf[i + 2U] << 8) | buf[i + 3U];
    if (seg < 2U) return JPEG_BAD_HEADER;
    if (i + 2U + seg > len) return JPEG_NO_EOI;
    i += 2U + seg;
    if (m == 0xDAU) break;                      /* SOS: entropy data follows */
  }
  for (; i + 1U < len; ++i) {                   /* entropy-coded segment */
    uint8_t m;
    if (buf[i] != 0xFFU) continue;
    m = buf[i + 1U];
    if (m == 0x00U || (m >= 0xD0U && m <= 0xD7U)) { ++i; continue; }
    if (m == 0xD9U) { *start = s; *size = i + 2U - s; return JPEG_OK; }
    if (m == 0xFFU) continue;                   /* fill byte; recheck next */
    return JPEG_BAD_SCAN;                       /* any other marker: not one baseline scan */
  }
  return JPEG_NO_EOI;
}
const char *jpeg_status(int status)
{
  switch (status) {
    case JPEG_OK: return "OK";
    case JPEG_NO_SOI: return "no-SOI";
    case JPEG_BAD_HEADER: return "bad-header";
    case JPEG_NO_EOI: return "no-EOI";
    case JPEG_BAD_SCAN: return "bad-scan";
    default: return "unknown";
  }
}

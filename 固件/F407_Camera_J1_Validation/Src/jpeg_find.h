#ifndef JPEG_FIND_H
#define JPEG_FIND_H
#include <stdint.h>
/* J1: locate one baseline JPEG (SOI .. matching EOI) inside a DCMI capture.
 * Marker segments are skipped by their length up to SOS, then the entropy
 * data is scanned, so an FF D9 pair inside a table cannot end the image. */
#define JPEG_SOI_SEARCH 1024U
enum { JPEG_OK = 0, JPEG_NO_SOI = 1, JPEG_BAD_HEADER = 2, JPEG_NO_EOI = 3, JPEG_BAD_SCAN = 4 };
int jpeg_locate(const uint8_t *buf, uint32_t len, uint32_t *start, uint32_t *size);
const char *jpeg_status(int status);
#endif

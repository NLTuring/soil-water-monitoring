#ifndef C3_IMAGE_H
#define C3_IMAGE_H
#include <stdint.h>
#define CAM_W 160U
#define CAM_H 120U
#define FRAME_BYTES (CAM_W*CAM_H*2U)
#define FRAME_WORDS (FRAME_BYTES/4U)
#define BMP_ROW (CAM_W*3U)
#define BMP_HEAD 54U
#define BMP_BYTES (BMP_HEAD+BMP_ROW*CAM_H)
void bmp_header(uint8_t *dst);
void bmp_row(uint8_t *dst, const uint8_t *raw, unsigned file_row);
/* C4 diagnostic statistics over the whole raw frame, channels expanded to
 * 8 bit exactly as in bmp_row. Index 0=R 1=G 2=B 3=luma (77R+150G+29B)/256.
 * Diagnostic only: never an imaging pass criterion. */
typedef struct { uint8_t mean[4], min[4], max[4]; } FrameStats;
void frame_stats(const uint8_t *raw, FrameStats *s);
#endif

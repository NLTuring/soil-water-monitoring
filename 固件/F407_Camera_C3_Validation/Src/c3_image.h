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
#endif

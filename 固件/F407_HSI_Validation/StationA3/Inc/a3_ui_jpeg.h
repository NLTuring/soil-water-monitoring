#ifndef A3_UI_JPEG_H
#define A3_UI_JPEG_H
#include "a3_camera.h"

/* Stream a baseline OV5640 JPEG from TF into a centered 160x120 viewport.
 * Start replaces any previous decode. No FIL is held between calls. */
void A3Thumb_Start(const A3Photo *photo);
int A3Thumb_Step(void); /* 0 busy, +1 done & CRC verified, -1 invalid/read failure */

#endif

#ifndef A3_CAMERA_H
#define A3_CAMERA_H
#include <stdint.h>

/* All callbacks are main-loop only. The caller owns the FatFs mount.
 * group identifies the same job across resets. slot is 0..3, not a heading. */
typedef struct {
    uint32_t group, slot, utc, bytes, crc, id;
} A3Photo;

void A3Cam_Init(void);
void A3Cam_Poll(uint32_t now, int mounted, int can_io);
int A3Cam_Start(uint32_t group, unsigned slot, uint32_t utc);
int A3Cam_Busy(void);
int A3Cam_Result(void);             /* consumes +1 saved/reused or -1 failed */
const char *A3Cam_State(void);
int A3Cam_History(unsigned back, A3Photo *out);  /* newest = 0 */
int A3Cam_Next(uint32_t after, A3Photo *out);   /* next committed id > after */
int A3Cam_Read(const A3Photo *p, uint32_t offset, void *buf, unsigned count);
void A3Cam_Path(const A3Photo *p, char *path);   /* 32 bytes */
void *A3Cam_Work(unsigned *bytes);  /* idle only, invalidated by Start */
#endif

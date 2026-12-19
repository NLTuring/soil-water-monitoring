#ifndef A2_UPLOAD_H
#define A2_UPLOAD_H
#include <stdint.h>
void A2Upload_Init(uint32_t now);
int A2Upload_Mount(void);
void A2Upload_Request(void);
void A2Upload_Status(void);
/* Main loop only. Zero asks the owner to invalidate the current mount. */
int A2Upload_Poll(uint32_t now, int mounted, int can_io);
#endif

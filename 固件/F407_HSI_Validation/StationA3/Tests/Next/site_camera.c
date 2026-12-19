/* Real R2 camera owner, only SCCB, registers and DMA are simulated. */
#define A3_CAM_HOST
#include "../../R2/a3_camera.c"
unsigned site_shots(void) { return fake_shots; }
int site_before_publish(void) { return cam.step==PUBLISH; }
void site_no_sensor(int missing) { fake_mode=missing ? NO_SENSOR : OK_FRAME; }


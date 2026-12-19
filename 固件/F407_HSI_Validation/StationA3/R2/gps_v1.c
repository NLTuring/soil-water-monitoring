#include "control_v1.h"
#include "../Src/a3_gps.c"

/* Number of closed slots, not the number of valid fixes or network ACKs. */
unsigned V1GPS_Progress(void) { return closed; }

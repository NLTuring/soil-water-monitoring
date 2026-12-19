/* No modem owner in the offline R2 board target. */
#ifndef A3_R2_OFFLINE_ONLY
#error This adapter is only for the RF-disabled local test target
#endif
#include "a2_air.h"
#include "a3_gps.h"
#include "a3_link.h"
#include "a3_schedule.h"
#include <stdint.h>
#include <string.h>

static uint32_t tick_seen;
static char device[] = "ws_dev_offline";
volatile uint32_t g_air_uart_init_status=1U; /* HAL_ERROR: offline test has no modem */
int A2Air_Init(void) { return 1; }
void A2Air_Poll(uint32_t now) { tick_seen = now; A3GPS_Tick(now); }
uint32_t A2Air_Session(void) { return 0; }
int A2Air_Send(const char *payload) { (void)payload; return 0; }
int A2Air_Result(void) { return 0; }
int A2Air_Read(char out[64]) { if (out) out[0]=0; return 0; }
const char *A2Air_State(void) { return "OFFLINE TEST"; }
const char *A2Air_Device(void) { return device; }
int A3Air_Down(char out[64]) { if (out) out[0]=0; return 0; }void A3Air_Errors(uint32_t *overflow,uint32_t *uart_errors)
{
    if (overflow) *overflow=0;
    if (uart_errors) *uart_errors=0;
}
uint32_t A2Air_OfflineTick(void) { return tick_seen; }

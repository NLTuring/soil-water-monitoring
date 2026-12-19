#ifndef STATION_A3_GPS_H
#define STATION_A3_GPS_H
#include <stdint.h>

/* Main loop only. The parent supplies a unique, nonzero ID for each new
 * request and is responsible for durable command replay protection.
 * 1 accepted, 2 duplicate (no action), 0 busy, -1 invalid/no UART. */
int A3GPS_Request(uint32_t task_id, uint32_t now);
int A3GPS_Busy(void);
int A3GPS_Result(void);  /* latest local result: +1 fix, -1 failed, 0 pending/idle */
const char *A3GPS_State(void);
/* Retained most recent valid point in this boot, even after a failed task. */
int A3GPS_Fix(int32_t *lat_e6, int32_t *lon_e6);
uint32_t A3GPS_Task(void);
unsigned A3GPS_Pending(void);  /* tasks in RAM, including active acquisition */
int A3GPS_OffAlarm(void);
void A3GPS_Tick(uint32_t now); /* already invoked by Air780_Mqtt_Poll */

/* The parent is the only MQTT publisher. Once Next returns non-NULL,
 * submit immediately and call Sent only if Air accepted the payload.
 * Feed Ack exclusively from the verified /ack topic. The return value is
 * 1 for GNSS-class messages, including stale or mismatched receipts. */
const char *A3GPS_Next(uint32_t now);
void A3GPS_Sent(uint32_t now);
int A3GPS_Ack(const char *msg);

#endif

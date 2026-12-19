#ifndef SCREEN_DEVICES_H
#define SCREEN_DEVICES_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define SCREEN_TOUCH_WIDTH   240U
#define SCREEN_TOUCH_HEIGHT  320U
#define SCREEN_TOUCH_DOWN    0U
#define SCREEN_TOUCH_UP      1U
#define SCREEN_TOUCH_CONTACT 2U

typedef struct {
    uint8_t count;
    uint8_t event[2];
    uint8_t id[2];
    uint16_t x[2];
    uint16_t y[2];
} ScreenTouchSample;

typedef struct {
    uint16_t als;             /* Raw 16-bit ALS count, not calibrated lux. */
    uint16_t ir;              /* Raw 10-bit IR count. */
    uint16_t ps;              /* Raw 10-bit proximity count, not distance. */
    uint8_t ir_invalid;
    uint8_t ps_invalid;
    uint8_t object_near;       /* AP3216C comparator flag, not a distance. */
    uint8_t raw[6];            /* Exact registers 0x0A..0x0F, committed together. */
} ScreenLightSample;

extern volatile uint32_t g_touch_present;
extern volatile uint32_t g_light_present;
extern volatile uint32_t g_touch_errors;
extern volatile uint32_t g_light_errors;
extern volatile uint32_t g_touch_chip_id;
extern volatile uint32_t g_touch_firmware_id;
extern volatile uint32_t g_touch_id_expected;
extern volatile uint32_t g_light_mode;
extern volatile uint32_t g_touch_last_i2c_error;
extern volatile uint32_t g_light_last_i2c_error;

/* Caller initializes hi2c2 and performs the shared LCD/touch reset first.
 * Repeating Init is supported. It never operates the shared reset pin.
 * Error counters are cumulative across repeated initialization attempts. */
void ScreenDevices_Init(void);

/* 0: a valid snapshot was copied; -1: unavailable, malformed, or I2C failure.
 * On failure the caller's output is unchanged. A successful count=0 means
 * no contacts. Read failure must not be treated as a finger release.
 * Coordinates are raw portrait coordinates, x=0..239 and y=0..319. */
int ScreenTouch_Read(ScreenTouchSample *sample);
int ScreenLight_Read(ScreenLightSample *sample);

/* One bounded readiness probe per 7-bit address 1..126; logs ACK addresses.
 * An ACK is only a bus response and is not a device identification. */
void ScreenDevices_Scan(void);

#ifdef __cplusplus
}
#endif

#endif

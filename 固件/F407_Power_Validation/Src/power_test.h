#ifndef POWER_TEST_H
#define POWER_TEST_H

#include <stdint.h>

typedef enum { CAM_INIT, CAM_NO_ID, CAM_CONFIG, CAM_NO_SYNC, CAM_STREAM, CAM_SLEEP } CameraState;
typedef enum { AIR_WAIT, AIR_CHECK, AIR_ON, AIR_LTE } AirState;
typedef struct {
    uint32_t bus_mV;
    uint32_t current_mA;
    uint32_t power_mW;
    uint32_t max_mA;
    uint32_t max_mW;
    uint32_t samples;
    uint8_t valid;
    uint8_t overflow;
} PowerMeter;

void Camera_Init(void);
void Camera_SetStandby(int standby);
CameraState Camera_Poll(void);
void Air_Init(void);
AirState Air_Poll(void);
void Meter_Poll(PowerMeter *meter, int all_on);
void Meter_Start(PowerMeter *meter, int low_power);
void Board_Init(void);
void Screen_Init(void);

#endif

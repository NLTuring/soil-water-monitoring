#ifndef POWER_PROBE_H
#define POWER_PROBE_H

#include <stdint.h>

/* Last CRC-checked CN4 reading for Keil Watch. Check Probe_Ready() before use. */
typedef struct {
    uint16_t water_x10;
    int16_t temperature_x10;
    uint16_t ec_uScm;
    uint16_t ph_x10;
    uint32_t sampled_ms;
    uint32_t good;
    uint32_t failed;
    uint8_t valid;
} ProbeReading;

extern volatile ProbeReading g_probe;

void Probe_Init(void);
void Probe_Poll(void);
int Probe_Ready(void);
uint32_t Probe_Count(void);

#endif

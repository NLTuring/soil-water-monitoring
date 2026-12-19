#ifndef A3_APP_H
#define A3_APP_H
#include <stdint.h>
/* Time of day in Beijing minutes, strictly increasing, no duplicates. */
typedef struct {
    uint32_t version;
    uint16_t sample_s, upload_min, dark_s;
    uint8_t brightness, count;
    uint16_t minute[4];
} A3Config;
/* 10..3600 s, 1..120 min, 15..3600 s, 5..100%, 0..4 alarms. */
const A3Config *A3_Config(void);
int A3_Apply(const A3Config *edited); /* validate against version, persist first. 1 success */
int A3_Shoot(unsigned count); /* 1 or 4. returns 1 on acceptance */
int A3_Locate(void); /* returns 1 on acceptance */
const char *A3_Shutter(void); /* status up to 18 chars */
const char *A3_Sync(void);
const char *A3_Power(void); /* input rail in V, mA, NOT battery SOC */
const char *A3_Battery(void);
int A3_Upload(void); /* 1: accepted only with mounted TF and drained RAM */
void A3_Init(uint32_t boot);
#ifdef A3_R2_ENROLLMENT
int A3_R2_EnrollIfBlank(void); /* only after Board_Mount, before any other TF writer */
#endif
void A3_Mount(int mounted);
void A3_Poll(uint32_t now,int can_io);
#endif

#ifndef INA226_TEST_H
#define INA226_TEST_H
#include "main.h"
#ifdef __cplusplus
extern "C" {
#endif

/* Board U28: A1=A0=GND, R2=15 milliohm. HAL uses address7 << 1. */
#define INA226_ADDRESS_7BIT          0x40U
#define INA226_SHUNT_MICROOHMS      15000U
#define INA226_CURRENT_LSB_UA        100U
#define INA226_CALIBRATION           3413U

extern volatile uint32_t g_ina_ready, g_ina_valid, g_ina_sample_count;
extern volatile uint32_t g_ina_error_count, g_ina_last_status, g_ina_i2c_error;
extern volatile uint32_t g_ina_stage, g_ina_last_reg, g_ina_address;
extern volatile uint32_t g_ina_manufacturer_id, g_ina_die_id;
extern volatile uint32_t g_ina_config, g_ina_calibration, g_ina_mask;
extern volatile uint32_t g_ina_bus_mV, g_ina_power_uW, g_ina_math_overflow;
extern volatile int32_t g_ina_shunt_nV, g_ina_current_uA, g_ina_shunt_current_uA;
extern volatile uint32_t g_ina_sample_ms, g_ina_scl_level, g_ina_sda_level;

void INA226_Test_Init(void);
void INA226_Test_Poll(uint32_t now_ms);
#ifdef __cplusplus
}
#endif
#endif

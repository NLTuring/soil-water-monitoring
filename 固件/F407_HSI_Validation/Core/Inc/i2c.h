#ifndef __I2C_H
#define __I2C_H
#ifdef __cplusplus
extern "C" {
#endif
#include "main.h"
extern I2C_HandleTypeDef hi2c2;
extern volatile uint32_t g_i2c2_init_status;
typedef struct
{
  uint32_t cr1, sr1, error, state, scl, sda;
} I2C2_DiagTypeDef;
enum
{
  I2C2_RECOVERY_OK = 0U,
  I2C2_RECOVERY_SCL_LOW = 1U,
  I2C2_RECOVERY_SDA_LOW = 2U,
  I2C2_RECOVERY_INIT_FAILED = 3U,
  I2C2_RECOVERY_IDLE_FAILED = 4U
};
extern volatile uint32_t g_i2c2_recovery_count, g_i2c2_recovery_pulses;
extern volatile uint32_t g_i2c2_release_scl, g_i2c2_release_sda;
extern volatile uint32_t g_i2c2_recovery_result;
void MX_I2C2_Init(void);
void I2C2_Diagnostic(I2C2_DiagTypeDef *diag);
uint32_t I2C2_BusRecover(void);
#ifdef __cplusplus
}
#endif
#endif

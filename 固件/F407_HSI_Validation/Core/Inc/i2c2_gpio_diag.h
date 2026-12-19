#ifndef I2C2_GPIO_DIAG_H
#define I2C2_GPIO_DIAG_H

#ifdef __cplusplus
extern "C" {
#endif

#include "i2c.h"

enum
{
  I2C2_GPIO_OK = 0U,
  I2C2_GPIO_SCL_LOW = 1U,
  I2C2_GPIO_SDA_LOW = 2U,
  I2C2_GPIO_NACK = 3U,
  I2C2_GPIO_BAD_REG = 4U,
  I2C2_GPIO_BAD_ARG = 5U,
  I2C2_GPIO_TIMER_FAILED = 6U
};

enum
{
  I2C2_GPIO_STAGE_IDLE = 0U,
  I2C2_GPIO_STAGE_START = 1U,
  I2C2_GPIO_STAGE_ADDR_W = 2U,
  I2C2_GPIO_STAGE_REG = 3U,
  I2C2_GPIO_STAGE_RESTART = 4U,
  I2C2_GPIO_STAGE_ADDR_R = 5U,
  I2C2_GPIO_STAGE_READ_MSB = 6U,
  I2C2_GPIO_STAGE_READ_LSB = 7U,
  I2C2_GPIO_STAGE_STOP = 8U,
  I2C2_GPIO_STAGE_DONE = 9U
};

#define I2C2_GPIO_ACK_ADDR_W 0x01U
#define I2C2_GPIO_ACK_REG    0x02U
#define I2C2_GPIO_ACK_ADDR_R 0x04U
#define I2C2_GPIO_BIT_NONE   0xFFU

typedef struct
{
  uint32_t status, stage, ack_mask, bit, scl, sda;
} I2C2_SoftDiagTypeDef;

/* Main loop only, interrupts enabled. Fixed address 0x40, only FE/FF ID reads.
 * Returns status and freezes the first failed stage/bit/line snapshot.
 * value is written only after the full read AND STOP succeed.
 * Actual attempts leave PB10/PB11 released GPIO_OD and init_status=HAL_ERROR.
 * Invalid arguments/registers produce no hardware or bus side effects. */
uint32_t I2C2_GPIO_ReadID(uint8_t reg, uint16_t *value,
                        I2C2_SoftDiagTypeDef *diag);

#ifdef __cplusplus
}
#endif
#endif

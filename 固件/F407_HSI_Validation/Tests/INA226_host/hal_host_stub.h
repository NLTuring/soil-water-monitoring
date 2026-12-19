#ifndef INA226_HAL_HOST_STUB_H
#define INA226_HAL_HOST_STUB_H

/* Force-included for host tests only. The production main.h is left intact. */
#define __MAIN_H
#include <stdint.h>

typedef enum { HAL_OK = 0, HAL_ERROR = 1, HAL_BUSY = 2, HAL_TIMEOUT = 3 } HAL_StatusTypeDef;
typedef enum { GPIO_PIN_RESET = 0, GPIO_PIN_SET = 1 } GPIO_PinState;
typedef struct { uint32_t unused; } I2C_HandleTypeDef;
typedef struct { uint32_t unused; } GPIO_TypeDef;

extern GPIO_TypeDef host_gpiob;
#define GPIOB (&host_gpiob)
#define GPIO_PIN_10 ((uint16_t)0x0400U)
#define GPIO_PIN_11 ((uint16_t)0x0800U)
#define I2C_MEMADD_SIZE_8BIT 1U

uint32_t HAL_GetTick(void);
GPIO_PinState HAL_GPIO_ReadPin(GPIO_TypeDef *port, uint16_t pin);
uint32_t HAL_I2C_GetError(I2C_HandleTypeDef *handle);
HAL_StatusTypeDef HAL_I2C_Mem_Read(I2C_HandleTypeDef *handle,
    uint16_t address, uint16_t reg, uint16_t reg_size,
    uint8_t *data, uint16_t size, uint32_t timeout_ms);
HAL_StatusTypeDef HAL_I2C_Mem_Write(I2C_HandleTypeDef *handle,
    uint16_t address, uint16_t reg, uint16_t reg_size,
    uint8_t *data, uint16_t size, uint32_t timeout_ms);
#endif

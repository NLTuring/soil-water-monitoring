#ifndef SCREEN_DEVICES_HOST_HAL_H
#define SCREEN_DEVICES_HOST_HAL_H
#include <stdint.h>
typedef enum { HAL_OK = 0, HAL_ERROR = 1 } HAL_StatusTypeDef;
typedef enum { GPIO_PIN_RESET = 0, GPIO_PIN_SET = 1 } GPIO_PinState;
typedef struct { uint32_t ErrorCode; } I2C_HandleTypeDef;
#define HAL_I2C_ERROR_NONE 0U
#define I2C_MEMADD_SIZE_8BIT 1U
#define GPIOB ((void *)2)
#define GPIO_PIN_10 0x0400U
#define GPIO_PIN_11 0x0800U
HAL_StatusTypeDef HAL_I2C_Mem_Read(I2C_HandleTypeDef *, uint16_t, uint16_t, uint16_t, uint8_t *, uint16_t, uint32_t);
HAL_StatusTypeDef HAL_I2C_Mem_Write(I2C_HandleTypeDef *, uint16_t, uint16_t, uint16_t, uint8_t *, uint16_t, uint32_t);
HAL_StatusTypeDef HAL_I2C_IsDeviceReady(I2C_HandleTypeDef *, uint16_t, uint32_t, uint32_t);
uint32_t HAL_I2C_GetError(I2C_HandleTypeDef *);
void HAL_Delay(uint32_t);
GPIO_PinState HAL_GPIO_ReadPin(void *, uint16_t);
#endif

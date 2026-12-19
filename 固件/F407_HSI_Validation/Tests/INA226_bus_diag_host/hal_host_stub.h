#ifndef INA226_BUS_DIAG_HAL_HOST_STUB_H
#define INA226_BUS_DIAG_HAL_HOST_STUB_H
/* Host-only force include: compile the actual diagnostic module, no MCU headers. */
#define __MAIN_H
#include <stdint.h>
typedef enum { HAL_OK = 0, HAL_ERROR = 1, HAL_BUSY = 2, HAL_TIMEOUT = 3 } HAL_StatusTypeDef;
typedef enum { GPIO_PIN_RESET = 0, GPIO_PIN_SET = 1 } GPIO_PinState;
typedef struct { uint32_t CR1, CR2, SR1, CCR, TRISE; } I2C_TypeDef;
typedef struct { I2C_TypeDef *Instance; } I2C_HandleTypeDef;
typedef struct { uint32_t MODER, OTYPER, PUPDR, AFR[2]; } GPIO_TypeDef;
typedef struct { uint32_t APB1ENR, APB1RSTR; } RCC_TypeDef;
extern GPIO_TypeDef host_gpiob;
extern RCC_TypeDef host_rcc;
#define GPIOB (&host_gpiob)
#define RCC (&host_rcc)
#define GPIO_PIN_10 ((uint16_t)0x0400U)
#define GPIO_PIN_11 ((uint16_t)0x0800U)
uint32_t HAL_GetTick(void);
GPIO_PinState HAL_GPIO_ReadPin(GPIO_TypeDef *port, uint16_t pin);
HAL_StatusTypeDef HAL_I2C_IsDeviceReady(I2C_HandleTypeDef *handle,
    uint16_t address, uint32_t trials, uint32_t timeout_ms);
HAL_StatusTypeDef HAL_I2C_Mem_Read(I2C_HandleTypeDef *handle,
    uint16_t address, uint16_t reg, uint16_t reg_size,
    uint8_t *data, uint16_t size, uint32_t timeout_ms);
HAL_StatusTypeDef HAL_I2C_Mem_Write(I2C_HandleTypeDef *handle,
    uint16_t address, uint16_t reg, uint16_t reg_size,
    uint8_t *data, uint16_t size, uint32_t timeout_ms);
#endif

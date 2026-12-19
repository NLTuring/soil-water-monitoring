#ifndef I2C2_HAL_HOST_STUB_H
#define I2C2_HAL_HOST_STUB_H

/* Force-included only into the host build of the actual Core/Src/i2c.c. */
#define __MAIN_H
#define SCREEN_MAIN_H /* Screen project main.h guard; HAL is mocked only in this host build. */
#include <stdint.h>
#include <stddef.h>

typedef enum { HAL_OK = 0, HAL_ERROR = 1, HAL_BUSY = 2, HAL_TIMEOUT = 3 } HAL_StatusTypeDef;
typedef enum { GPIO_PIN_RESET = 0, GPIO_PIN_SET = 1 } GPIO_PinState;
typedef enum { HAL_I2C_STATE_RESET = 0, HAL_I2C_STATE_READY = 0x20U,
               HAL_I2C_STATE_BUSY_RX = 0x22U } HAL_I2C_StateTypeDef;
typedef struct { volatile uint32_t CR1, SR1; } I2C_TypeDef;
/* SR2 intentionally absent: logging must not read it after SR1 and clear ADDR. */
typedef struct {
  uint32_t ClockSpeed, DutyCycle, OwnAddress1, AddressingMode;
  uint32_t DualAddressMode, OwnAddress2, GeneralCallMode, NoStretchMode;
} I2C_InitTypeDef;
typedef struct {
  I2C_TypeDef *Instance;
  I2C_InitTypeDef Init;
  HAL_I2C_StateTypeDef State;
  uint32_t ErrorCode;
} I2C_HandleTypeDef;
typedef struct { volatile uint32_t ODR, IDR; } GPIO_TypeDef;
typedef struct { uint32_t Pin, Mode, Pull, Speed, Alternate; } GPIO_InitTypeDef;

extern I2C_TypeDef host_i2c2;
extern GPIO_TypeDef host_gpiob;
#define I2C2 (&host_i2c2)
#define GPIOB (&host_gpiob)
#define GPIO_PIN_10 ((uint16_t)0x0400U)
#define GPIO_PIN_11 ((uint16_t)0x0800U)
#define GPIO_MODE_AF_OD 0x12U
#define GPIO_MODE_OUTPUT_OD 0x11U
#define GPIO_MODE_OUTPUT_PP 0x01U
#define GPIO_NOPULL 0U
#define GPIO_SPEED_FREQ_HIGH 2U
#define GPIO_SPEED_FREQ_LOW 0U
#define GPIO_AF4_I2C2 4U
#define I2C_DUTYCYCLE_2 0U
#define I2C_ADDRESSINGMODE_7BIT 0U
#define I2C_DUALADDRESS_DISABLE 0U
#define I2C_GENERALCALL_DISABLE 0U
#define I2C_NOSTRETCH_DISABLE 0U
#define I2C_CR1_PE 0x0001U
#define I2C_CR1_START 0x0100U
#define HAL_I2C_ERROR_NONE 0U
#define HAL_I2C_ERROR_TIMEOUT 0x20U
#define HAL_I2C_WRONG_START 0x200U

#define __HAL_RCC_GPIOB_CLK_ENABLE() host_rcc(1U)
#define __HAL_RCC_I2C2_CLK_ENABLE() host_rcc(2U)
#define __HAL_RCC_I2C2_CLK_DISABLE() host_rcc(3U)
#define __HAL_RCC_I2C2_FORCE_RESET() host_rcc(4U)
#define __HAL_RCC_I2C2_RELEASE_RESET() host_rcc(5U)
#define __HAL_I2C_DISABLE(handle) ((handle)->Instance->CR1 &= ~I2C_CR1_PE)

void host_rcc(uint32_t operation);
uint32_t HAL_GetTick(void);
void HAL_Delay(uint32_t milliseconds);
void HAL_GPIO_Init(GPIO_TypeDef *port, GPIO_InitTypeDef *gpio);
void HAL_GPIO_DeInit(GPIO_TypeDef *port, uint32_t pins);
void HAL_GPIO_WritePin(GPIO_TypeDef *port, uint16_t pins, GPIO_PinState state);
GPIO_PinState HAL_GPIO_ReadPin(GPIO_TypeDef *port, uint16_t pin);
HAL_StatusTypeDef HAL_I2C_Init(I2C_HandleTypeDef *handle);
HAL_StatusTypeDef HAL_I2C_DeInit(I2C_HandleTypeDef *handle);
uint32_t HAL_I2C_GetError(I2C_HandleTypeDef *handle);
HAL_I2C_StateTypeDef HAL_I2C_GetState(I2C_HandleTypeDef *handle);
void HAL_I2C_MspInit(I2C_HandleTypeDef *handle);
void HAL_I2C_MspDeInit(I2C_HandleTypeDef *handle);

#endif

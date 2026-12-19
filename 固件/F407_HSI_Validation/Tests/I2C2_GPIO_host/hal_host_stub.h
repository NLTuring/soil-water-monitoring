#ifndef I2C2_GPIO_HAL_HOST_STUB_H
#define I2C2_GPIO_HAL_HOST_STUB_H
#define __MAIN_H
#include <stdint.h>
#include <stddef.h>
typedef enum { HAL_OK = 0, HAL_ERROR = 1, HAL_BUSY = 2, HAL_TIMEOUT = 3 } HAL_StatusTypeDef;
typedef enum { GPIO_PIN_RESET = 0, GPIO_PIN_SET = 1 } GPIO_PinState;
typedef struct { uint32_t unused; } I2C_HandleTypeDef;
typedef struct { uint32_t ODR; } GPIO_TypeDef;
typedef struct { uint32_t Pin, Mode, Pull, Speed, Alternate; } GPIO_InitTypeDef;
typedef struct { volatile uint32_t CTRL, CYCCNT; } DWT_Type;
typedef struct { volatile uint32_t DEMCR; } CoreDebug_Type;
extern DWT_Type host_dwt;
extern CoreDebug_Type host_coredebug;
#define DWT (&host_dwt)
#define CoreDebug (&host_coredebug)
#define CoreDebug_DEMCR_TRCENA_Msk 0x01000000U
#define DWT_CTRL_CYCCNTENA_Msk 1U
#define __NOP() host_nop()
extern GPIO_TypeDef host_gpiob;
#define GPIOB (&host_gpiob)
#define GPIO_PIN_10 ((uint16_t)0x0400U)
#define GPIO_PIN_11 ((uint16_t)0x0800U)
#define GPIO_MODE_OUTPUT_OD 0x11U
#define GPIO_NOPULL 0U
#define GPIO_SPEED_FREQ_LOW 0U
#define __HAL_RCC_GPIOB_CLK_ENABLE() host_enable_gpio()
void host_enable_gpio(void);
void host_nop(void);
uint32_t HAL_RCC_GetHCLKFreq(void);
void HAL_Delay(uint32_t milliseconds);
void HAL_GPIO_Init(GPIO_TypeDef *port, GPIO_InitTypeDef *gpio);
void HAL_GPIO_WritePin(GPIO_TypeDef *port, uint16_t pins, GPIO_PinState state);
GPIO_PinState HAL_GPIO_ReadPin(GPIO_TypeDef *port, uint16_t pin);
HAL_StatusTypeDef HAL_I2C_DeInit(I2C_HandleTypeDef *handle);
#endif

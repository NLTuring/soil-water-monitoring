#ifndef STATIC_DIAG_HAL_HOST_STUB_H
#define STATIC_DIAG_HAL_HOST_STUB_H
#define __MAIN_H
#include <stdint.h>
#include <stddef.h>

typedef enum { HAL_OK = 0, HAL_ERROR = 1, HAL_BUSY = 2, HAL_TIMEOUT = 3 } HAL_StatusTypeDef;
typedef enum { GPIO_PIN_RESET = 0, GPIO_PIN_SET = 1 } GPIO_PinState;
typedef struct { uint32_t unused; } I2C_HandleTypeDef;
typedef struct { uint32_t MODER, OTYPER, PUPDR, IDR, ODR; } GPIO_TypeDef;
typedef struct { uint32_t Pin, Mode, Pull, Speed, Alternate; } GPIO_InitTypeDef;
typedef struct { uint32_t BRR; } USART_TypeDef;
typedef struct { USART_TypeDef *Instance; uint32_t RxState, ErrorCode; } UART_HandleTypeDef;

extern GPIO_TypeDef host_gpiob, host_gpioc;
extern USART_TypeDef host_usart1, host_usart2, host_uart4;
#define GPIOB (&host_gpiob)
#define GPIOC (&host_gpioc)
#define USART1 (&host_usart1)
#define USART2 (&host_usart2)
#define UART4 (&host_uart4)
#define GPIO_PIN_10 ((uint16_t)0x0400U)
#define GPIO_PIN_11 ((uint16_t)0x0800U)
#define GPIO_PIN_13 ((uint16_t)0x2000U)
#define GPIO_MODE_OUTPUT_OD 0x11U
#define GPIO_NOPULL 0U
#define GPIO_SPEED_FREQ_LOW 0U
#define HAL_UART_STATE_READY 0U
#define HAL_UART_STATE_BUSY_RX 1U
#define HAL_UART_ERROR_NONE 0U
#define __HAL_RCC_GPIOB_CLK_ENABLE() host_clock(1U)
#define __HAL_RCC_I2C2_FORCE_RESET() host_clock(2U)
#define __HAL_RCC_I2C2_RELEASE_RESET() host_clock(3U)
#define __HAL_RCC_I2C2_CLK_DISABLE() host_clock(4U)
#define __DMB() ((void)0)
void host_clock(uint32_t operation);
uint32_t HAL_GetTick(void);
void HAL_Delay(uint32_t milliseconds);
uint32_t HAL_RCC_GetSysClockFreq(void);
uint32_t HAL_RCC_GetHCLKFreq(void);
uint32_t HAL_RCC_GetPCLK1Freq(void);
uint32_t HAL_RCC_GetPCLK2Freq(void);
void HAL_GPIO_Init(GPIO_TypeDef *port, GPIO_InitTypeDef *gpio);
void HAL_GPIO_WritePin(GPIO_TypeDef *port, uint16_t pins, GPIO_PinState state);
GPIO_PinState HAL_GPIO_ReadPin(GPIO_TypeDef *port, uint16_t pin);
HAL_StatusTypeDef HAL_I2C_DeInit(I2C_HandleTypeDef *handle);
HAL_StatusTypeDef HAL_UART_Receive_IT(UART_HandleTypeDef *handle, uint8_t *data, uint16_t length);
HAL_StatusTypeDef HAL_UART_Transmit_IT(UART_HandleTypeDef *handle, uint8_t *data, uint16_t length);
uint32_t HAL_UART_GetError(UART_HandleTypeDef *handle);
void HAL_UART_RxCpltCallback(UART_HandleTypeDef *handle);
void HAL_UART_TxCpltCallback(UART_HandleTypeDef *handle);
void HAL_UART_ErrorCallback(UART_HandleTypeDef *handle);
#endif

#ifndef CHAIN_INTEGRATION_HAL_STUB_H
#define CHAIN_INTEGRATION_HAL_STUB_H
#define __MAIN_H
#include <stdint.h>
typedef enum { HAL_OK=0, HAL_ERROR=1, HAL_BUSY=2, HAL_TIMEOUT=3 } HAL_StatusTypeDef;
typedef enum { GPIO_PIN_RESET=0, GPIO_PIN_SET=1 } GPIO_PinState;
typedef struct { uint32_t unused; } GPIO_TypeDef;
typedef struct { uint32_t unused; } USART_TypeDef;
typedef struct { USART_TypeDef *Instance; uint32_t RxState; uint32_t ErrorCode; } UART_HandleTypeDef;
extern GPIO_TypeDef host_gpiod;
extern USART_TypeDef host_usart1, host_usart2, host_uart4;
#define GPIOD (&host_gpiod)
#define USART1 (&host_usart1)
#define USART2 (&host_usart2)
#define UART4 (&host_uart4)
#define GPIO_PIN_4 ((uint16_t)0x0010U)
#define HAL_UART_STATE_READY 0x20U
#define HAL_UART_STATE_BUSY_RX 0x22U
#define HAL_UART_ERROR_NONE 0U
#define HAL_UART_ERROR_PE 1U
#define HAL_UART_ERROR_FE 4U
#define HAL_UART_ERROR_ORE 8U
#define __DMB() ((void)0)
uint32_t HAL_GetTick(void);
void HAL_Delay(uint32_t delay_ms);
uint32_t HAL_UART_GetError(UART_HandleTypeDef *uart);
void HAL_GPIO_WritePin(GPIO_TypeDef *port,uint16_t pin,GPIO_PinState state);
HAL_StatusTypeDef HAL_UART_Receive_IT(UART_HandleTypeDef *uart,uint8_t *data,uint16_t size);
HAL_StatusTypeDef HAL_UART_Transmit(UART_HandleTypeDef *uart,uint8_t *data,uint16_t size,uint32_t timeout_ms);
HAL_StatusTypeDef HAL_UART_Transmit_IT(UART_HandleTypeDef *uart,uint8_t *data,uint16_t size);
HAL_StatusTypeDef HAL_UART_AbortTransmit(UART_HandleTypeDef *uart);
#endif

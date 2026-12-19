#ifndef AIR_HAL_HOST_STUB_H
#define AIR_HAL_HOST_STUB_H
#define __MAIN_H
#include <stdint.h>
typedef enum { HAL_OK=0, HAL_ERROR=1, HAL_BUSY=2, HAL_TIMEOUT=3 } HAL_StatusTypeDef;
typedef struct { uint32_t unused; } USART_TypeDef;
typedef struct { USART_TypeDef *Instance; uint32_t RxState; uint32_t ErrorCode; } UART_HandleTypeDef;
extern USART_TypeDef host_uart4, host_usart1, host_usart2;
#define UART4 (&host_uart4)
#define USART1 (&host_usart1)
#define USART2 (&host_usart2)
#define HAL_UART_STATE_READY 0x20U
#define HAL_UART_STATE_BUSY_RX 0x22U
#define HAL_UART_ERROR_NONE 0U
#define HAL_UART_ERROR_FE 4U
#define HAL_UART_ERROR_ORE 8U
#define __DMB() ((void)0)
uint32_t HAL_GetTick(void);
uint32_t HAL_UART_GetError(UART_HandleTypeDef *uart);
HAL_StatusTypeDef HAL_UART_Receive_IT(UART_HandleTypeDef *uart,uint8_t *data,uint16_t size);
HAL_StatusTypeDef HAL_UART_Transmit_IT(UART_HandleTypeDef *uart,uint8_t *data,uint16_t size);
HAL_StatusTypeDef HAL_UART_AbortTransmit(UART_HandleTypeDef *uart);
#endif

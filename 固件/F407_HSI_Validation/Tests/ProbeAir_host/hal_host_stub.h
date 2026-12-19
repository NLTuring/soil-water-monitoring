#ifndef PROBE_AIR_HAL_HOST_STUB_H
#define PROBE_AIR_HAL_HOST_STUB_H
#define __MAIN_H
#include <stdint.h>
typedef enum { HAL_OK=0, HAL_ERROR=1, HAL_BUSY=2, HAL_TIMEOUT=3 } HAL_StatusTypeDef;
typedef struct { uint32_t unused; } UART_HandleTypeDef;
uint32_t HAL_GetTick(void);
#endif

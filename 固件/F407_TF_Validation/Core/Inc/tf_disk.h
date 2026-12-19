#ifndef TF_DISK_H
#define TF_DISK_H
#include "stm32f4xx_hal.h"
extern SD_HandleTypeDef hsd;
extern volatile uint32_t g_tf_io_errors, g_tf_last_hal_error;
/* bus_width 1 or 4; SDIO_CK = 36 MHz / (clock_div + 2); multi_block uses CMD18/CMD25. */
uint8_t TF_DiskInit(uint32_t bus_width, uint32_t clock_div, uint8_t multi_block);
uint8_t TF_DiskReady(void);
uint8_t TF_DiskCheck(void);
#endif

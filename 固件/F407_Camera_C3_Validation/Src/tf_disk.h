#ifndef TF_DISK_H
#define TF_DISK_H
#include "stm32f4xx_hal.h"
extern SD_HandleTypeDef hsd;
extern volatile uint32_t g_tf_io_errors, g_tf_last_hal_error;
/* C3 accepts 1 bit only; SDIO_CK = 36 MHz / (clock_div + 2). */
void TF_Deadline(uint32_t ms);
uint8_t TF_DiskInit(uint32_t bus_width, uint32_t clock_div, uint8_t multi_block);
uint8_t TF_DiskReady(void);
uint8_t TF_DiskCheck(void);
#endif

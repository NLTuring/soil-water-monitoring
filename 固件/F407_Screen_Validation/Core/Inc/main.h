#ifndef SCREEN_MAIN_H
#define SCREEN_MAIN_H
#include "stm32f4xx_hal.h"
extern UART_HandleTypeDef huart1;
extern I2C_HandleTypeDef hi2c2;
void Screen_Log(const char *text);
void Error_Handler(void);
#endif

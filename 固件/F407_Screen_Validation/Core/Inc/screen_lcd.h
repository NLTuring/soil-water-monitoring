#ifndef SCREEN_LCD_H
#define SCREEN_LCD_H
#include <stdint.h>
#define LCD_WIDTH 240U
#define LCD_HEIGHT 320U
#define LCD_BLACK   0x0000U
#define LCD_WHITE   0xFFFFU
#define LCD_RED     0xF800U
#define LCD_GREEN   0x07E0U
#define LCD_BLUE    0x001FU
#define LCD_YELLOW  0xFFE0U
#define LCD_CYAN    0x07FFU
#define LCD_MAGENTA 0xF81FU
#define LCD_GRAY    0x8410U
/* ready means local SPI initialization/transmission succeeded, not LCD ACK. */
extern volatile uint32_t g_lcd_errors;
extern volatile uint32_t g_lcd_ready;
void LCD_Init(void);
void LCD_Fill(uint16_t color);
void LCD_FillRect(uint16_t x,uint16_t y,uint16_t w,uint16_t h,uint16_t color);
void LCD_Pixel(uint16_t x,uint16_t y,uint16_t color);
void LCD_Line(int x0,int y0,int x1,int y1,uint16_t color);
void LCD_Text(uint16_t x,uint16_t y,const char *text,uint16_t fg,uint16_t bg,uint8_t scale);
void LCD_TestPattern(void);
#endif

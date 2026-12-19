/* C53184555 ST7789V2. Register sequence follows LCSC's own fdb LCD demo:
 * References/official_st7789.c and official_st7789.h, fetched 2026-11-29.
 * Portrait MADCTL=0, 240x320, no GRAM offset. RGB565 bytes sent MSB first.
 * PE2 reset is shared with touch: the application owns it. PD12 is also app-owned.
 */
#include "screen_lcd.h"
#include "stm32f4xx_hal.h"

static SPI_HandleTypeDef lcd_spi;
static uint8_t row_buffer[LCD_WIDTH * 2U];
volatile uint32_t g_lcd_errors;
volatile uint32_t g_lcd_ready;

/* Column bits, bit zero at top. Lowercase maps to uppercase intentionally. */
static const uint8_t digit[10][5] = {
 {0x3E,0x51,0x49,0x45,0x3E},{0,0x42,0x7F,0x40,0},
 {0x42,0x61,0x51,0x49,0x46},{0x21,0x41,0x45,0x4B,0x31},
 {0x18,0x14,0x12,0x7F,0x10},{0x27,0x45,0x45,0x45,0x39},
 {0x3C,0x4A,0x49,0x49,0x30},{1,0x71,9,5,3},
 {0x36,0x49,0x49,0x49,0x36},{6,0x49,0x49,0x29,0x1E}
};
static const uint8_t letter[26][5] = {
 {0x7E,0x11,0x11,0x11,0x7E},{0x7F,0x49,0x49,0x49,0x36},
 {0x3E,0x41,0x41,0x41,0x22},{0x7F,0x41,0x41,0x22,0x1C},
 {0x7F,0x49,0x49,0x49,0x41},{0x7F,9,9,9,1},
 {0x3E,0x41,0x49,0x49,0x7A},{0x7F,8,8,8,0x7F},
 {0,0x41,0x7F,0x41,0},{0x20,0x40,0x41,0x3F,1},
 {0x7F,8,0x14,0x22,0x41},{0x7F,0x40,0x40,0x40,0x40},
 {0x7F,2,0x0C,2,0x7F},{0x7F,4,8,0x10,0x7F},
 {0x3E,0x41,0x41,0x41,0x3E},{0x7F,9,9,9,6},
 {0x3E,0x41,0x51,0x21,0x5E},{0x7F,9,0x19,0x29,0x46},
 {0x46,0x49,0x49,0x49,0x31},{1,1,0x7F,1,1},
 {0x3F,0x40,0x40,0x40,0x3F},{0x1F,0x20,0x40,0x20,0x1F},
 {0x3F,0x40,0x38,0x40,0x3F},{0x63,0x14,8,0x14,0x63},
 {7,8,0x70,8,7},{0x61,0x51,0x49,0x45,0x43}
};

static void Fault(void)
{
 if (g_lcd_ready != 0U) g_lcd_errors++;
 g_lcd_ready = 0U;
 HAL_GPIO_WritePin(GPIOE,GPIO_PIN_14,GPIO_PIN_SET);
}

static uint32_t Tx(const uint8_t *data,uint16_t size)
{
 if ((g_lcd_ready == 0U) || (size == 0U)) return 0U;
 if (HAL_SPI_Transmit(&lcd_spi,(uint8_t *)data,size,20U) != HAL_OK)
 { Fault(); return 0U; }
 return 1U;
}

static void Command(uint8_t command,const uint8_t *data,uint16_t size)
{
 if (g_lcd_ready == 0U) return;
 HAL_GPIO_WritePin(GPIOE,GPIO_PIN_14,GPIO_PIN_RESET);
 HAL_GPIO_WritePin(GPIOD,GPIO_PIN_14,GPIO_PIN_RESET);
 if (Tx(&command,1U) != 0U)
 {
  HAL_GPIO_WritePin(GPIOD,GPIO_PIN_14,GPIO_PIN_SET);
  if (size != 0U) (void)Tx(data,size);
 }
 HAL_GPIO_WritePin(GPIOE,GPIO_PIN_14,GPIO_PIN_SET);
}

static void Command1(uint8_t command,uint8_t value)
{ Command(command,&value,1U); }

static void Window(uint16_t x0,uint16_t y0,uint16_t x1,uint16_t y1)
{
 uint8_t d[4];
 d[0]=(uint8_t)(x0>>8); d[1]=(uint8_t)x0;
 d[2]=(uint8_t)(x1>>8); d[3]=(uint8_t)x1;
 Command(0x2AU,d,4U);
 d[0]=(uint8_t)(y0>>8); d[1]=(uint8_t)y0;
 d[2]=(uint8_t)(y1>>8); d[3]=(uint8_t)y1;
 Command(0x2BU,d,4U);
 Command(0x2CU,0,0U);
}

void LCD_Init(void)
{
 GPIO_InitTypeDef gpio = {0};
 static const uint8_t porch[5]={0x0C,0x0C,0,0x33,0x33};
 static const uint8_t power[2]={0xA4,0xA1};
 static const uint8_t positive[14]={0xD0,8,0x0E,9,9,5,0x31,0x33,0x48,0x17,0x14,0x15,0x31,0x34};
 static const uint8_t negative[14]={0xD0,8,0x0E,9,9,0x15,0x31,0x33,0x48,0x17,0x14,0x15,0x31,0x34};
 g_lcd_ready=0U;
 __HAL_RCC_GPIOA_CLK_ENABLE();
 __HAL_RCC_GPIOB_CLK_ENABLE();
 __HAL_RCC_GPIOD_CLK_ENABLE();
 __HAL_RCC_GPIOE_CLK_ENABLE();
 __HAL_RCC_SPI1_CLK_ENABLE();
 __HAL_RCC_SPI1_FORCE_RESET();
 __HAL_RCC_SPI1_RELEASE_RESET();
 HAL_GPIO_WritePin(GPIOE,GPIO_PIN_14,GPIO_PIN_SET);
 HAL_GPIO_WritePin(GPIOD,GPIO_PIN_14,GPIO_PIN_SET);
 gpio.Pin=GPIO_PIN_14; gpio.Mode=GPIO_MODE_OUTPUT_PP;
 gpio.Pull=GPIO_NOPULL; gpio.Speed=GPIO_SPEED_FREQ_HIGH;
 HAL_GPIO_Init(GPIOE,&gpio); HAL_GPIO_Init(GPIOD,&gpio);
 gpio.Pin=GPIO_PIN_5; gpio.Mode=GPIO_MODE_AF_PP; gpio.Alternate=GPIO_AF5_SPI1;
 HAL_GPIO_Init(GPIOA,&gpio); HAL_GPIO_Init(GPIOB,&gpio);
 lcd_spi.Instance=SPI1;
 lcd_spi.Init.Mode=SPI_MODE_MASTER;
 lcd_spi.Init.Direction=SPI_DIRECTION_1LINE;
 lcd_spi.Init.DataSize=SPI_DATASIZE_8BIT;
 lcd_spi.Init.CLKPolarity=SPI_POLARITY_LOW;
 lcd_spi.Init.CLKPhase=SPI_PHASE_1EDGE;
 lcd_spi.Init.NSS=SPI_NSS_SOFT;
 lcd_spi.Init.BaudRatePrescaler=SPI_BAUDRATEPRESCALER_16;
 lcd_spi.Init.FirstBit=SPI_FIRSTBIT_MSB;
 lcd_spi.Init.TIMode=SPI_TIMODE_DISABLE;
 lcd_spi.Init.CRCCalculation=SPI_CRCCALCULATION_DISABLE;
 lcd_spi.Init.CRCPolynomial=7U;
 if (HAL_SPI_Init(&lcd_spi) != HAL_OK) { g_lcd_errors++; return; }
 g_lcd_ready=1U;
 /* Application must release shared PE2 and wait >=120 ms before this call. */
 Command(0x11U,0,0U); HAL_Delay(200U);
 Command1(0x36U,0x00U); Command1(0x3AU,0x05U);
 Command(0xB2U,porch,5U); Command1(0xB7U,0x35U);
 Command1(0xBBU,0x32U); Command1(0xC2U,0x01U);
 Command1(0xC3U,0x15U); Command1(0xC4U,0x20U); Command1(0xC6U,0x0FU);
 Command(0xD0U,power,2U); Command(0xE0U,positive,14U); Command(0xE1U,negative,14U);
 Command(0x21U,0,0U); Command(0x29U,0,0U);
 LCD_Fill(LCD_BLACK);
}

void LCD_FillRect(uint16_t x,uint16_t y,uint16_t w,uint16_t h,uint16_t color)
{
 uint16_t i;
 if ((g_lcd_ready==0U)||(x>=LCD_WIDTH)||(y>=LCD_HEIGHT)||(w==0U)||(h==0U)) return;
 if (w>LCD_WIDTH-x) w=(uint16_t)(LCD_WIDTH-x);
 if (h>LCD_HEIGHT-y) h=(uint16_t)(LCD_HEIGHT-y);
 for (i=0U;i<w;i++) {row_buffer[2U*i]=(uint8_t)(color>>8);row_buffer[2U*i+1U]=(uint8_t)color;}
 Window(x,y,(uint16_t)(x+w-1U),(uint16_t)(y+h-1U));
 HAL_GPIO_WritePin(GPIOE,GPIO_PIN_14,GPIO_PIN_RESET);
 HAL_GPIO_WritePin(GPIOD,GPIO_PIN_14,GPIO_PIN_SET);
 for(i=0U;(i<h)&&(g_lcd_ready!=0U);i++) (void)Tx(row_buffer,(uint16_t)(w*2U));
 HAL_GPIO_WritePin(GPIOE,GPIO_PIN_14,GPIO_PIN_SET);
}

void LCD_Fill(uint16_t color) { LCD_FillRect(0U,0U,LCD_WIDTH,LCD_HEIGHT,color); }
void LCD_Pixel(uint16_t x,uint16_t y,uint16_t color) {LCD_FillRect(x,y,1U,1U,color);}

void LCD_Line(int x0,int y0,int x1,int y1,uint16_t color)
{
 int dx,dy,sx,sy,err,e2;
 /* Validate before subtraction, including INT_MIN/INT_MAX callers. */
 if((x0 < -1024)||(x0 > 1024)||(x1 < -1024)||(x1 > 1024)||
    (y0 < -1024)||(y0 > 1024)||(y1 < -1024)||(y1 > 1024)) return;
 dx=x1-x0;dy=y1-y0;sx=(x0<x1)?1:-1;sy=(y0<y1)?1:-1;
 if (dx<0) dx=-dx;
 if (dy<0) dy=-dy;
 err=dx-dy;
 /* Bound inputs to avoid accidental huge loops; actual clipping is per pixel. */
 if ((dx>1024)||(dy>1024)) return;
 while(g_lcd_ready!=0U)
 {
  if((x0>=0)&&(y0>=0)&&(x0<(int)LCD_WIDTH)&&(y0<(int)LCD_HEIGHT)) LCD_Pixel((uint16_t)x0,(uint16_t)y0,color);
  if((x0==x1)&&(y0==y1)) break;
  e2=2*err;
  if(e2>-dy){err-=dy;x0+=sx;}
  if(e2<dx){err+=dx;y0+=sy;}
 }
}

static uint8_t Glyph(char c,uint16_t col)
{
 if(col>=5U) return 0U;
 if((c>='a')&&(c<='z')) c=(char)(c-'a'+'A');
 if((c>='0')&&(c<='9')) return digit[(uint8_t)(c-'0')][col];
 if((c>='A')&&(c<='Z')) return letter[(uint8_t)(c-'A')][col];
 switch(c)
 {
 case ' ':return 0U;
 case ':':return (col==2U)?0x36U:0U;
 case '.':return (col==2U)?0x60U:0U;
 case ',':return (col==2U)?0x60U:((col==1U)?0x40U:0U);
 case '-':return 0x08U;
 case '_':return 0x40U;
 case '=':return 0x14U;
 case '+':return (col==2U)?0x3EU:0x08U;
 case '/':return (uint8_t)(0x40U>>col);
 case '%': {static const uint8_t p[5]={0x63,0x13,8,0x64,0x63};return p[col];}
 case '(':return (col==2U)?0x3EU:((col==3U)?0x41U:0U);
 case ')':return (col==2U)?0x3EU:((col==1U)?0x41U:0U);
 case '[':return (col==1U)?0x7FU:((col==2U||col==3U)?0x41U:0U);
 case ']':return (col==3U)?0x7FU:((col==1U||col==2U)?0x41U:0U);
 default: {static const uint8_t q[5]={2,1,0x51,9,6};return q[col];}
 }
}

static void Character(uint16_t x,uint16_t y,char c,uint16_t fg,uint16_t bg,uint8_t scale)
{
 uint16_t w=(uint16_t)(6U*scale),h=(uint16_t)(8U*scale),col,row,color;
 if((x>=LCD_WIDTH)||(y>=LCD_HEIGHT)) return;
 if(w>LCD_WIDTH-x) w=(uint16_t)(LCD_WIDTH-x);
 if(h>LCD_HEIGHT-y) h=(uint16_t)(LCD_HEIGHT-y);
 Window(x,y,(uint16_t)(x+w-1U),(uint16_t)(y+h-1U));
 HAL_GPIO_WritePin(GPIOE,GPIO_PIN_14,GPIO_PIN_RESET);
 HAL_GPIO_WritePin(GPIOD,GPIO_PIN_14,GPIO_PIN_SET);
 for(row=0U;(row<h)&&(g_lcd_ready!=0U);row++)
 {
  for(col=0U;col<w;col++)
  {
   color=((Glyph(c,(uint16_t)(col/scale))>>(row/scale))&1U)?fg:bg;
   row_buffer[2U*col]=(uint8_t)(color>>8);row_buffer[2U*col+1U]=(uint8_t)color;
  }
  (void)Tx(row_buffer,(uint16_t)(w*2U));
 }
 HAL_GPIO_WritePin(GPIOE,GPIO_PIN_14,GPIO_PIN_SET);
}

void LCD_Text(uint16_t x,uint16_t y,const char *text,uint16_t fg,uint16_t bg,uint8_t scale)
{
 uint16_t start=x;
 if((text==0)||(scale==0U)||(scale>4U)||(g_lcd_ready==0U)) return;
 while((*text!='\0')&&(g_lcd_ready!=0U))
 {
  if(*text=='\n'){x=start;y=(uint16_t)(y+8U*scale);text++;continue;}
  if((x>=LCD_WIDTH)||(y>=LCD_HEIGHT)) break;
  Character(x,y,*text++,fg,bg,scale);
  x=(uint16_t)(x+6U*scale);
 }
}

void LCD_TestPattern(void)
{
 static const uint16_t c[6]={LCD_RED,LCD_GREEN,LCD_BLUE,LCD_YELLOW,LCD_CYAN,LCD_MAGENTA};
 uint16_t i;
 LCD_Fill(LCD_BLACK);
 for(i=0U;i<6U;i++) LCD_FillRect((uint16_t)(i*40U),32U,40U,32U,c[i]);
 LCD_FillRect(0U,0U,LCD_WIDTH,1U,LCD_WHITE);
 LCD_FillRect(0U,LCD_HEIGHT-1U,LCD_WIDTH,1U,LCD_WHITE);
 LCD_FillRect(0U,0U,1U,LCD_HEIGHT,LCD_WHITE);
 LCD_FillRect(LCD_WIDTH-1U,0U,1U,LCD_HEIGHT,LCD_WHITE);
 LCD_Text(4U,4U,"TL 0,0",LCD_WHITE,LCD_BLACK,1U);
 LCD_Text(180U,4U,"TR 239,0",LCD_WHITE,LCD_BLACK,1U);
 LCD_Text(4U,307U,"BL 0,319",LCD_WHITE,LCD_BLACK,1U);
 LCD_Text(168U,307U,"BR 239,319",LCD_WHITE,LCD_BLACK,1U);
 LCD_Text(12U,76U,"F407 SCREEN TEST",LCD_CYAN,LCD_BLACK,2U);
}

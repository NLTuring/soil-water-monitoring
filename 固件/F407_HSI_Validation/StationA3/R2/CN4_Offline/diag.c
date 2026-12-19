#include "main.h"
#include "screen_lcd.h"
#include "station_probe.h"
#include <stdio.h>
volatile unsigned diag_stage, diag_error, diag_count;
void SysTick_Handler(void) { HAL_IncTick(); }
uint32_t Board_Now(void) { return HAL_GetTick(); }
static int clock_init(void)
{
    RCC_OscInitTypeDef osc = {0};
    RCC_ClkInitTypeDef clocks = {0};
    __HAL_RCC_PWR_CLK_ENABLE();
    __HAL_RCC_SYSCFG_CLK_ENABLE();
    __HAL_PWR_VOLTAGESCALING_CONFIG(PWR_REGULATOR_VOLTAGE_SCALE1);
    osc.OscillatorType = RCC_OSCILLATORTYPE_HSI;
    osc.HSIState = RCC_HSI_ON;
    osc.HSICalibrationValue = RCC_HSICALIBRATION_DEFAULT;
    osc.PLL.PLLState = RCC_PLL_ON;
    osc.PLL.PLLSource = RCC_PLLSOURCE_HSI;
    osc.PLL.PLLM = 10U;
    osc.PLL.PLLN = 180U;
    osc.PLL.PLLP = RCC_PLLP_DIV2;
    osc.PLL.PLLQ = 8U;
    if (HAL_RCC_OscConfig(&osc) != HAL_OK) return 0;
    clocks.ClockType = RCC_CLOCKTYPE_SYSCLK | RCC_CLOCKTYPE_HCLK |
                       RCC_CLOCKTYPE_PCLK1 | RCC_CLOCKTYPE_PCLK2;
    clocks.SYSCLKSource = RCC_SYSCLKSOURCE_PLLCLK;
    clocks.AHBCLKDivider = RCC_SYSCLK_DIV1;
    clocks.APB1CLKDivider = RCC_HCLK_DIV4;
    clocks.APB2CLKDivider = RCC_HCLK_DIV2;
    return HAL_RCC_ClockConfig(&clocks, FLASH_LATENCY_5) == HAL_OK;
}

static void panel_init(void)
{
    GPIO_InitTypeDef pin = {0};
    __HAL_RCC_GPIOD_CLK_ENABLE();
    __HAL_RCC_GPIOE_CLK_ENABLE();
    HAL_GPIO_WritePin(GPIOD, GPIO_PIN_12, GPIO_PIN_SET);
    pin.Pin = GPIO_PIN_12;
    pin.Mode = GPIO_MODE_OUTPUT_PP;
    HAL_GPIO_Init(GPIOD, &pin);
    /* Hold camera in reset until the camera task owns it. */
    HAL_GPIO_WritePin(GPIOE, GPIO_PIN_2 | GPIO_PIN_7, GPIO_PIN_RESET);
    pin.Pin = GPIO_PIN_2 | GPIO_PIN_7;
    HAL_GPIO_Init(GPIOE, &pin);
    HAL_Delay(20U);
    HAL_GPIO_WritePin(GPIOE, GPIO_PIN_2, GPIO_PIN_SET);
    HAL_Delay(200U);
    LCD_Init();
    LCD_Fill(LCD_BLACK);
    /* S2 backlight is active low. Keep it off until LCD initialization. */
    HAL_GPIO_WritePin(GPIOD, GPIO_PIN_12, GPIO_PIN_RESET);
}
extern volatile uint32_t g_lcd_errors, g_lcd_ready;
static void row(unsigned y,const char *s,uint16_t color)
{
    LCD_FillRect(0,y,240,20,LCD_BLACK);
    LCD_Text(4,y,s,color,LCD_BLACK,2);
}
static void show_lcd(void)
{
    char s[28];
    snprintf(s,sizeof s,"LCD %u ERR %lu",(unsigned)g_lcd_ready,(unsigned long)g_lcd_errors);
    row(290,s,g_lcd_ready?LCD_GREEN:LCD_RED);
}
int main(void)
{
    uint32_t next,now,beat=0,begin=0;
    unsigned good=0,bad=0;
    int pending=0;
    ProbeReading v;
    char line[32];
    diag_stage=1;
    HAL_Init();
    diag_stage=2;
    if(!clock_init()) { diag_stage=102; for(;;) {} }
    diag_stage=3;
    panel_init();
    LCD_Fill(LCD_BLACK);
    row(8,"A3 CN4 OFFLINE 02",LCD_CYAN);
    row(36,"NO TF / NO AIR",LCD_YELLOW);
    diag_stage=4;
    StationProbe_Init();
    diag_stage=5;
    row(94,"WAIT CN4",LCD_WHITE);
    show_lcd();
    next=Board_Now()+2000U;
    for(;;) {
        now=Board_Now();
        if(pending) {
            if(!StationProbe_Poll(now,&v)) {
                if(now-begin>10000U) { diag_stage=106; row(94,"POLL STALL",LCD_RED); for(;;) {} }
                continue;
            }
            pending=0;
            diag_stage=7;
            ++diag_count;
            diag_error=v.error;
            show_lcd();
            if(v.error) ++bad; else ++good;
            snprintf(line,sizeof line,"CN4 %u %.11s",(unsigned)v.error,StationProbe_Error(v.error));
            row(94,line,v.error?LCD_RED:LCD_GREEN);
            snprintf(line,sizeof line,"OK %u ERR %u",good,bad);
            row(122,line,LCD_WHITE);
            LCD_FillRect(0,150,240,105,LCD_BLACK);
            if(!v.error) {
                snprintf(line,sizeof line,"TEMP X10 %d",(int)v.temp_x10); row(150,line,LCD_WHITE);
                snprintf(line,sizeof line,"WATER X10 %u",(unsigned)v.water_x10); row(176,line,LCD_WHITE);
                snprintf(line,sizeof line,"EC %u",(unsigned)v.ec); row(202,line,LCD_WHITE);
                snprintf(line,sizeof line,"PH X10 %u",(unsigned)v.ph_x10); row(228,line,LCD_WHITE);
            }
            snprintf(line,sizeof line,"TIME %lu MS",(unsigned long)(now-begin)); row(264,line,LCD_CYAN);
        } else if((int32_t)(now-next)>=0) {
            next=now+10000U;
            begin=now;
            diag_stage=6;
            pending=StationProbe_Start(now);
            if(!pending) { diag_stage=105; row(94,"START BUSY",LCD_RED); }
        } else if(now-beat>=1000U) {
            beat=now;
            snprintf(line,sizeof line,"UP %lu S",(unsigned long)(now/1000U)); row(64,line,LCD_WHITE);
        }
    }
}

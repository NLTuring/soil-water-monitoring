/* P1: unattended all-on measurement, STM32F407VE, HSI/PLL 144 MHz. */
#include "power_test.h"
#include "i2c.h"
#include "screen_lcd.h"
#include <stdio.h>

static PowerMeter meter;
static const uint16_t ink = 0x10E6, green = 0x0349, red = 0xA904;

static void draw_labels(void)
{
    LCD_FillRect(0, 0, LCD_WIDTH, 36, ink);
    LCD_Text(12, 10, "P1 POWER   BL 100%", LCD_WHITE, ink, 2);
    LCD_Text(12, 50, "CAM", ink, LCD_WHITE, 2);
    LCD_Text(12, 76, "AIR780", ink, LCD_WHITE, 2);
    LCD_FillRect(12, 104, 216, 2, ink);
    LCD_Text(12, 122, "NOW", ink, LCD_WHITE, 2);
    LCD_Text(12, 165, "MAX", ink, LCD_WHITE, 2);
    LCD_FillRect(12, 213, 216, 2, ink);
}

static void watts(uint16_t y, int valid, uint32_t mW, uint16_t color)
{
    char text[16];
    if (valid) {
        snprintf(text, sizeof(text), "%3lu.%03lu W", (unsigned long)(mW / 1000U),
                 (unsigned long)(mW % 1000U));
    } else {
        snprintf(text, sizeof(text), " --.--- W");
    }
    LCD_Text(66, y, text, color, LCD_WHITE, 3);
}

static void display(CameraState camera, AirState air, int all_on)
{
    static const char *const cam_text[] = {
        "START   ", "NO ID   ", "CONFIG  ", "NO SYNC ", "STREAM  "
    };
    static const char *const air_text[] = {"WAIT    ", "CHECK   ", "ON      ", "LTE     "};
    char line[32];
    LCD_Text(132, 50, cam_text[camera], camera == CAM_STREAM ? green : red, LCD_WHITE, 2);
    LCD_Text(132, 76, air_text[air], air >= AIR_ON ? green : red, LCD_WHITE, 2);
    watts(119, meter.valid, meter.power_mW, ink);
    watts(162, meter.samples && !meter.overflow, meter.max_mW, green);
    if (meter.valid) {
        snprintf(line, sizeof(line), "%2lu.%03lu V  %4lu MA  ",
                 (unsigned long)(meter.bus_mV / 1000U), (unsigned long)(meter.bus_mV % 1000U),
                 (unsigned long)meter.current_mA);
        LCD_Text(12, 230, line, ink, LCD_WHITE, 2);
    } else {
        LCD_Text(12, 230, "INA226 NO DATA    ", red, LCD_WHITE, 2);
    }
    if (meter.overflow) {
        LCD_Text(12, 256, "OVER RANGE        ", red, LCD_WHITE, 2);
    } else if (meter.samples) {
        snprintf(line, sizeof(line), "I MAX     %4lu MA ", (unsigned long)meter.max_mA);
        LCD_Text(12, 256, line, green, LCD_WHITE, 2);
    } else {
        LCD_Text(12, 256, "I MAX      --- MA ", ink, LCD_WHITE, 2);
    }
    if (all_on && meter.valid && meter.samples && !meter.overflow) {
        snprintf(line, sizeof(line), "RUN  UP %7lu S ", (unsigned long)(HAL_GetTick() / 1000U));
        LCD_Text(12, 291, line, green, LCD_WHITE, 2);
    } else {
        LCD_Text(12, 291, "MAX PAUSED        ", red, LCD_WHITE, 2);
    }
}

int main(void)
{
    uint32_t next_display, retry_display;
    Board_Init();
    draw_labels();
    Camera_Init();
    Air_Init();
    MX_I2C2_Init();
    next_display = HAL_GetTick();
    retry_display = next_display + 5000U;
    for (;;) {
        CameraState camera = Camera_Poll();
        AirState air = Air_Poll();
        int all_on = g_lcd_ready && camera == CAM_STREAM && air >= AIR_ON;
        Meter_Poll(&meter, all_on);
        if ((int32_t)(HAL_GetTick() - next_display) >= 0) {
            if (!g_lcd_ready && (int32_t)(HAL_GetTick() - retry_display) >= 0) {
                Screen_Init();
                draw_labels();
                retry_display = HAL_GetTick() + 5000U;
            }
            display(camera, air, all_on);
            next_display = HAL_GetTick() + 1000U;
        }
    }
}

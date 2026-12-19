/* A3 bench board. UART4 belongs to Air, USART2 to the CN4 probe. */
#include "a3_ui.h"
#include "a3_link.h"
#include "a3_schedule.h"
#include "i2c.h"
#include "station.h"
#include "station_time.h"
#include "tf_board.h"
#include "tf_disk.h"
#include "ff.h"
#include "screen_lcd.h"
#include <stdio.h>
#include <string.h>

static FATFS fs;
static char mount_error[24];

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
    LCD_Fill(LCD_WHITE);
    MX_I2C2_Init();
    A3Ui_Init();
}

/* RAM only, visible in Keil Watch without driving PB6/PB7 (DCMI). This
 * diagnostic ring receives application events, never Air AT transcripts. */
volatile char g_a3_events[12][200];
volatile uint32_t g_a3_events_written;
volatile char g_a3_command[32];
volatile uint32_t g_a3_submit;

void Board_Line(unsigned row, const char *text, int alert)
{
    A3Ui_Line(row, text, alert);
}

void Board_Print(const char *line)
{
    unsigned i, slot = g_a3_events_written % 12U;
    for (i = 0; i < 199U && line[i]; i++) g_a3_events[slot][i] = line[i];
    g_a3_events[slot][i] = 0;
    ++g_a3_events_written;
}

/* Watch: fill g_a3_command with a NUL-terminated S/R/U/TIME, then set
 * g_a3_submit=1. Never parse data received from the modem as a command. */
int Board_Char(void)
{
    static unsigned pos;
    if (g_a3_submit != 1U) return -1;
    if (pos < sizeof(g_a3_command) && g_a3_command[pos])
        return (unsigned char)g_a3_command[pos++];
    pos = 0;
    g_a3_submit = 0;
    return '\r';
}

int Board_Salt(uint8_t out[16])
{
    unsigned words = 0, i;
    uint32_t last = 0;
    __HAL_RCC_RNG_CLK_ENABLE();
    RNG->CR |= RNG_CR_RNGEN;
    for (i = 0; i < 100000U && words < 5U; ++i) {
        uint32_t v, sr = RNG->SR;
        if (sr & (RNG_SR_SECS | RNG_SR_CECS | RNG_SR_SEIS | RNG_SR_CEIS)) break;
        if (!(sr & RNG_SR_DRDY)) continue;
        v = RNG->DR;
        if (!v || v == last) break;
        if (words) memcpy(out + 4U * (words - 1U), &v, 4U);
        last = v;
        ++words;
    }
    RNG->CR &= ~RNG_CR_RNGEN;
    __HAL_RCC_RNG_CLK_DISABLE();
    if (words == 5U) return 1;
    memset(out, 0, 16U);
    return 0;
}

uint32_t Board_Boot(void)
{
    uint8_t random[16];
    uint32_t word;
    if (Board_Salt(random)) { memcpy(&word, random, sizeof(word)); return word; }
    /* Local correlation only. Never use the fallback as an authentication token. */
    Board_Print("[WARN] weak boot id\r\n");
    word = HAL_GetUIDw0() ^ HAL_GetUIDw1() ^ HAL_GetUIDw2() ^ SysTick->VAL ^ StationTime_Utc();
    return word ? word : 1U;
}

const char *Board_Mount(void)
{
    FRESULT fr;
    (void)f_mount(NULL, "0:", 0);
    if (!TF_DiskInit(1U, 7U, 0U)) {
        snprintf(mount_error, sizeof(mount_error), "SD %08lX", (unsigned long)g_tf_last_hal_error);
        return mount_error;
    }
    fr = f_mount(&fs, "0:", 1);
    if (fr == FR_OK) return NULL;
    snprintf(mount_error, sizeof(mount_error), "MOUNT %u", (unsigned)fr);
    return mount_error;
}

/* Only between I2C transactions and outside the CN4 guard. An absent slave
 * (NACK with both lines released) is not a reason to reset the entire bus. */
void Board_ServiceBus(uint32_t now)
{
    static uint32_t checked;
    uint32_t busy;
    if (now - checked < 10000U) return;
    checked = now;
    /* Do not pair an SR1 diagnostic read with SR2 (clears ADDR). */
    busy = (g_i2c2_init_status == HAL_OK) && (I2C2->SR2 & I2C_SR2_BUSY);
    if (g_i2c2_init_status != HAL_OK || busy ||
        !HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_10) || !HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_11)) {
        if (I2C2_BusRecover() != I2C2_RECOVERY_OK) Board_Print("[I2C2] STUCK");
    }
}

int main(void)
{
    HAL_Init();
    if (!clock_init()) for (;;) {}
    panel_init();
    Board_Print("[A3 r1] TF / S1 / LCD\r\n");
    Station_Init();
    for (;;) Station_Poll();
}

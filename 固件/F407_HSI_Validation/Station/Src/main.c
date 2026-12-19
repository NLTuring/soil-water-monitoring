/* Station A1. TF T1 clock/SDIO, P2 display and CN4. No Air or camera traffic. */
#include "station.h"
#include "station_time.h"
#include "tf_board.h"
#include "tf_disk.h"
#include "ff.h"
#include "screen_lcd.h"
#include <stdio.h>
#include <string.h>

static FATFS fs;
static UART_HandleTypeDef console;
static volatile unsigned rd, wr, damaged;
static volatile uint8_t fifo[128];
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
    /* Keep camera in reset. PB6/PB7 are dedicated to UART1 in A1. */
    HAL_GPIO_WritePin(GPIOE, GPIO_PIN_2 | GPIO_PIN_7, GPIO_PIN_RESET);
    pin.Pin = GPIO_PIN_2 | GPIO_PIN_7;
    HAL_GPIO_Init(GPIOE, &pin);
    HAL_Delay(20U);
    HAL_GPIO_WritePin(GPIOE, GPIO_PIN_2, GPIO_PIN_SET);
    HAL_Delay(200U);
    LCD_Init();
    LCD_Fill(LCD_WHITE);
    LCD_FillRect(0, 0, LCD_WIDTH, 26, 0x192AU);
    HAL_GPIO_WritePin(GPIOD, GPIO_PIN_12, GPIO_PIN_RESET);
}

void Board_Line(unsigned row, const char *text, int alert)
{
    char buf[21];
    size_t len = strlen(text);
    if (len > 20U) len = 20U;
    memset(buf, ' ', 20U);
    memcpy(buf, text, len);
    buf[20] = 0;
    LCD_Text(0, (uint16_t)(5U + 26U * row), buf,
             !row ? LCD_WHITE : (alert ? 0xB100U : (row == 7U || row == 3U ? 0x03AEU : 0x192AU)),
             row ? LCD_WHITE : 0x192AU, 2);
}

static void uart_init(void)
{
    GPIO_InitTypeDef pin = {0};
    __HAL_RCC_GPIOB_CLK_ENABLE();
    __HAL_RCC_USART1_CLK_ENABLE();
    pin.Pin = TF_UART_PINS;
    pin.Mode = GPIO_MODE_AF_PP;
    pin.Pull = GPIO_PULLUP;
    pin.Speed = GPIO_SPEED_FREQ_VERY_HIGH;
    pin.Alternate = TF_UART_AF;
    HAL_GPIO_Init(TF_UART_PORT, &pin);
    console.Instance = USART1;
    console.Init.BaudRate = 115200U;
    console.Init.WordLength = UART_WORDLENGTH_8B;
    console.Init.StopBits = UART_STOPBITS_1;
    console.Init.Parity = UART_PARITY_NONE;
    console.Init.Mode = UART_MODE_TX_RX;
    console.Init.HwFlowCtl = UART_HWCONTROL_NONE;
    console.Init.OverSampling = UART_OVERSAMPLING_16;
    if (HAL_UART_Init(&console) != HAL_OK) return;
    HAL_NVIC_SetPriority(USART1_IRQn, 6U, 0U);
    HAL_NVIC_EnableIRQ(USART1_IRQn);
    __HAL_UART_ENABLE_IT(&console, UART_IT_RXNE);
}

void USART1_IRQHandler(void)
{
    uint32_t sr = USART1->SR;
    if (sr & (USART_SR_RXNE | USART_SR_ORE | USART_SR_FE | USART_SR_PE | USART_SR_NE)) {
        uint8_t ch = (uint8_t)USART1->DR;
        unsigned next = (wr + 1U) & 127U;
        if (next == rd || (sr & (USART_SR_ORE | USART_SR_FE | USART_SR_PE | USART_SR_NE))) {
            damaged = 1;
        } else if (sr & USART_SR_RXNE) {
            fifo[wr] = ch;
            wr = next;
        }
    }
}

int Board_Char(void)
{
    int c = -1;
    uint32_t mask = __get_PRIMASK();
    __disable_irq();
    if (damaged) {
        damaged = 0;
        rd = wr;
        c = -2;
    } else if (rd != wr) {
        c = fifo[rd];
        rd = (rd + 1U) & 127U;
    }
    __set_PRIMASK(mask);
    return c;
}

void Board_Print(const char *line)
{
    (void)HAL_UART_Transmit(&console, (uint8_t *)line, (uint16_t)strlen(line), 100U);
}

uint32_t Board_Boot(void)
{
    uint32_t first = 0, word = 0, words = 0, i;
    __HAL_RCC_RNG_CLK_ENABLE();
    RNG->CR |= RNG_CR_RNGEN;
    for (i = 0; i < 100000U && words < 2U; i++) {
        if (RNG->SR & (RNG_SR_SECS | RNG_SR_CECS)) break;
        if (RNG->SR & RNG_SR_DRDY) {
            word = RNG->DR;
            if (!words++) first = word;
        }
    }
    RNG->CR &= ~RNG_CR_RNGEN;
    __HAL_RCC_RNG_CLK_DISABLE();
    if (words == 2U && word != first && word) return word;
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

int main(void)
{
    HAL_Init();
    if (!clock_init()) for (;;) {}
    panel_init();
    uart_init();
    Station_Init();
    for (;;) Station_Poll();
}

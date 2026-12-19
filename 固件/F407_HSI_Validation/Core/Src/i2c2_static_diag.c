/* R3: static open-drain levels for DMM comparison on both sides of U29.
 * This module owns PB10/PB11 and consumes UART bytes in main-loop context.
 * No address, register, recovery pulses or I2C sampling runs in this mode. */
#include "i2c2_static_diag.h"
#include "i2c.h"
#include "ina226_test.h"
#include "usart1_test.h"
#include <stdio.h>

#define SCL GPIO_PIN_10
#define SDA GPIO_PIN_11
#define BOTH (SCL | SDA)
#define BLOCKED_STATE 4U

volatile uint32_t g_static_state, g_static_requested;
volatile uint32_t g_static_odr, g_static_idr;
volatile uint32_t g_static_local_match, g_static_blocked;
static uint32_t last_report_ms;

static uint32_t Expected(uint32_t state)
{
  static const uint32_t levels[4] = { BOTH, SDA, 0U, SCL };
  return levels[state];
}

static void Report(void)
{
  char line[224];
  uint32_t want = Expected(g_static_requested);
  uint32_t config_ok;
  g_static_odr = GPIOB->ODR & BOTH;
  g_static_idr = GPIOB->IDR & BOTH;
  config_ok = ((((GPIOB->MODER >> 20) & 15U) == 5U) &&
               ((GPIOB->OTYPER & BOTH) == BOTH) &&
               (((GPIOB->PUPDR >> 20) & 15U) == 0U)) ? 1U : 0U;
  g_static_local_match = ((g_static_odr == want) &&
                          (g_static_idr == want) &&
                          (config_ok != 0U) &&
                          (g_static_blocked == 0U)) ? 1U : 0U;
  snprintf(line, sizeof(line),
           "[I2C2] STATIC state=%lu request=%lu want=%lu/%lu ODR=%lu/%lu IDR=%lu/%lu cfg_ok=%lu local_match=%lu blocked=%lu\r\n",
           (unsigned long)g_static_state, (unsigned long)g_static_requested,
           (unsigned long)((want & SCL) != 0U),
           (unsigned long)((want & SDA) != 0U),
           (unsigned long)((g_static_odr & SCL) != 0U),
           (unsigned long)((g_static_odr & SDA) != 0U),
           (unsigned long)((g_static_idr & SCL) != 0U),
           (unsigned long)((g_static_idr & SDA) != 0U),
           (unsigned long)config_ok, (unsigned long)g_static_local_match,
           (unsigned long)g_static_blocked);
  (void)USART1_Log(line);
  last_report_ms = HAL_GetTick();
}

static void Set_State(uint32_t state)
{
  uint32_t want = Expected(state);
  g_static_requested = state;
  if ((g_static_state == state) && (g_static_blocked == 0U))
  {
    Report(); /* Repeated commands do not generate additional edges. */
    return;
  }

  /* Change SDA only while actual local SCL is low. Each hold allows the
   * buffer to settle, without a DWT dependency or interrupt masking. */
  HAL_GPIO_WritePin(GPIOB, SCL, GPIO_PIN_RESET);
  HAL_Delay(1U);
  if ((HAL_GPIO_ReadPin(GPIOB, SCL) != GPIO_PIN_RESET) && (state != 0U))
  {
    /* Keep the attempted SCL low for DMM observation; leave SDA unchanged.
     * Command 0 is always allowed to release both pins even on this fault. */
    g_static_state = BLOCKED_STATE;
    g_static_blocked = 1U;
    Report();
    return;
  }
  HAL_GPIO_WritePin(GPIOB, SDA, (want & SDA) ? GPIO_PIN_SET : GPIO_PIN_RESET);
  HAL_Delay(1U);
  HAL_GPIO_WritePin(GPIOB, SCL, (want & SCL) ? GPIO_PIN_SET : GPIO_PIN_RESET);
  HAL_Delay(1U);
  g_static_state = state;
  g_static_blocked = 0U;
  Report();
}

static void Help(void)
{
  (void)USART1_Log("[I2C2] R3 ASCII: 0=release both; 1=SCL low; 2=both low; 3=SDA low; ?=help\r\n");
  (void)USART1_Log("[I2C2] State is held until next command/reset. Levels are SCL/SDA; local_match checks MCU only.\r\n");
}

static uint32_t Command(uint8_t byte)
{
  if ((byte >= (uint8_t)'0') && (byte <= (uint8_t)'3'))
  {
    Set_State((uint32_t)(byte - (uint8_t)'0'));
  }
  else if (byte == (uint8_t)'?')
  {
    Help();
    Report();
  }
  /* Consume all bytes in R3. CR/LF and ordinary text cannot block a later
   * release command behind the raw echo queue when logging is congested. */
  return 1U;
}

void I2C2_StaticDiag_Init(void)
{
  GPIO_InitTypeDef gpio = {0};
  (void)HAL_I2C_DeInit(&hi2c2);
  __HAL_RCC_I2C2_FORCE_RESET();
  __HAL_RCC_I2C2_RELEASE_RESET();
  __HAL_RCC_I2C2_CLK_DISABLE();
  __HAL_RCC_GPIOB_CLK_ENABLE();
  HAL_GPIO_WritePin(GPIOB, BOTH, GPIO_PIN_SET);
  gpio.Pin = BOTH;
  gpio.Mode = GPIO_MODE_OUTPUT_OD;
  gpio.Pull = GPIO_NOPULL;
  gpio.Speed = GPIO_SPEED_FREQ_LOW;
  HAL_GPIO_Init(GPIOB, &gpio);
  g_i2c2_init_status = HAL_ERROR; /* GPIO owns the pins, not hardware I2C. */
  g_ina_ready = 0U;
  g_ina_valid = 0U;
  g_static_state = 0U;
  g_static_requested = 0U;
  g_static_blocked = 0U;
  HAL_Delay(1U);
  USART1_Test_SetCommandHandler(Command);
  (void)USART1_Log("[I2C2] DIAG R3: STATIC OPEN-DRAIN; ID reads and samples disabled\r\n");
  Help();
  Report();
}

void I2C2_StaticDiag_Poll(uint32_t now_ms)
{
  g_ina_ready = 0U;
  g_ina_valid = 0U;
  if ((uint32_t)(now_ms - last_report_ms) >= 2000U)
  {
    Report(); /* Observation only; never rewrite pins or time out a hold. */
  }
}

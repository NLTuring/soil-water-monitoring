/* I2C2: PB10/SCL and PB11/SDA; shared with the baseboard and screen FPC.
 * Recovery is reused from the INA226 validation, with diagnostics preserved. */
#include "i2c.h"

I2C_HandleTypeDef hi2c2;
volatile uint32_t g_i2c2_init_status = HAL_ERROR;
volatile uint32_t g_i2c2_recovery_count, g_i2c2_recovery_pulses;
volatile uint32_t g_i2c2_release_scl, g_i2c2_release_sda;
volatile uint32_t g_i2c2_recovery_result;

void I2C2_Diagnostic(I2C2_DiagTypeDef *diag)
{
  /* Do not read SR2 here: a preceding SR1 read followed by SR2 clears ADDR. */
  diag->cr1 = hi2c2.Instance->CR1;
  diag->sr1 = hi2c2.Instance->SR1;
  diag->error = HAL_I2C_GetError(&hi2c2);
  diag->state = (uint32_t)HAL_I2C_GetState(&hi2c2);
  diag->scl = (uint32_t)HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_10);
  diag->sda = (uint32_t)HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_11);
}

static void Release_AsGPIO(void)
{
  GPIO_InitTypeDef gpio = {0};
  __HAL_RCC_GPIOB_CLK_ENABLE();
  /* Preload released ODR before switching mode. Never drive either line high. */
  HAL_GPIO_WritePin(GPIOB, GPIO_PIN_10 | GPIO_PIN_11, GPIO_PIN_SET);
  gpio.Pin = GPIO_PIN_10 | GPIO_PIN_11;
  gpio.Mode = GPIO_MODE_OUTPUT_OD;
  gpio.Pull = GPIO_NOPULL;
  gpio.Speed = GPIO_SPEED_FREQ_LOW;
  HAL_GPIO_Init(GPIOB, &gpio);
}

static uint32_t Wait_High(uint16_t pin)
{
  uint32_t elapsed;
  for (elapsed = 0U; elapsed < 5U; elapsed++)
  {
    if (HAL_GPIO_ReadPin(GPIOB, pin) == GPIO_PIN_SET) { return 1U; }
    HAL_Delay(1U);
  }
  return (HAL_GPIO_ReadPin(GPIOB, pin) == GPIO_PIN_SET) ? 1U : 0U;
}

static uint32_t Recovery_Failed(uint32_t result)
{
  /* This also handles failures after AF was restored: leave both pins released. */
  (void)HAL_I2C_DeInit(&hi2c2);
  Release_AsGPIO();
  g_i2c2_init_status = HAL_ERROR;
  g_i2c2_recovery_result = result;
  return result;
}

uint32_t I2C2_BusRecover(void)
{
  g_i2c2_recovery_count++;
  g_i2c2_recovery_pulses = 0U;
  /* Main loop only. Keep SysTick and USART interrupts enabled throughout. */
  (void)HAL_I2C_DeInit(&hi2c2);
  Release_AsGPIO();
  HAL_Delay(1U);
  g_i2c2_release_scl = (uint32_t)HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_10);
  g_i2c2_release_sda = (uint32_t)HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_11);
  if (Wait_High(GPIO_PIN_10) == 0U)
  {
    return Recovery_Failed(I2C2_RECOVERY_SCL_LOW);
  }
  while ((HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_11) == GPIO_PIN_RESET) &&
         (g_i2c2_recovery_pulses < 9U))
  {
    HAL_GPIO_WritePin(GPIOB, GPIO_PIN_10, GPIO_PIN_RESET);
    HAL_Delay(1U);
    HAL_GPIO_WritePin(GPIOB, GPIO_PIN_10, GPIO_PIN_SET);
    g_i2c2_recovery_pulses++;
    if (Wait_High(GPIO_PIN_10) == 0U)
    {
      return Recovery_Failed(I2C2_RECOVERY_SCL_LOW);
    }
    HAL_Delay(1U);
  }
  if (HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_11) == GPIO_PIN_RESET)
  {
    return Recovery_Failed(I2C2_RECOVERY_SDA_LOW);
  }
  /* STOP: SDA falls while SCL is low, then rises after SCL actually rises. */
  HAL_GPIO_WritePin(GPIOB, GPIO_PIN_10, GPIO_PIN_RESET);
  HAL_Delay(1U);
  HAL_GPIO_WritePin(GPIOB, GPIO_PIN_11, GPIO_PIN_RESET);
  HAL_Delay(1U);
  HAL_GPIO_WritePin(GPIOB, GPIO_PIN_10, GPIO_PIN_SET);
  if (Wait_High(GPIO_PIN_10) == 0U)
  {
    return Recovery_Failed(I2C2_RECOVERY_SCL_LOW);
  }
  HAL_Delay(1U);
  HAL_GPIO_WritePin(GPIOB, GPIO_PIN_11, GPIO_PIN_SET);
  if (Wait_High(GPIO_PIN_11) == 0U)
  {
    return Recovery_Failed(I2C2_RECOVERY_SDA_LOW);
  }
  HAL_Delay(1U);
  __HAL_RCC_I2C2_CLK_ENABLE();
  __HAL_RCC_I2C2_FORCE_RESET();
  __HAL_RCC_I2C2_RELEASE_RESET();
  MX_I2C2_Init();
  if (g_i2c2_init_status != HAL_OK)
  {
    return Recovery_Failed(I2C2_RECOVERY_INIT_FAILED);
  }
  HAL_Delay(1U);
  if ((HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_10) != GPIO_PIN_SET) ||
      (HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_11) != GPIO_PIN_SET))
  {
    return Recovery_Failed(I2C2_RECOVERY_IDLE_FAILED);
  }
  g_i2c2_recovery_result = I2C2_RECOVERY_OK;
  return I2C2_RECOVERY_OK;
}

void MX_I2C2_Init(void)
{
  hi2c2.Instance = I2C2;
  hi2c2.Init.ClockSpeed = 100000U;
  hi2c2.Init.DutyCycle = I2C_DUTYCYCLE_2;
  hi2c2.Init.OwnAddress1 = 0U;
  hi2c2.Init.AddressingMode = I2C_ADDRESSINGMODE_7BIT;
  hi2c2.Init.DualAddressMode = I2C_DUALADDRESS_DISABLE;
  hi2c2.Init.OwnAddress2 = 0U;
  hi2c2.Init.GeneralCallMode = I2C_GENERALCALL_DISABLE;
  hi2c2.Init.NoStretchMode = I2C_NOSTRETCH_DISABLE;
  /* Keep the USART logger alive if this optional peripheral fails. */
  g_i2c2_init_status = (uint32_t)HAL_I2C_Init(&hi2c2);
}

void HAL_I2C_MspInit(I2C_HandleTypeDef *handle)
{
  GPIO_InitTypeDef gpio = {0};
  if (handle->Instance == I2C2)
  {
    __HAL_RCC_GPIOB_CLK_ENABLE();
    __HAL_RCC_I2C2_CLK_ENABLE();
    gpio.Pin = GPIO_PIN_10 | GPIO_PIN_11;
    gpio.Mode = GPIO_MODE_AF_OD;
    gpio.Pull = GPIO_NOPULL; /* External 4.7 kohm pull-ups on both U29 sides. */
    gpio.Speed = GPIO_SPEED_FREQ_HIGH;
    gpio.Alternate = GPIO_AF4_I2C2;
    HAL_GPIO_Init(GPIOB, &gpio);
  }
}

void HAL_I2C_MspDeInit(I2C_HandleTypeDef *handle)
{
  if (handle->Instance == I2C2)
  {
    __HAL_RCC_I2C2_CLK_DISABLE();
    HAL_GPIO_DeInit(GPIOB, GPIO_PIN_10 | GPIO_PIN_11);
  }
}

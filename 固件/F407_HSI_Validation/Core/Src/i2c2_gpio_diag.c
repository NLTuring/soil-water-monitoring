/* Read-only INA226 identity diagnostic, independent of the F4 I2C state machine.
 * Open-drain only, external pull-ups, 100 us data/clock setup and hold (~5 kHz).
 * No configuration writes, address scan, IRQ masking or hardware-I2C restart. */
#include "i2c2_gpio_diag.h"

#define DIAG_PINS ((uint16_t)(GPIO_PIN_10 | GPIO_PIN_11))
#define ADDRESS_W 0x80U
#define ADDRESS_R 0x81U
#define HALF_US 100U

static uint32_t cycles_per_us;

static uint32_t Failed(I2C2_SoftDiagTypeDef *diag, uint32_t status);

static void GPIO_Release(void)
{
  GPIO_InitTypeDef gpio = {0};
  (void)HAL_I2C_DeInit(&hi2c2);
  __HAL_RCC_GPIOB_CLK_ENABLE();
  HAL_GPIO_WritePin(GPIOB, DIAG_PINS, GPIO_PIN_SET);
  gpio.Pin = DIAG_PINS;
  gpio.Mode = GPIO_MODE_OUTPUT_OD;
  gpio.Pull = GPIO_NOPULL;
  gpio.Speed = GPIO_SPEED_FREQ_LOW;
  HAL_GPIO_Init(GPIOB, &gpio);
  g_i2c2_init_status = HAL_ERROR;
}

static uint32_t Delay_US(uint32_t us, I2C2_SoftDiagTypeDef *diag)
{
  uint32_t start = DWT->CYCCNT;
  uint32_t previous = start;
  uint32_t ticks = us * cycles_per_us;
  uint32_t guard, stagnant = 0U;
  /* The second bound also handles a disabled/unavailable CYCCNT. Never hang. */
  for (guard = 0U; guard < ticks * 2U + 1024U; guard++)
  {
    uint32_t current = DWT->CYCCNT;
    if ((uint32_t)(current - start) >= ticks) { return I2C2_GPIO_OK; }
    if (current == previous) { stagnant++; }
    else { stagnant = 0U; }
    if (stagnant >= 64U) { return Failed(diag, I2C2_GPIO_TIMER_FAILED); }
    previous = current;
    __NOP();
  }
  return Failed(diag, I2C2_GPIO_TIMER_FAILED);
}

static uint32_t Timer_Begin(I2C2_SoftDiagTypeDef *diag)
{
  cycles_per_us = HAL_RCC_GetHCLKFreq() / 1000000U;
  if (cycles_per_us == 0U || cycles_per_us > 1000U)
  {
    return Failed(diag, I2C2_GPIO_TIMER_FAILED);
  }
  CoreDebug->DEMCR |= CoreDebug_DEMCR_TRCENA_Msk;
  DWT->CTRL |= DWT_CTRL_CYCCNTENA_Msk;
  return Delay_US(10U, diag);
}

static uint32_t Wait_High(uint16_t pin, I2C2_SoftDiagTypeDef *diag)
{
  uint32_t elapsed;
  for (elapsed = 0U; elapsed < 500U; elapsed++)
  {
    if (HAL_GPIO_ReadPin(GPIOB, pin) == GPIO_PIN_SET) { return I2C2_GPIO_OK; }
    if (Delay_US(10U, diag) != I2C2_GPIO_OK) { return diag->status; }
  }
  if (HAL_GPIO_ReadPin(GPIOB, pin) == GPIO_PIN_SET) { return I2C2_GPIO_OK; }
  return Failed(diag, pin == GPIO_PIN_10 ? I2C2_GPIO_SCL_LOW : I2C2_GPIO_SDA_LOW);
}

static uint32_t Failed(I2C2_SoftDiagTypeDef *diag, uint32_t status)
{
  /* Call before cleanup: preserve the failing wire state rather than STOP state. */
  diag->status = status;
  diag->scl = (uint32_t)HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_10);
  diag->sda = (uint32_t)HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_11);
  return status;
}

static uint32_t Raise_SCL(I2C2_SoftDiagTypeDef *diag)
{
  HAL_GPIO_WritePin(GPIOB, GPIO_PIN_10, GPIO_PIN_SET);
  if (Wait_High(GPIO_PIN_10, diag) != I2C2_GPIO_OK) { return diag->status; }
  return Delay_US(HALF_US, diag);
}

static uint32_t Start(I2C2_SoftDiagTypeDef *diag, uint32_t repeated)
{
  if (repeated)
  {
    HAL_GPIO_WritePin(GPIOB, GPIO_PIN_10, GPIO_PIN_RESET);
    HAL_GPIO_WritePin(GPIOB, GPIO_PIN_11, GPIO_PIN_SET);
    if (Delay_US(HALF_US, diag) != I2C2_GPIO_OK) { return diag->status; }
    if (Raise_SCL(diag) != I2C2_GPIO_OK) { return diag->status; }
  }
  if (HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_11) != GPIO_PIN_SET)
  {
    return Failed(diag, I2C2_GPIO_SDA_LOW);
  }
  HAL_GPIO_WritePin(GPIOB, GPIO_PIN_11, GPIO_PIN_RESET);
  if (Delay_US(HALF_US, diag) != I2C2_GPIO_OK) { return diag->status; }
  HAL_GPIO_WritePin(GPIOB, GPIO_PIN_10, GPIO_PIN_RESET);
  return I2C2_GPIO_OK;
}

static uint32_t Write_Byte(uint8_t byte, uint32_t ack_flag,
                           I2C2_SoftDiagTypeDef *diag)
{
  uint32_t index;
  for (index = 0U; index < 8U; index++)
  {
    uint32_t one = ((uint32_t)byte & 0x80U) != 0U ? 1U : 0U;
    diag->bit = 7U - index;
    HAL_GPIO_WritePin(GPIOB, GPIO_PIN_10, GPIO_PIN_RESET);
    HAL_GPIO_WritePin(GPIOB, GPIO_PIN_11, one ? GPIO_PIN_SET : GPIO_PIN_RESET);
    if (Delay_US(HALF_US, diag) != I2C2_GPIO_OK) { return diag->status; }
    if (Raise_SCL(diag) != I2C2_GPIO_OK) { return diag->status; }
    if (one && HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_11) != GPIO_PIN_SET)
    {
      return Failed(diag, I2C2_GPIO_SDA_LOW);
    }
    HAL_GPIO_WritePin(GPIOB, GPIO_PIN_10, GPIO_PIN_RESET);
    byte = (uint8_t)((uint32_t)byte << 1);
  }
  diag->bit = 8U;
  HAL_GPIO_WritePin(GPIOB, GPIO_PIN_11, GPIO_PIN_SET);
  if (Delay_US(HALF_US, diag) != I2C2_GPIO_OK) { return diag->status; }
  if (Raise_SCL(diag) != I2C2_GPIO_OK) { return diag->status; }
  if (HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_11) != GPIO_PIN_RESET)
  {
    return Failed(diag, I2C2_GPIO_NACK);
  }
  diag->ack_mask |= ack_flag;
  HAL_GPIO_WritePin(GPIOB, GPIO_PIN_10, GPIO_PIN_RESET);
  return I2C2_GPIO_OK;
}

static uint32_t Read_Byte(uint8_t *byte, uint32_t last,
                          I2C2_SoftDiagTypeDef *diag)
{
  uint32_t index;
  uint8_t result = 0U;
  HAL_GPIO_WritePin(GPIOB, GPIO_PIN_11, GPIO_PIN_SET);
  for (index = 0U; index < 8U; index++)
  {
    diag->bit = 7U - index;
    HAL_GPIO_WritePin(GPIOB, GPIO_PIN_10, GPIO_PIN_RESET);
    if (Delay_US(HALF_US, diag) != I2C2_GPIO_OK) { return diag->status; }
    if (Raise_SCL(diag) != I2C2_GPIO_OK) { return diag->status; }
    result = (uint8_t)(((uint32_t)result << 1) |
             (HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_11) == GPIO_PIN_SET ? 1U : 0U));
    HAL_GPIO_WritePin(GPIOB, GPIO_PIN_10, GPIO_PIN_RESET);
  }
  diag->bit = 8U;
  HAL_GPIO_WritePin(GPIOB, GPIO_PIN_11, last ? GPIO_PIN_SET : GPIO_PIN_RESET);
  if (Delay_US(HALF_US, diag) != I2C2_GPIO_OK) { return diag->status; }
  if (Raise_SCL(diag) != I2C2_GPIO_OK) { return diag->status; }
  if (last && HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_11) != GPIO_PIN_SET)
  {
    return Failed(diag, I2C2_GPIO_SDA_LOW);
  }
  HAL_GPIO_WritePin(GPIOB, GPIO_PIN_10, GPIO_PIN_RESET);
  HAL_GPIO_WritePin(GPIOB, GPIO_PIN_11, GPIO_PIN_SET);
  *byte = result;
  return I2C2_GPIO_OK;
}

static uint32_t Stop(I2C2_SoftDiagTypeDef *diag)
{
  HAL_GPIO_WritePin(GPIOB, GPIO_PIN_10, GPIO_PIN_RESET);
  HAL_GPIO_WritePin(GPIOB, GPIO_PIN_11, GPIO_PIN_RESET);
  if (Delay_US(HALF_US, diag) != I2C2_GPIO_OK) { return diag->status; }
  if (Raise_SCL(diag) != I2C2_GPIO_OK) { return diag->status; }
  HAL_GPIO_WritePin(GPIOB, GPIO_PIN_11, GPIO_PIN_SET);
  if (Wait_High(GPIO_PIN_11, diag) != I2C2_GPIO_OK) { return diag->status; }
  if (Delay_US(HALF_US, diag) != I2C2_GPIO_OK) { return diag->status; }
  if (HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_10) != GPIO_PIN_SET)
  {
    return Failed(diag, I2C2_GPIO_SCL_LOW);
  }
  if (HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_11) != GPIO_PIN_SET)
  {
    return Failed(diag, I2C2_GPIO_SDA_LOW);
  }
  return I2C2_GPIO_OK;
}

static void Cleanup(uint32_t started, uint32_t timer_failed)
{
  /* Preserve the original diag. This temporary copy is never reported. */
  I2C2_SoftDiagTypeDef ignored = {0};
  if (started && !timer_failed) { (void)Stop(&ignored); }
  HAL_GPIO_WritePin(GPIOB, DIAG_PINS, GPIO_PIN_SET);
}

uint32_t I2C2_GPIO_ReadID(uint8_t reg, uint16_t *value,
                        I2C2_SoftDiagTypeDef *diag)
{
  uint8_t msb = 0U, lsb = 0U;
  uint32_t started = 0U;
  if (diag == NULL) { return I2C2_GPIO_BAD_ARG; }
  diag->status = I2C2_GPIO_OK;
  diag->stage = I2C2_GPIO_STAGE_IDLE;
  diag->ack_mask = 0U;
  diag->bit = I2C2_GPIO_BIT_NONE;
  diag->scl = 0U;
  diag->sda = 0U;
  if (value == NULL) { diag->status = I2C2_GPIO_BAD_ARG; return diag->status; }
  if ((reg != 0xFEU) && (reg != 0xFFU))
  {
    diag->status = I2C2_GPIO_BAD_REG;
    return diag->status;
  }

  GPIO_Release();
  HAL_Delay(1U);
  if (Timer_Begin(diag) != I2C2_GPIO_OK) { goto failed; }
  if (HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_10) != GPIO_PIN_SET)
  {
    (void)Failed(diag, I2C2_GPIO_SCL_LOW);
    goto failed;
  }
  if (HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_11) != GPIO_PIN_SET)
  {
    (void)Failed(diag, I2C2_GPIO_SDA_LOW);
    goto failed;
  }
  diag->stage = I2C2_GPIO_STAGE_START;
  if (Start(diag, 0U) != I2C2_GPIO_OK) { goto failed; }
  started = 1U;
  diag->stage = I2C2_GPIO_STAGE_ADDR_W;
  if (Write_Byte(ADDRESS_W, I2C2_GPIO_ACK_ADDR_W, diag) != I2C2_GPIO_OK) { goto failed; }
  diag->stage = I2C2_GPIO_STAGE_REG;
  if (Write_Byte(reg, I2C2_GPIO_ACK_REG, diag) != I2C2_GPIO_OK) { goto failed; }
  diag->stage = I2C2_GPIO_STAGE_RESTART;
  diag->bit = I2C2_GPIO_BIT_NONE;
  if (Start(diag, 1U) != I2C2_GPIO_OK) { goto failed; }
  diag->stage = I2C2_GPIO_STAGE_ADDR_R;
  if (Write_Byte(ADDRESS_R, I2C2_GPIO_ACK_ADDR_R, diag) != I2C2_GPIO_OK) { goto failed; }
  diag->stage = I2C2_GPIO_STAGE_READ_MSB;
  if (Read_Byte(&msb, 0U, diag) != I2C2_GPIO_OK) { goto failed; }
  diag->stage = I2C2_GPIO_STAGE_READ_LSB;
  if (Read_Byte(&lsb, 1U, diag) != I2C2_GPIO_OK) { goto failed; }
  diag->stage = I2C2_GPIO_STAGE_STOP;
  diag->bit = I2C2_GPIO_BIT_NONE;
  if (Stop(diag) != I2C2_GPIO_OK) { goto failed; }
  HAL_GPIO_WritePin(GPIOB, DIAG_PINS, GPIO_PIN_SET);
  diag->stage = I2C2_GPIO_STAGE_DONE;
  diag->scl = (uint32_t)HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_10);
  diag->sda = (uint32_t)HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_11);
  *value = (uint16_t)(((uint16_t)msb << 8) | lsb);
  return I2C2_GPIO_OK;

failed:
  Cleanup(started, diag->status == I2C2_GPIO_TIMER_FAILED ? 1U : 0U);
  return diag->status;
}

#include "i2c.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define BOTH_PINS ((uint16_t)(GPIO_PIN_10 | GPIO_PIN_11))
#define MODE_INPUT 0U
#define REQUIRE(condition) do { if (!(condition)) fail(#condition, __LINE__); } while (0)

I2C_TypeDef host_i2c2;
GPIO_TypeDef host_gpiob;

static const char *scenario;
static uint32_t now_ms, delay_total_ms;
static uint32_t pin_mode = GPIO_MODE_AF_OD;
static uint32_t i2c_clock, gpio_clock, force_reset_active;
static uint32_t init_calls, deinit_calls, reset_calls, gpio_release_calls;
static uint32_t master_sda_low, external_sda_low, external_scl_low;
static uint32_t release_after_pulses, slave_clock_edges;
static uint32_t stretch_ms, stretch_start_ms, stretching;
static uint32_t init_failure, sda_low_after_init, scl_low_after_init;
static uint32_t fail_stop_scl, fail_stop_sda, preparing_stop;
static uint32_t physical_scl = 1U;
static uint32_t stop_edges, scl_release_commands;

static void fail(const char *condition, int line)
{
  fprintf(stderr, "FAIL %s line=%d condition=%s\n", scenario, line, condition);
  exit(1);
}

static uint32_t scl_level(void)
{
  uint32_t level = 1U;
  if ((pin_mode == GPIO_MODE_OUTPUT_OD) &&
      ((host_gpiob.ODR & GPIO_PIN_10) == 0U)) { level = 0U; }
  if (external_scl_low) { level = 0U; }
  if (stretching && ((uint32_t)(now_ms - stretch_start_ms) < stretch_ms)) { level = 0U; }
  if ((physical_scl == 0U) && (level == 1U))
  {
    slave_clock_edges++;
    if (release_after_pulses && (slave_clock_edges >= release_after_pulses))
    {
      external_sda_low = 0U;
    }
  }
  physical_scl = level;
  return level;
}

static uint32_t sda_level(void)
{
  if (external_sda_low) { return 0U; }
  if ((pin_mode == GPIO_MODE_AF_OD) && master_sda_low) { return 0U; }
  if ((pin_mode == GPIO_MODE_OUTPUT_OD) &&
      ((host_gpiob.ODR & GPIO_PIN_11) == 0U)) { return 0U; }
  return 1U;
}

void host_rcc(uint32_t operation)
{
  switch (operation)
  {
    case 1U: gpio_clock = 1U; break;
    case 2U: i2c_clock = 1U; break;
    case 3U: i2c_clock = 0U; break;
    case 4U:
      REQUIRE(i2c_clock == 1U);
      REQUIRE(scl_level() == 1U && sda_level() == 1U);
      force_reset_active = 1U;
      reset_calls++;
      host_i2c2.CR1 = 0U;
      host_i2c2.SR1 = 0U;
      break;
    case 5U:
      REQUIRE(force_reset_active == 1U);
      force_reset_active = 0U;
      break;
    default: REQUIRE(0); break;
  }
}

uint32_t HAL_GetTick(void) { return now_ms; }

void HAL_Delay(uint32_t milliseconds)
{
  REQUIRE(milliseconds <= 5U);
  now_ms += milliseconds;
  delay_total_ms += milliseconds;
  REQUIRE(delay_total_ms < 300U); /* Finite even if a physical line never rises. */
  (void)scl_level();
}

void HAL_GPIO_Init(GPIO_TypeDef *port, GPIO_InitTypeDef *gpio)
{
  REQUIRE(port == GPIOB && gpio_clock == 1U);
  REQUIRE(gpio->Pin == BOTH_PINS);
  REQUIRE(gpio->Pull == GPIO_NOPULL);
  REQUIRE((gpio->Mode == GPIO_MODE_AF_OD) || (gpio->Mode == GPIO_MODE_OUTPUT_OD));
  if (gpio->Mode == GPIO_MODE_OUTPUT_OD)
  {
    REQUIRE((host_gpiob.ODR & BOTH_PINS) == BOTH_PINS);
    gpio_release_calls++;
  }
  else
  {
    REQUIRE(gpio->Alternate == GPIO_AF4_I2C2);
    REQUIRE(i2c_clock == 1U);
  }
  pin_mode = gpio->Mode;
  (void)scl_level();
}

void HAL_GPIO_DeInit(GPIO_TypeDef *port, uint32_t pins)
{
  REQUIRE(port == GPIOB && pins == BOTH_PINS);
  pin_mode = MODE_INPUT;
  (void)scl_level();
}

void HAL_GPIO_WritePin(GPIO_TypeDef *port, uint16_t pins, GPIO_PinState state)
{
  uint32_t old_odr;
  REQUIRE(port == GPIOB && gpio_clock == 1U);
  REQUIRE((pins & (uint16_t)~BOTH_PINS) == 0U);
  old_odr = host_gpiob.ODR;
  if ((pin_mode == GPIO_MODE_OUTPUT_OD) && (state == GPIO_PIN_RESET) &&
      ((pins & GPIO_PIN_11) != 0U))
  {
    REQUIRE(scl_level() == 0U); /* STOP preparation must not generate START. */
    preparing_stop = 1U;
  }
  if (state == GPIO_PIN_SET) { host_gpiob.ODR |= pins; }
  else { host_gpiob.ODR &= ~(uint32_t)pins; }
  if ((pin_mode == GPIO_MODE_OUTPUT_OD) && ((pins & GPIO_PIN_10) != 0U) &&
      ((old_odr & GPIO_PIN_10) == 0U) && (state == GPIO_PIN_SET))
  {
    scl_release_commands++;
    if (preparing_stop && fail_stop_scl) { external_scl_low = 1U; }
    stretch_start_ms = now_ms;
    stretching = (stretch_ms != 0U) ? 1U : 0U;
  }
  if ((pin_mode == GPIO_MODE_OUTPUT_OD) && preparing_stop && fail_stop_sda &&
      ((pins & GPIO_PIN_11) != 0U) && (state == GPIO_PIN_SET))
  {
    external_sda_low = 1U;
  }
  (void)scl_level();
  if ((pin_mode == GPIO_MODE_OUTPUT_OD) && ((pins & GPIO_PIN_11) != 0U) &&
      ((old_odr & GPIO_PIN_11) == 0U) && (state == GPIO_PIN_SET) &&
      (scl_level() == 1U) && (sda_level() == 1U))
  {
    stop_edges++;
  }
}

GPIO_PinState HAL_GPIO_ReadPin(GPIO_TypeDef *port, uint16_t pin)
{
  REQUIRE(port == GPIOB);
  REQUIRE((pin == GPIO_PIN_10) || (pin == GPIO_PIN_11));
  (void)scl_level();
  return ((pin == GPIO_PIN_10 ? physical_scl : sda_level()) != 0U)
    ? GPIO_PIN_SET : GPIO_PIN_RESET;
}

HAL_StatusTypeDef HAL_I2C_Init(I2C_HandleTypeDef *handle)
{
  REQUIRE(handle == &hi2c2 && handle->Instance == I2C2);
  REQUIRE(force_reset_active == 0U);
  init_calls++;
  if (handle->State == HAL_I2C_STATE_RESET) { HAL_I2C_MspInit(handle); }
  REQUIRE(handle->Init.ClockSpeed == 100000U);
  REQUIRE(pin_mode == GPIO_MODE_AF_OD);
  handle->ErrorCode = HAL_I2C_ERROR_NONE;
  handle->State = HAL_I2C_STATE_READY;
  host_i2c2.CR1 = I2C_CR1_PE;
  master_sda_low = sda_low_after_init;
  if (scl_low_after_init) { external_scl_low = 1U; }
  return init_failure ? HAL_ERROR : HAL_OK;
}

HAL_StatusTypeDef HAL_I2C_DeInit(I2C_HandleTypeDef *handle)
{
  REQUIRE(handle == &hi2c2 && handle->Instance == I2C2);
  deinit_calls++;
  host_i2c2.CR1 = 0U;
  host_i2c2.SR1 = 0U;
  master_sda_low = 0U;
  HAL_I2C_MspDeInit(handle);
  handle->State = HAL_I2C_STATE_RESET;
  handle->ErrorCode = HAL_I2C_ERROR_NONE;
  return HAL_OK;
}

uint32_t HAL_I2C_GetError(I2C_HandleTypeDef *handle)
{
  REQUIRE(handle == &hi2c2);
  return handle->ErrorCode;
}

HAL_I2C_StateTypeDef HAL_I2C_GetState(I2C_HandleTypeDef *handle)
{
  REQUIRE(handle == &hi2c2);
  return handle->State;
}

static void setup(void)
{
  hi2c2.Instance = I2C2;
  hi2c2.State = HAL_I2C_STATE_READY;
  hi2c2.ErrorCode = HAL_I2C_WRONG_START;
  host_i2c2.CR1 = I2C_CR1_PE | I2C_CR1_START;
  host_i2c2.SR1 = 0x1234U;
  host_gpiob.ODR = 0U; /* Recovery must preload released values before GPIO mode. */
  i2c_clock = 1U;
  gpio_clock = 1U;
}

static void expect_success(uint32_t result, uint32_t pulses)
{
  REQUIRE(result == I2C2_RECOVERY_OK);
  REQUIRE(g_i2c2_recovery_result == result);
  REQUIRE(g_i2c2_init_status == HAL_OK);
  REQUIRE(g_i2c2_recovery_pulses == pulses);
  REQUIRE(init_calls >= 1U && reset_calls == init_calls);
  REQUIRE(pin_mode == GPIO_MODE_AF_OD);
  REQUIRE(hi2c2.State == HAL_I2C_STATE_READY);
  REQUIRE(HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_10) == GPIO_PIN_SET);
  REQUIRE(HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_11) == GPIO_PIN_SET);
  REQUIRE(stop_edges == init_calls);
  REQUIRE(scl_release_commands == pulses + init_calls);
}

static void expect_failure(uint32_t result, uint32_t expected, uint32_t pulses)
{
  REQUIRE(result == expected);
  REQUIRE(g_i2c2_recovery_result == expected);
  REQUIRE(g_i2c2_init_status != HAL_OK);
  REQUIRE(g_i2c2_recovery_pulses == pulses);
  REQUIRE(pin_mode == GPIO_MODE_OUTPUT_OD);
  REQUIRE((host_gpiob.ODR & BOTH_PINS) == BOTH_PINS);
  REQUIRE(i2c_clock == 0U);
  REQUIRE(master_sda_low == 0U);
  REQUIRE(deinit_calls >= 2U && gpio_release_calls >= 2U);
}

int main(int argc, char **argv)
{
  uint32_t result, initial_scl;
  I2C2_DiagTypeDef diag;
  if (argc != 2) { fprintf(stderr, "usage: i2c2_host scenario\n"); return 2; }
  scenario = argv[1];
  setup();
  if (strcmp(scenario, "diagnostic_snapshot") == 0)
  {
    master_sda_low = 1U;
    I2C2_Diagnostic(&diag);
    REQUIRE(diag.cr1 == (I2C_CR1_PE | I2C_CR1_START));
    REQUIRE(diag.sr1 == 0x1234U);
    REQUIRE(diag.error == HAL_I2C_WRONG_START);
    REQUIRE(diag.state == HAL_I2C_STATE_READY);
    REQUIRE(diag.scl == 1U && diag.sda == 0U);
    REQUIRE(init_calls == 0U && deinit_calls == 0U);
    REQUIRE(host_i2c2.CR1 == (I2C_CR1_PE | I2C_CR1_START));
    REQUIRE(host_i2c2.SR1 == 0x1234U);
  }
  else
  {
    if (strcmp(scenario, "mcu_holds_sda") == 0) { master_sda_low = 1U; }
    else if (strcmp(scenario, "slave_releases_1") == 0) { external_sda_low = 1U; release_after_pulses = 1U; }
    else if (strcmp(scenario, "slave_releases_5") == 0) { external_sda_low = 1U; release_after_pulses = 5U; }
    else if (strcmp(scenario, "slave_releases_9") == 0) { external_sda_low = 1U; release_after_pulses = 9U; }
    else if (strcmp(scenario, "sda_stuck") == 0) { external_sda_low = 1U; }
    else if (strcmp(scenario, "scl_stuck") == 0) { external_scl_low = 1U; }
    else if (strcmp(scenario, "clock_stretch") == 0)
    {
      external_sda_low = 1U; release_after_pulses = 3U; stretch_ms = 3U;
    }
    else if (strcmp(scenario, "clock_stretch_timeout") == 0)
    {
      external_sda_low = 1U; release_after_pulses = 3U; stretch_ms = 100U;
    }
    else if (strcmp(scenario, "init_failure") == 0) { init_failure = 1U; }
    else if (strcmp(scenario, "af_sda_low") == 0) { sda_low_after_init = 1U; }
    else if (strcmp(scenario, "af_scl_low") == 0) { scl_low_after_init = 1U; }
    else if (strcmp(scenario, "stop_scl_stuck") == 0) { fail_stop_scl = 1U; }
    else if (strcmp(scenario, "stop_sda_stuck") == 0) { fail_stop_sda = 1U; }
    else if (strcmp(scenario, "tick_wrap") == 0)
    {
      now_ms = 0xFFFFFFFBU;
      external_sda_low = 1U; release_after_pulses = 3U; stretch_ms = 3U;
    }
    else { REQUIRE(strcmp(scenario, "already_idle") == 0 || strcmp(scenario, "repeat_recovery") == 0); }

    initial_scl = external_scl_low ? 0U : 1U;
    result = I2C2_BusRecover();
    REQUIRE(g_i2c2_recovery_count == 1U);
    REQUIRE(g_i2c2_recovery_pulses <= 9U);
    REQUIRE(g_i2c2_release_scl == initial_scl);
    if (strcmp(scenario, "sda_stuck") == 0)
    {
      expect_failure(result, I2C2_RECOVERY_SDA_LOW, 9U);
      REQUIRE(init_calls == 0U && reset_calls == 0U && stop_edges == 0U);
      REQUIRE(scl_release_commands == 9U);
    }
    else if (strcmp(scenario, "scl_stuck") == 0)
    {
      expect_failure(result, I2C2_RECOVERY_SCL_LOW, 0U);
      REQUIRE(init_calls == 0U && reset_calls == 0U && stop_edges == 0U);
      REQUIRE(scl_release_commands == 0U);
    }
    else if (strcmp(scenario, "clock_stretch_timeout") == 0)
    {
      expect_failure(result, I2C2_RECOVERY_SCL_LOW, 1U);
      REQUIRE(init_calls == 0U && reset_calls == 0U && stop_edges == 0U);
    }
    else if (strcmp(scenario, "init_failure") == 0)
    {
      expect_failure(result, I2C2_RECOVERY_INIT_FAILED, 0U);
      REQUIRE(init_calls == 1U && reset_calls == 1U && stop_edges == 1U);
    }
    else if (strcmp(scenario, "stop_scl_stuck") == 0)
    {
      expect_failure(result, I2C2_RECOVERY_SCL_LOW, 0U);
      REQUIRE(init_calls == 0U && reset_calls == 0U && stop_edges == 0U);
    }
    else if (strcmp(scenario, "stop_sda_stuck") == 0)
    {
      expect_failure(result, I2C2_RECOVERY_SDA_LOW, 0U);
      REQUIRE(init_calls == 0U && reset_calls == 0U && stop_edges == 0U);
    }
    else if (strcmp(scenario, "af_scl_low") == 0)
    {
      expect_failure(result, I2C2_RECOVERY_IDLE_FAILED, 0U);
      REQUIRE(init_calls == 1U && reset_calls == 1U && stop_edges == 1U);
    }
    else if (strcmp(scenario, "af_sda_low") == 0)
    {
      expect_failure(result, I2C2_RECOVERY_IDLE_FAILED, 0U);
      REQUIRE(init_calls == 1U && reset_calls == 1U && stop_edges == 1U);
      REQUIRE(sda_level() == 1U); /* Cleanup releases the MCU again after failed AF. */
    }
    else
    {
      uint32_t pulses = release_after_pulses;
      expect_success(result, pulses);
      REQUIRE(g_i2c2_release_sda == (release_after_pulses ? 0U : 1U));
      if (strcmp(scenario, "repeat_recovery") == 0)
      {
        master_sda_low = 1U;
        result = I2C2_BusRecover();
        REQUIRE(g_i2c2_recovery_count == 2U);
        expect_success(result, 0U);
      }
    }
  }
  printf("PASS %s: pulses=%lu stops=%lu init=%lu deinit=%lu elapsed=%lums\n", scenario,
         (unsigned long)g_i2c2_recovery_pulses, (unsigned long)stop_edges,
         (unsigned long)init_calls, (unsigned long)deinit_calls, (unsigned long)delay_total_ms);
  return 0;
}

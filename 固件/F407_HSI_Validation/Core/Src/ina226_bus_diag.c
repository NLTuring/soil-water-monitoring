/* Read-only R2 diagnosis. Main loop only; USART/SysTick interrupts stay enabled.
 * Do not run INA226_Test_Poll concurrently: the two modes own the same pins. */
#include "ina226_bus_diag.h"
#include "ina226_test.h"
#include "i2c.h"
#include "i2c2_gpio_diag.h"
#include "usart1_test.h"
#include <stdio.h>

volatile uint32_t g_busdiag_hw_called, g_busdiag_hw_status;
volatile uint32_t g_busdiag_hw_error, g_busdiag_hw_cr1, g_busdiag_hw_sr1;
volatile uint32_t g_busdiag_mid_status, g_busdiag_did_status;
volatile uint32_t g_busdiag_mid, g_busdiag_did;
volatile uint32_t g_busdiag_rounds, g_busdiag_pass_count;

static uint32_t phase, last_ms, wait_ms;

static void Hardware_Probe(void)
{
  char line[192];
  I2C2_DiagTypeDef diag;
  uint32_t recovery;
  snprintf(line, sizeof(line),
           "[I2C2] HW CFG CR2=0x%lX CCR=0x%lX TRISE=0x%lX EN=%lu RST=%lu\r\n",
           (unsigned long)hi2c2.Instance->CR2,
           (unsigned long)hi2c2.Instance->CCR,
           (unsigned long)hi2c2.Instance->TRISE,
           (unsigned long)((RCC->APB1ENR >> 22) & 1U),
           (unsigned long)((RCC->APB1RSTR >> 22) & 1U));
  USART1_Log(line);
  snprintf(line, sizeof(line),
           "[I2C2] PB10 mode=%lu od=%lu pull=%lu af=%lu; PB11 mode=%lu od=%lu pull=%lu af=%lu\r\n",
           (unsigned long)((GPIOB->MODER >> 20) & 3U),
           (unsigned long)((GPIOB->OTYPER >> 10) & 1U),
           (unsigned long)((GPIOB->PUPDR >> 20) & 3U),
           (unsigned long)((GPIOB->AFR[1] >> 8) & 15U),
           (unsigned long)((GPIOB->MODER >> 22) & 3U),
           (unsigned long)((GPIOB->OTYPER >> 11) & 1U),
           (unsigned long)((GPIOB->PUPDR >> 22) & 3U),
           (unsigned long)((GPIOB->AFR[1] >> 12) & 15U));
  USART1_Log(line);
  I2C2_Diagnostic(&diag);
  snprintf(line, sizeof(line), "[I2C2] PRE SCL=%lu SDA=%lu CR1=0x%lX SR1=0x%lX\r\n",
           (unsigned long)diag.scl, (unsigned long)diag.sda,
           (unsigned long)diag.cr1, (unsigned long)diag.sr1);
  USART1_Log(line);

  /* One address-only transaction: no register pointer or repeated START.
   * Only HAL_OK proves address ACK. Some HAL NACK paths leave ErrorCode=0. */
  g_busdiag_hw_status = g_i2c2_init_status;
  if (g_i2c2_init_status == HAL_OK)
  {
    g_busdiag_hw_called = 1U;
    g_busdiag_hw_status = (uint32_t)HAL_I2C_IsDeviceReady(
        &hi2c2, INA226_ADDRESS_7BIT << 1, 1U, 15U);
  }
  I2C2_Diagnostic(&diag);
  /* Preserve the original probe evidence before deinit/reset clears it. */
  g_busdiag_hw_error = diag.error;
  g_busdiag_hw_cr1 = diag.cr1;
  g_busdiag_hw_sr1 = diag.sr1;
  snprintf(line, sizeof(line),
           "[I2C2] PROBE called=%lu status=%lu error=0x%lX CR1=0x%lX SR1=0x%lX state=0x%lX SCL=%lu SDA=%lu\r\n",
           (unsigned long)g_busdiag_hw_called, (unsigned long)g_busdiag_hw_status,
           (unsigned long)g_busdiag_hw_error, (unsigned long)g_busdiag_hw_cr1,
           (unsigned long)g_busdiag_hw_sr1, (unsigned long)diag.state,
           (unsigned long)diag.scl, (unsigned long)diag.sda);
  USART1_Log(line);
  if (g_busdiag_hw_status != HAL_OK)
  {
    recovery = I2C2_BusRecover();
    I2C2_Diagnostic(&diag);
    snprintf(line, sizeof(line),
             "[I2C2] RECOVER result=%lu release=%lu/%lu pulses=%lu end=%lu/%lu n=%lu\r\n",
             (unsigned long)recovery,
             (unsigned long)g_i2c2_release_scl, (unsigned long)g_i2c2_release_sda,
             (unsigned long)g_i2c2_recovery_pulses,
             (unsigned long)diag.scl, (unsigned long)diag.sda,
             (unsigned long)g_i2c2_recovery_count);
    USART1_Log(line);
  }
}

static uint32_t GPIO_Read(uint8_t reg, uint16_t *value)
{
  I2C2_SoftDiagTypeDef diag;
  uint32_t status;
  char line[192];
  status = I2C2_GPIO_ReadID(reg, value, &diag);
  snprintf(line, sizeof(line),
           "[I2C2] GPIO reg=0x%02X status=%lu stage=%lu ack=0x%lX bit=%lu SCL=%lu SDA=%lu value=0x%04X end=%lu/%lu\r\n",
           (unsigned int)reg, (unsigned long)status,
           (unsigned long)diag.stage, (unsigned long)diag.ack_mask,
           (unsigned long)diag.bit, (unsigned long)diag.scl,
           (unsigned long)diag.sda, (unsigned int)*value,
           (unsigned long)HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_10),
           (unsigned long)HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_11));
  USART1_Log(line);
  return status;
}

void INA226_BusDiag_Init(void)
{
  g_ina_ready = 0U;
  g_ina_valid = 0U;
  g_busdiag_hw_called = 0U;
  g_busdiag_hw_status = HAL_ERROR;
  g_busdiag_hw_error = 0U;
  g_busdiag_hw_cr1 = 0U;
  g_busdiag_hw_sr1 = 0U;
  g_busdiag_mid_status = I2C2_GPIO_BAD_ARG;
  g_busdiag_did_status = I2C2_GPIO_BAD_ARG;
  g_busdiag_mid = 0U;
  g_busdiag_did = 0U;
  g_busdiag_rounds = 0U;
  g_busdiag_pass_count = 0U;
  phase = 0U;
  last_ms = HAL_GetTick();
  wait_ms = 200U; /* Let baseboard 3.3 V and U29 EN settle before the probe. */
  USART1_Log("[I2C2] DIAG R2: one HW address probe, then GPIO OD ID reads\r\n");
  USART1_Log("[INA226] DIAGNOSTIC ONLY: FE/FF reads; no voltage/current samples\r\n");
}

void INA226_BusDiag_Poll(uint32_t now_ms)
{
  uint16_t value = 0U;
  uint32_t pass;
  char line[160];
  if ((uint32_t)(now_ms - last_ms) < wait_ms) { return; }
  /* Identity-only success must never become a valid measurement. */
  g_ina_ready = 0U;
  g_ina_valid = 0U;
  if (phase == 0U)
  {
    Hardware_Probe();
    phase = 1U;
    wait_ms = 50U; /* Yield main to drain the USART queue before GPIO reads. */
  }
  else if (phase == 1U)
  {
    g_busdiag_mid_status = GPIO_Read(0xFEU, &value);
    g_busdiag_mid = value;
    g_ina_manufacturer_id = value;
    /* Clear the previous round's DID until this round actually reads it. */
    g_busdiag_did = 0U;
    g_ina_die_id = 0U;
    g_busdiag_did_status = I2C2_GPIO_BAD_ARG;
    phase = 2U;
    wait_ms = 50U;
  }
  else
  {
    g_busdiag_did_status = GPIO_Read(0xFFU, &value);
    g_busdiag_did = value;
    g_ina_die_id = value;
    pass = ((g_busdiag_mid_status == I2C2_GPIO_OK) &&
            (g_busdiag_did_status == I2C2_GPIO_OK) &&
            (g_busdiag_mid == 0x5449U) &&
            ((g_busdiag_did & 0xFFF0U) == 0x2260U)) ? 1U : 0U;
    g_busdiag_rounds++;
    g_busdiag_pass_count += pass;
    snprintf(line, sizeof(line),
             "[INA226] GPIO_ID %s MID=0x%04lX DID=0x%04lX rounds=%lu passes=%lu; samples disabled\r\n",
             pass ? "PASS" : "FAIL", (unsigned long)g_busdiag_mid,
             (unsigned long)g_busdiag_did, (unsigned long)g_busdiag_rounds,
             (unsigned long)g_busdiag_pass_count);
    USART1_Log(line);
    phase = 1U;
    wait_ms = 2000U;
  }
  /* Time the next action from completion, including any bounded GPIO waits. */
  last_ms = HAL_GetTick();
}

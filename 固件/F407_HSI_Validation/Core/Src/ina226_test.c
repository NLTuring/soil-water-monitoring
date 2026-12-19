/* TI INA226 Rev C: register MSB first; VBUS=1.25 mV/LSB,
 * VSHUNT=2.5 uV/LSB, current=100 uA/LSB, power=2.5 mW/LSB.
 * Triggered conversions keep all four measurements from the same sample.
 * This validation uses short, bounded polling I2C transfers in main only. */
#include "ina226_test.h"
#include "i2c.h"
#include "usart1_test.h"
#include <stdio.h>

#define REG_CONFIG        0x00U
#define REG_SHUNT         0x01U
#define REG_BUS           0x02U
#define REG_POWER         0x03U
#define REG_CURRENT       0x04U
#define REG_CAL           0x05U
#define REG_MASK          0x06U
#define REG_MANUFACTURER  0xFEU
#define REG_DIE           0xFFU
/* AVG=16, VBUSCT=1.1ms, VSHCT=1.1ms, mode=3 (both, triggered). */
#define CONFIG_TRIGGER    0x4523U
#define CONFIG_IDLE       0x4520U
#define I2C_TIMEOUT_MS    15U
#define RETRY_MS          2000U
#define SAMPLE_MS         1000U
#define CONVERSION_MS     250U

volatile uint32_t g_ina_ready, g_ina_valid, g_ina_sample_count;
volatile uint32_t g_ina_error_count, g_ina_last_status, g_ina_i2c_error;
volatile uint32_t g_ina_stage, g_ina_last_reg, g_ina_address = INA226_ADDRESS_7BIT;
volatile uint32_t g_ina_manufacturer_id, g_ina_die_id;
volatile uint32_t g_ina_config, g_ina_calibration, g_ina_mask;
volatile uint32_t g_ina_bus_mV, g_ina_power_uW, g_ina_math_overflow;
volatile int32_t g_ina_shunt_nV, g_ina_current_uA, g_ina_shunt_current_uA;
volatile uint32_t g_ina_sample_ms, g_ina_scl_level, g_ina_sda_level;

static uint32_t last_action_ms;
static uint32_t wait_ms;
static uint32_t conversion_start_ms;
static uint32_t waiting_conversion;

static void Lines_Read(void)
{
  g_ina_scl_level = (uint32_t)HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_10);
  g_ina_sda_level = (uint32_t)HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_11);
}

static HAL_StatusTypeDef Read16(uint8_t reg, uint16_t *value)
{
  uint8_t data[2];
  HAL_StatusTypeDef status;
  g_ina_last_reg = reg;
  status = HAL_I2C_Mem_Read(&hi2c2, INA226_ADDRESS_7BIT << 1,
                          reg, I2C_MEMADD_SIZE_8BIT, data, 2U, I2C_TIMEOUT_MS);
  if (status == HAL_OK)
  {
    *value = ((uint16_t)data[0] << 8) | data[1];
  }
  return status;
}

static HAL_StatusTypeDef Write16(uint8_t reg, uint16_t value)
{
  uint8_t data[2];
  g_ina_last_reg = reg;
  data[0] = (uint8_t)(value >> 8);
  data[1] = (uint8_t)value;
  return HAL_I2C_Mem_Write(&hi2c2, INA226_ADDRESS_7BIT << 1,
                           reg, I2C_MEMADD_SIZE_8BIT, data, 2U, I2C_TIMEOUT_MS);
}

static void Failed(HAL_StatusTypeDef status)
{
  char line[196];
  I2C2_DiagTypeDef diag;
  uint32_t recovery;
  I2C2_Diagnostic(&diag);
  g_ina_valid = 0U;
  g_ina_ready = 0U;
  waiting_conversion = 0U;
  g_ina_error_count++;
  g_ina_last_status = (uint32_t)status;
  g_ina_i2c_error = HAL_I2C_GetError(&hi2c2);
  Lines_Read();
  snprintf(line, sizeof(line),
           "[INA226] FAIL stage=%lu reg=0x%02lX status=%lu i2c=0x%lX SCL=%lu SDA=%lu errors=%lu; retry 2s\r\n",
           (unsigned long)g_ina_stage, (unsigned long)g_ina_last_reg,
           (unsigned long)g_ina_last_status, (unsigned long)g_ina_i2c_error,
           (unsigned long)g_ina_scl_level, (unsigned long)g_ina_sda_level,
           (unsigned long)g_ina_error_count);
  USART1_Log(line);
  snprintf(line, sizeof(line), "[I2C2] FAIL CR1=0x%lX SR1=0x%lX state=0x%lX\r\n",
           (unsigned long)diag.cr1, (unsigned long)diag.sr1, (unsigned long)diag.state);
  USART1_Log(line);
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
  last_action_ms = HAL_GetTick();
  wait_ms = RETRY_MS;
}

static HAL_StatusTypeDef Configure(void)
{
  HAL_StatusTypeDef status;
  uint16_t value;
  char line[160];
  I2C2_DiagTypeDef diag;
  g_ina_stage = 1U;
  I2C2_Diagnostic(&diag);
  snprintf(line, sizeof(line), "[I2C2] PRE SCL=%lu SDA=%lu CR1=0x%lX SR1=0x%lX\r\n",
           (unsigned long)diag.scl, (unsigned long)diag.sda,
           (unsigned long)diag.cr1, (unsigned long)diag.sr1);
  USART1_Log(line);
  if (g_i2c2_init_status != HAL_OK)
  {
    /* A failed recovery leaves GPIO released. Failed() retries recovery in 2s;
     * do not reconnect the peripheral to an externally held-low bus here. */
    return (HAL_StatusTypeDef)g_i2c2_init_status;
  }
  status = Read16(REG_MANUFACTURER, &value);
  if (status != HAL_OK) { return status; }
  g_ina_manufacturer_id = value;
  g_ina_stage = 2U;
  if (value != 0x5449U) { return HAL_ERROR; }
  status = Read16(REG_DIE, &value);
  if (status != HAL_OK) { return status; }
  g_ina_die_id = value;
  if ((value & 0xFFF0U) != 0x2260U) { return HAL_ERROR; }

  g_ina_stage = 3U;
  status = Write16(REG_CONFIG, CONFIG_IDLE);
  if (status != HAL_OK) { return status; }
  status = Write16(REG_CAL, INA226_CALIBRATION);
  if (status != HAL_OK) { return status; }
  status = Write16(REG_MASK, 0U); /* No ALERT output/threshold test in this build. */
  if (status != HAL_OK) { return status; }
  g_ina_stage = 4U;
  status = Read16(REG_CONFIG, &value);
  if (status != HAL_OK) { return status; }
  g_ina_config = value;
  if (value != CONFIG_IDLE) { return HAL_ERROR; }
  status = Read16(REG_CAL, &value);
  if (status != HAL_OK) { return status; }
  g_ina_calibration = value;
  if (value != INA226_CALIBRATION) { return HAL_ERROR; }
  g_ina_ready = 1U;
  g_ina_last_status = HAL_OK;
  g_ina_i2c_error = 0U;
  snprintf(line, sizeof(line),
           "[INA226] ID OK addr=0x40 MID=0x%04lX DID=0x%04lX CAL=%lu R=15mOhm AVG=16\r\n",
           (unsigned long)g_ina_manufacturer_id, (unsigned long)g_ina_die_id,
           (unsigned long)g_ina_calibration);
  USART1_Log(line);
  return HAL_OK;
}

static HAL_StatusTypeDef Sample_Read(uint32_t now_ms)
{
  uint16_t shunt, bus, current, power, calibration;
  int32_t signed_shunt;
  int32_t signed_current;
  uint32_t magnitude;
  char line[192];
  HAL_StatusTypeDef status;
  g_ina_stage = 7U;
  status = Read16(REG_SHUNT, &shunt);
  if (status != HAL_OK) { return status; }
  status = Read16(REG_BUS, &bus);
  if (status != HAL_OK) { return status; }
  status = Read16(REG_CURRENT, &current);
  if (status != HAL_OK) { return status; }
  status = Read16(REG_POWER, &power);
  if (status != HAL_OK) { return status; }
  status = Read16(REG_CAL, &calibration);
  if (status != HAL_OK) { return status; }
  /* Detect sensor reset: old/nonzero current/power must not appear valid. */
  g_ina_calibration = calibration;
  if (calibration != INA226_CALIBRATION) { return HAL_ERROR; }

  signed_shunt = (shunt & 0x8000U) ? (int32_t)shunt - 65536 : (int32_t)shunt;
  signed_current = (current & 0x8000U) ? (int32_t)current - 65536 : (int32_t)current;
  g_ina_shunt_nV = signed_shunt * 2500;
  g_ina_bus_mV = (uint32_t)bus * 5U / 4U;
  g_ina_current_uA = signed_current * (int32_t)INA226_CURRENT_LSB_UA;
  g_ina_shunt_current_uA = (int32_t)((int64_t)signed_shunt * 2500000 / INA226_SHUNT_MICROOHMS);
  g_ina_power_uW = (uint32_t)power * 2500U;
  g_ina_math_overflow = ((g_ina_mask & 0x0004U) != 0U) ? 1U : 0U;
  g_ina_sample_ms = now_ms;
  g_ina_sample_count++;
  g_ina_valid = (g_ina_math_overflow == 0U) ? 1U : 0U;
  g_ina_last_status = HAL_OK;
  g_ina_i2c_error = 0U;
  g_ina_stage = 8U;
  magnitude = (g_ina_current_uA < 0) ? (uint32_t)(-g_ina_current_uA) : (uint32_t)g_ina_current_uA;
  snprintf(line, sizeof(line),
           "[INA226] V=%lu.%03luV I=%s%lu.%01lumA P=%lu.%03luW Vsh=%ldnV valid=%lu OVF=%lu n=%lu\r\n",
           (unsigned long)(g_ina_bus_mV / 1000U), (unsigned long)(g_ina_bus_mV % 1000U),
           (g_ina_current_uA < 0) ? "-" : "", (unsigned long)(magnitude / 1000U),
           (unsigned long)((magnitude % 1000U) / 100U),
           (unsigned long)(g_ina_power_uW / 1000000U),
           (unsigned long)((g_ina_power_uW % 1000000U) / 1000U),
           (long)g_ina_shunt_nV, (unsigned long)g_ina_valid,
           (unsigned long)g_ina_math_overflow, (unsigned long)g_ina_sample_count);
  USART1_Log(line);
  return HAL_OK;
}

void INA226_Test_Init(void)
{
  g_ina_ready = 0U;
  g_ina_valid = 0U;
  waiting_conversion = 0U;
  last_action_ms = HAL_GetTick();
  wait_ms = 200U; /* Allow the baseboard 3.3V rail and U29 EN RC to settle. */
  USART1_Log("[INA226] I2C2 PB10=SCL PB11=SDA 100kHz; board main power required\r\n");
  USART1_Log("[I2C2] DIAG R4: INA226 ID + triggered V/I/P sampling\r\n");
  USART1_Log("[I2C2] Bounded OD bus recovery enabled; release/end=SCL/SDA\r\n");
}

void INA226_Test_Poll(uint32_t now_ms)
{
  uint16_t mask;
  HAL_StatusTypeDef status;
  if ((uint32_t)(now_ms - last_action_ms) < wait_ms) { return; }
  if (g_ina_ready == 0U)
  {
    status = Configure();
    if (status != HAL_OK) { Failed(status); return; }
  }
  if (waiting_conversion == 0U)
  {
    g_ina_stage = 5U;
    g_ina_valid = 0U;
    status = Write16(REG_CONFIG, CONFIG_TRIGGER);
    if (status != HAL_OK) { Failed(status); return; }
    g_ina_config = CONFIG_TRIGGER;
    conversion_start_ms = HAL_GetTick();
    waiting_conversion = 1U;
    last_action_ms = conversion_start_ms;
    wait_ms = 40U;
    return;
  }
  g_ina_stage = 6U;
  status = Read16(REG_MASK, &mask);
  if (status != HAL_OK) { Failed(status); return; }
  g_ina_mask = mask;
  if ((mask & 0x0008U) == 0U)
  {
    if ((uint32_t)(HAL_GetTick() - conversion_start_ms) >= CONVERSION_MS)
    { Failed(HAL_TIMEOUT); return; }
    last_action_ms = HAL_GetTick();
    wait_ms = 5U;
    return;
  }
  status = Sample_Read(HAL_GetTick());
  if (status != HAL_OK) { Failed(status); return; }
  waiting_conversion = 0U;
  last_action_ms = conversion_start_ms;
  wait_ms = SAMPLE_MS;
}

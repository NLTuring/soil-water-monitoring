/* Executes the actual Core/Src/ina226_test.c against a deterministic I2C device.
 * One scenario per process resets production static state without test hooks. */
#include "hal_host_stub.h"
#include "ina226_test.h"
#include "i2c.h"
#include "usart1_test.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

I2C_HandleTypeDef hi2c2;
GPIO_TypeDef host_gpiob;
volatile uint32_t g_i2c2_init_status = HAL_OK;
volatile uint32_t g_i2c2_recovery_count, g_i2c2_recovery_pulses;
volatile uint32_t g_i2c2_release_scl, g_i2c2_release_sda;
volatile uint32_t g_i2c2_recovery_result;

typedef struct { char kind; uint16_t reg, value; } Event;
static uint16_t registers[256];
static Event events[256];
static unsigned event_count, init_count, sample_lines;
static uint32_t fake_tick, mock_i2c_error;
static uint32_t mock_cr1, mock_sr1, mock_state;
static uint32_t recovery_result = I2C2_RECOVERY_OK;
static uint32_t recovery_duration_ms, recovery_pulses;
static uint32_t recovery_release_scl = 1U, recovery_release_sda = 1U;
static GPIO_PinState recovery_end_scl = GPIO_PIN_SET, recovery_end_sda = GPIO_PIN_SET;
static unsigned diagnostic_count;
static size_t recovery_log_offset;
static GPIO_PinState scl = GPIO_PIN_SET, sda = GPIO_PIN_SET;
static int offline, fail_read_reg = -1, config_mismatch;
static HAL_StatusTypeDef failure_status = HAL_ERROR;
static char serial_log[16384];
static const char *scenario;

static void check(int passed, const char *expression, int line)
{
  unsigned index;
  if (passed) { return; }
  fprintf(stderr, "FAIL %s line %d: %s\n", scenario, line, expression);
  for (index = 0; index < event_count; ++index)
  {
    fprintf(stderr, "%c reg=%02X value=%04X\n", events[index].kind,
            events[index].reg, events[index].value);
  }
  fprintf(stderr, "SERIAL:\n%s", serial_log);
  exit(1);
}
#define CHECK(expression) check((expression) ? 1 : 0, #expression, __LINE__)

static void record(char kind, uint16_t reg, uint16_t value)
{
  CHECK(event_count < sizeof(events) / sizeof(events[0]));
  events[event_count].kind = kind;
  events[event_count].reg = reg;
  events[event_count].value = value;
  ++event_count;
}

static void transfer_contract(I2C_HandleTypeDef *handle, uint16_t address,
    uint16_t reg, uint16_t reg_size, uint8_t *data,
    uint16_t size, uint32_t timeout_ms)
{
  CHECK(handle == &hi2c2);
  CHECK(g_i2c2_init_status == HAL_OK); /* A failed recovery must block transfers. */
  CHECK(address == 0x80U); /* HAL takes the shifted address. */
  CHECK(reg < 256U);
  CHECK(reg_size == I2C_MEMADD_SIZE_8BIT);
  CHECK(data != NULL);
  CHECK(size == 2U);
  CHECK(timeout_ms == 15U);
}

uint32_t HAL_GetTick(void) { return fake_tick; }
uint32_t HAL_I2C_GetError(I2C_HandleTypeDef *handle)
{
  CHECK(handle == &hi2c2);
  return mock_i2c_error;
}
GPIO_PinState HAL_GPIO_ReadPin(GPIO_TypeDef *port, uint16_t pin)
{
  CHECK(port == GPIOB);
  CHECK(pin == GPIO_PIN_10 || pin == GPIO_PIN_11);
  return pin == GPIO_PIN_10 ? scl : sda;
}
void MX_I2C2_Init(void)
{
  ++init_count;
  g_i2c2_init_status = HAL_OK;
  mock_i2c_error = 0U;
}

void I2C2_Diagnostic(I2C2_DiagTypeDef *diag)
{
  CHECK(diag != NULL);
  ++diagnostic_count;
  diag->cr1 = mock_cr1;
  diag->sr1 = mock_sr1;
  diag->error = mock_i2c_error;
  diag->state = mock_state;
  diag->scl = (uint32_t)scl;
  diag->sda = (uint32_t)sda;
}

uint32_t I2C2_BusRecover(void)
{
  /* This is a configurable API stub, not a GPIO recovery implementation.
   * DeInit/reinit really clear the HAL error: exercise preservation above it. */
  ++g_i2c2_recovery_count;
  recovery_log_offset = strlen(serial_log);
  g_i2c2_release_scl = recovery_release_scl;
  g_i2c2_release_sda = recovery_release_sda;
  g_i2c2_recovery_pulses = recovery_pulses;
  mock_i2c_error = 0U;
  mock_cr1 = mock_sr1 = mock_state = 0U;
  fake_tick += recovery_duration_ms;
  if (recovery_result == I2C2_RECOVERY_OK ||
      recovery_result == I2C2_RECOVERY_INIT_FAILED ||
      recovery_result == I2C2_RECOVERY_IDLE_FAILED)
  {
    MX_I2C2_Init();
  }
  g_i2c2_init_status = recovery_result == I2C2_RECOVERY_OK ? HAL_OK : HAL_ERROR;
  scl = recovery_end_scl;
  sda = recovery_end_sda;
  g_i2c2_recovery_result = recovery_result;
  return recovery_result;
}

HAL_StatusTypeDef HAL_I2C_Mem_Read(I2C_HandleTypeDef *handle,
    uint16_t address, uint16_t reg, uint16_t reg_size,
    uint8_t *data, uint16_t size, uint32_t timeout_ms)
{
  uint16_t value;
  transfer_contract(handle, address, reg, reg_size, data, size, timeout_ms);
  value = registers[reg];
  if (reg == 0U && config_mismatch) { value ^= 0x0100U; }
  record('R', reg, value);
  if (offline || (int)reg == fail_read_reg) { return failure_status; }
  data[0] = (uint8_t)(value >> 8);
  data[1] = (uint8_t)value;
  return HAL_OK;
}

HAL_StatusTypeDef HAL_I2C_Mem_Write(I2C_HandleTypeDef *handle,
    uint16_t address, uint16_t reg, uint16_t reg_size,
    uint8_t *data, uint16_t size, uint32_t timeout_ms)
{
  uint16_t value;
  transfer_contract(handle, address, reg, reg_size, data, size, timeout_ms);
  value = (uint16_t)(((uint16_t)data[0] << 8) | data[1]);
  record('W', reg, value);
  if (offline) { return failure_status; }
  registers[reg] = value;
  if (reg == 0U && value == 0x4523U)
  {
    registers[6] = (uint16_t)(registers[6] & 0xFFF7U); /* A new trigger clears CVRF. */
  }
  return HAL_OK;
}

HAL_StatusTypeDef USART1_Log(const char *text)
{
  size_t used = strlen(serial_log), length = strlen(text);
  CHECK(used + length < sizeof(serial_log));
  memcpy(serial_log + used, text, length + 1U);
  if (strstr(text, "[INA226] V=") != NULL) { ++sample_lines; }
  return HAL_OK;
}

static void prepare(void)
{
  registers[0xFE] = 0x5449U;
  registers[0xFF] = 0x2261U; /* Accept documented die revision bits. */
  registers[1] = 450U;
  registers[2] = 9600U;
  registers[3] = 360U;
  registers[4] = 750U;
}

static void poll_at(uint32_t milliseconds)
{
  fake_tick = milliseconds;
  INA226_Test_Poll(milliseconds);
}

static void expect_event(unsigned index, char kind, uint16_t reg, uint16_t value)
{
  CHECK(index < event_count);
  CHECK(events[index].kind == kind);
  CHECK(events[index].reg == reg);
  CHECK(events[index].value == value);
}

static void configured_triggered(void)
{
  prepare();
  INA226_Test_Init();
  poll_at(200U);
  CHECK(g_ina_ready == 1U);
  CHECK(g_ina_valid == 0U);
  CHECK(g_ina_error_count == 0U);
  CHECK(g_ina_stage == 5U);
  CHECK(g_ina_manufacturer_id == 0x5449U);
  CHECK(g_ina_die_id == 0x2261U);
  CHECK(g_ina_calibration == 3413U);
  CHECK(event_count == 8U);
  expect_event(0, 'R', 0xFE, 0x5449);
  expect_event(1, 'R', 0xFF, 0x2261);
  expect_event(2, 'W', 0x00, 0x4520);
  expect_event(3, 'W', 0x05, 3413);
  expect_event(4, 'W', 0x06, 0);
  expect_event(5, 'R', 0x00, 0x4520);
  expect_event(6, 'R', 0x05, 3413);
  expect_event(7, 'W', 0x00, 0x4523);
}

static void complete_at(uint32_t milliseconds, uint16_t mask)
{
  registers[6] = mask;
  poll_at(milliseconds);
}

static void expect_positive_sample(void)
{
  CHECK(g_ina_bus_mV == 12000U);
  CHECK(g_ina_shunt_nV == 1125000);
  CHECK(g_ina_current_uA == 75000);
  CHECK(g_ina_shunt_current_uA == 75000);
  CHECK(g_ina_power_uW == 900000U);
  CHECK(g_ina_ready == 1U && g_ina_valid == 1U);
  CHECK(g_ina_sample_count == 1U);
  CHECK(sample_lines == 1U);
  CHECK(strstr(serial_log, "V=12.000V I=75.0mA P=0.900W") != NULL);
}

static void startup_delay(void)
{
  prepare();
  fake_tick = 1000U;
  INA226_Test_Init();
  poll_at(1000U);
  poll_at(1199U);
  CHECK(event_count == 0U && init_count == 0U);
  CHECK(g_ina_ready == 0U && g_ina_valid == 0U);
  CHECK(sample_lines == 0U);
  poll_at(1200U);
  CHECK(event_count == 8U && g_ina_ready == 1U);
}

static void conversion_wait(void)
{
  unsigned before;
  configured_triggered();
  before = event_count;
  poll_at(239U);
  CHECK(event_count == before);
  poll_at(240U);
  CHECK(event_count == before + 1U);
  CHECK(events[before].reg == 6U);
  CHECK(sample_lines == 0U && g_ina_sample_count == 0U && g_ina_valid == 0U);
  poll_at(244U);
  CHECK(event_count == before + 1U);
  poll_at(245U);
  CHECK(event_count == before + 2U);
  CHECK(sample_lines == 0U && g_ina_sample_count == 0U && g_ina_error_count == 0U);
  complete_at(250U, 0x0008U);
  expect_positive_sample();
  CHECK(g_ina_sample_ms == 250U);
}

static void positive_sample(void)
{
  configured_triggered();
  complete_at(240U, 0x0008U);
  expect_positive_sample();
  CHECK(g_ina_stage == 8U && g_ina_sample_ms == 240U);
}

static void negative_sample(void)
{
  configured_triggered();
  registers[1] = (uint16_t)-450;
  registers[4] = (uint16_t)-750;
  complete_at(240U, 0x0008U);
  CHECK(g_ina_valid == 1U);
  CHECK(g_ina_shunt_nV == -1125000);
  CHECK(g_ina_current_uA == -75000);
  CHECK(g_ina_shunt_current_uA == -75000);
  CHECK(g_ina_power_uW == 900000U); /* Power register is unsigned. */
  CHECK(strstr(serial_log, "I=-75.0mA") != NULL);
}

static void overflow_sample(void)
{
  configured_triggered();
  complete_at(240U, 0x000CU);
  CHECK(g_ina_ready == 1U && g_ina_valid == 0U);
  CHECK(g_ina_math_overflow == 1U);
  CHECK(g_ina_sample_count == 1U && sample_lines == 1U);
  CHECK(g_ina_error_count == 0U);
  CHECK(strstr(serial_log, "valid=0 OVF=1") != NULL);
}

static void disconnect_recovery(void)
{
  unsigned before;
  configured_triggered();
  complete_at(240U, 0x0008U);
  expect_positive_sample();
  poll_at(1200U); /* A new pending sample invalidates the previous sample. */
  CHECK(g_ina_valid == 0U);
  offline = 1;
  mock_i2c_error = 4U;
  scl = GPIO_PIN_SET;
  sda = GPIO_PIN_RESET;
  poll_at(1240U);
  CHECK(g_ina_ready == 0U && g_ina_valid == 0U);
  CHECK(g_ina_error_count == 1U && g_ina_last_status == HAL_ERROR);
  CHECK(g_ina_i2c_error == 4U && g_ina_last_reg == 6U && g_ina_stage == 6U);
  CHECK(g_ina_scl_level == 1U && g_ina_sda_level == 0U); /* Original failure levels. */
  CHECK(strstr(serial_log, "i2c=0x4 SCL=1 SDA=0") != NULL); /* Original levels retained in FAIL. */
  CHECK(g_i2c2_recovery_count == 1U && mock_i2c_error == 0U);
  CHECK(g_ina_sample_count == 1U && sample_lines == 1U);
  before = event_count;
  offline = 0;
  mock_i2c_error = 0;
  sda = GPIO_PIN_SET;
  poll_at(1241U);
  poll_at(3239U);
  CHECK(event_count == before && g_ina_ready == 0U && g_ina_valid == 0U);
  poll_at(3240U);
  CHECK(event_count == before + 8U && g_ina_ready == 1U && g_ina_valid == 0U);
  CHECK(g_ina_error_count == 1U && g_ina_sample_count == 1U && sample_lines == 1U);
  complete_at(3280U, 0x0008U);
  CHECK(g_ina_valid == 1U && g_ina_sample_count == 2U && sample_lines == 2U);
  CHECK(g_ina_last_status == HAL_OK && g_ina_i2c_error == 0U);
}

static void calibration_reset(void)
{
  configured_triggered();
  registers[5] = 0U;
  complete_at(240U, 0x0008U);
  CHECK(g_ina_valid == 0U && g_ina_ready == 0U);
  CHECK(g_ina_calibration == 0U);
  CHECK(g_ina_last_status == HAL_ERROR && g_ina_error_count == 1U);
  CHECK(g_ina_stage == 7U && g_ina_last_reg == 5U);
  CHECK(g_ina_sample_count == 0U && sample_lines == 0U);
}

static void conversion_timeout(void)
{
  configured_triggered();
  poll_at(240U);
  poll_at(440U);
  poll_at(445U);
  CHECK(g_ina_error_count == 0U && sample_lines == 0U);
  poll_at(450U);
  CHECK(g_ina_last_status == HAL_TIMEOUT && g_ina_error_count == 1U);
  CHECK(g_ina_ready == 0U && g_ina_valid == 0U);
  CHECK(g_ina_sample_count == 0U && sample_lines == 0U);
}

static void wrong_identity(int bad_die)
{
  prepare();
  registers[bad_die ? 0xFF : 0xFE] = bad_die ? 0x2251U : 0x1234U;
  INA226_Test_Init();
  poll_at(200U);
  CHECK(event_count == (bad_die ? 2U : 1U));
  CHECK(g_ina_last_status == HAL_ERROR && g_ina_error_count == 1U);
  CHECK(g_ina_ready == 0U && g_ina_valid == 0U && sample_lines == 0U);
}

static void readback_mismatch(void)
{
  prepare();
  config_mismatch = 1;
  INA226_Test_Init();
  poll_at(200U);
  CHECK(g_ina_error_count == 1U && g_ina_last_status == HAL_ERROR);
  CHECK(g_ina_stage == 4U && g_ina_last_reg == 0U);
  CHECK(g_ina_ready == 0U && g_ina_valid == 0U && sample_lines == 0U);
  CHECK(event_count == 6U); /* Never triggers after failed readback. */
}

static void sample_read_failure(int reg)
{
  configured_triggered();
  fail_read_reg = reg;
  failure_status = HAL_TIMEOUT;
  mock_i2c_error = 0x20U;
  complete_at(240U, 0x0008U);
  CHECK(g_ina_valid == 0U && g_ina_ready == 0U);
  CHECK(g_ina_stage == 7U && g_ina_last_reg == (uint32_t)reg);
  CHECK(g_ina_last_status == HAL_TIMEOUT && g_ina_i2c_error == 0x20U);
  CHECK(g_ina_sample_count == 0U && sample_lines == 0U);
}

static void i2c_init_recovery(void)
{
  prepare();
  g_i2c2_init_status = HAL_ERROR;
  INA226_Test_Init();
  poll_at(199U);
  CHECK(init_count == 0U && event_count == 0U);
  poll_at(200U);
  CHECK(init_count == 1U && g_i2c2_init_status == HAL_OK);
  CHECK(g_i2c2_recovery_count == 1U && g_ina_error_count == 1U);
  CHECK(g_ina_ready == 0U && event_count == 0U); /* No ID until the next retry. */
  poll_at(2199U);
  CHECK(event_count == 0U && g_i2c2_recovery_count == 1U);
  poll_at(2200U);
  CHECK(g_ina_ready == 1U && event_count == 8U && init_count == 1U);
  complete_at(2240U, 0x0008U);
  expect_positive_sample();
}

static void diagnostic_evidence_recovery(void)
{
  const char *pre, *fail, *diag, *recovered;
  unsigned before;
  prepare();
  offline = 1;
  mock_i2c_error = 0x200U;
  mock_cr1 = 0x101U;
  mock_sr1 = 0x02U;
  mock_state = 0x22U;
  sda = GPIO_PIN_RESET;
  recovery_duration_ms = 37U;
  recovery_pulses = 3U;
  recovery_release_sda = 0U;
  INA226_Test_Init();
  poll_at(200U);
  CHECK(fake_tick == 237U);
  CHECK(event_count == 1U && g_ina_last_reg == 0xFEU);
  CHECK(g_ina_last_status == HAL_ERROR && g_ina_i2c_error == 0x200U);
  CHECK(mock_i2c_error == 0U && g_i2c2_init_status == HAL_OK);
  CHECK(g_ina_ready == 0U && g_ina_valid == 0U && g_ina_error_count == 1U);
  CHECK(diagnostic_count == 3U && g_i2c2_recovery_count == 1U);
  CHECK(g_i2c2_release_scl == 1U && g_i2c2_release_sda == 0U);
  CHECK(g_i2c2_recovery_pulses == 3U && g_i2c2_recovery_result == I2C2_RECOVERY_OK);
  CHECK(g_ina_scl_level == 1U && g_ina_sda_level == 0U); /* Recovery must not overwrite evidence. */
  pre = strstr(serial_log, "[I2C2] PRE SCL=1 SDA=0 CR1=0x101 SR1=0x2");
  fail = strstr(serial_log, "[INA226] FAIL stage=1 reg=0xFE status=1 i2c=0x200 SCL=1 SDA=0");
  diag = strstr(serial_log, "[I2C2] FAIL CR1=0x101 SR1=0x2 state=0x22");
  recovered = strstr(serial_log, "[I2C2] RECOVER result=0 release=1/0 pulses=3 end=1/1 n=1");
  CHECK(pre != NULL && fail != NULL && diag != NULL && recovered != NULL);
  CHECK(pre < fail && fail < diag && diag < recovered);
  CHECK((size_t)(diag - serial_log) < recovery_log_offset);
  CHECK((size_t)(recovered - serial_log) >= recovery_log_offset);
  CHECK(sample_lines == 0U && strstr(serial_log, "ID OK") == NULL);
  before = event_count;
  offline = 0;
  poll_at(2236U); /* Retry starts 2 s after recovery completes, not after failure begins. */
  CHECK(event_count == before && g_i2c2_recovery_count == 1U);
  CHECK(g_ina_i2c_error == 0x200U && g_ina_last_status == HAL_ERROR);
  poll_at(2237U);
  CHECK(event_count == before + 8U && g_ina_ready == 1U && g_ina_valid == 0U);
  expect_event(before, 'R', 0xFEU, 0x5449U);
  expect_event(before + 1U, 'R', 0xFFU, 0x2261U);
  CHECK(init_count == 1U && g_i2c2_recovery_count == 1U);
  complete_at(2277U, 0x0008U);
  expect_positive_sample();
  CHECK(g_ina_i2c_error == 0U && g_ina_last_status == HAL_OK);
}

static void recovery_failure_blocks_bus(uint32_t result)
{
  uint32_t retry_base;
  unsigned before;
  prepare();
  offline = 1;
  failure_status = HAL_BUSY;
  mock_i2c_error = 0x220U;
  sda = GPIO_PIN_RESET;
  recovery_result = result;
  recovery_duration_ms = 7U;
  recovery_release_scl = result == I2C2_RECOVERY_SCL_LOW ? 0U : 1U;
  recovery_release_sda = 0U;
  recovery_pulses = result == I2C2_RECOVERY_SDA_LOW ? 9U : 0U;
  recovery_end_scl = result == I2C2_RECOVERY_SCL_LOW ? GPIO_PIN_RESET : GPIO_PIN_SET;
  recovery_end_sda = GPIO_PIN_RESET;
  INA226_Test_Init();
  poll_at(200U);
  CHECK(event_count == 1U && g_i2c2_recovery_count == 1U);
  CHECK(g_i2c2_init_status == HAL_ERROR && g_i2c2_recovery_result == result);
  CHECK(g_ina_last_status == HAL_BUSY && g_ina_i2c_error == 0x220U);
  CHECK(mock_i2c_error == 0U && g_ina_ready == 0U && g_ina_valid == 0U);
  CHECK(g_ina_scl_level == 1U && g_ina_sda_level == 0U);
  before = event_count;
  retry_base = fake_tick;
  offline = 0; /* Bus API must stay blocked even if a register read would now succeed. */
  poll_at(retry_base + 1999U);
  CHECK(event_count == before && g_i2c2_recovery_count == 1U);
  poll_at(retry_base + 2000U);
  CHECK(event_count == before && g_i2c2_recovery_count == 2U);
  CHECK(g_ina_error_count == 2U && g_ina_last_status == HAL_ERROR);
  CHECK(g_i2c2_init_status == HAL_ERROR && sample_lines == 0U);
  recovery_result = I2C2_RECOVERY_OK;
  recovery_release_scl = recovery_release_sda = 1U;
  recovery_end_scl = recovery_end_sda = GPIO_PIN_SET;
  recovery_pulses = 0U;
  retry_base = fake_tick;
  poll_at(retry_base + 1999U);
  CHECK(event_count == before && g_i2c2_recovery_count == 2U);
  poll_at(retry_base + 2000U);
  CHECK(event_count == before && g_i2c2_recovery_count == 3U);
  CHECK(g_i2c2_init_status == HAL_OK && g_ina_ready == 0U && g_ina_valid == 0U);
  retry_base = fake_tick;
  poll_at(retry_base + 1999U);
  CHECK(event_count == before && g_i2c2_recovery_count == 3U);
  poll_at(retry_base + 2000U);
  CHECK(event_count == before + 8U && g_ina_ready == 1U && g_ina_valid == 0U);
  expect_event(before, 'R', 0xFEU, 0x5449U);
  complete_at(retry_base + 2040U, 0x0008U);
  expect_positive_sample();
  CHECK(g_ina_error_count == 3U && g_i2c2_recovery_count == 3U);
}

static void recovery_retry_tick_wrap(void)
{
  uint32_t retry_base;
  unsigned before;
  prepare();
  fake_tick = UINT32_MAX - 300U;
  offline = 1;
  mock_i2c_error = 0x200U;
  recovery_duration_ms = 23U;
  INA226_Test_Init();
  poll_at(UINT32_MAX - 100U);
  CHECK(g_i2c2_recovery_count == 1U && g_ina_i2c_error == 0x200U);
  retry_base = fake_tick;
  before = event_count;
  offline = 0;
  poll_at(retry_base + 1999U);
  CHECK(event_count == before && g_i2c2_recovery_count == 1U);
  poll_at(retry_base + 2000U);
  CHECK(event_count == before + 8U && g_ina_ready == 1U);
  complete_at(retry_base + 2040U, 0x0008U);
  expect_positive_sample();
}

static void tick_wrap(void)
{
  prepare();
  fake_tick = UINT32_MAX - 100U;
  INA226_Test_Init();
  poll_at(98U);
  CHECK(event_count == 0U);
  poll_at(99U);
  CHECK(g_ina_ready == 1U && event_count == 8U);
  complete_at(139U, 0x0008U);
  expect_positive_sample();
}

int main(int argc, char **argv)
{
  scenario = argc == 2 ? argv[1] : "missing scenario";
  if (!strcmp(scenario, "startup_delay")) { startup_delay(); }
  else if (!strcmp(scenario, "config_identity_revision")) { configured_triggered(); }
  else if (!strcmp(scenario, "conversion_wait")) { conversion_wait(); }
  else if (!strcmp(scenario, "positive_sample")) { positive_sample(); }
  else if (!strcmp(scenario, "negative_sample")) { negative_sample(); }
  else if (!strcmp(scenario, "overflow_sample")) { overflow_sample(); }
  else if (!strcmp(scenario, "disconnect_recovery")) { disconnect_recovery(); }
  else if (!strcmp(scenario, "calibration_reset")) { calibration_reset(); }
  else if (!strcmp(scenario, "conversion_timeout")) { conversion_timeout(); }
  else if (!strcmp(scenario, "wrong_manufacturer")) { wrong_identity(0); }
  else if (!strcmp(scenario, "wrong_die")) { wrong_identity(1); }
  else if (!strcmp(scenario, "readback_mismatch")) { readback_mismatch(); }
  else if (!strcmp(scenario, "read_shunt_failure")) { sample_read_failure(1); }
  else if (!strcmp(scenario, "read_bus_failure")) { sample_read_failure(2); }
  else if (!strcmp(scenario, "read_current_failure")) { sample_read_failure(4); }
  else if (!strcmp(scenario, "read_power_failure")) { sample_read_failure(3); }
  else if (!strcmp(scenario, "read_calibration_failure")) { sample_read_failure(5); }
  else if (!strcmp(scenario, "i2c_init_recovery")) { i2c_init_recovery(); }
  else if (!strcmp(scenario, "tick_wrap")) { tick_wrap(); }
  else if (!strcmp(scenario, "diagnostic_evidence_recovery")) { diagnostic_evidence_recovery(); }
  else if (!strcmp(scenario, "recovery_scl_low")) { recovery_failure_blocks_bus(I2C2_RECOVERY_SCL_LOW); }
  else if (!strcmp(scenario, "recovery_sda_low")) { recovery_failure_blocks_bus(I2C2_RECOVERY_SDA_LOW); }
  else if (!strcmp(scenario, "recovery_init_failed")) { recovery_failure_blocks_bus(I2C2_RECOVERY_INIT_FAILED); }
  else if (!strcmp(scenario, "recovery_idle_failed")) { recovery_failure_blocks_bus(I2C2_RECOVERY_IDLE_FAILED); }
  else if (!strcmp(scenario, "recovery_retry_tick_wrap")) { recovery_retry_tick_wrap(); }
  else { fprintf(stderr, "Unknown scenario: %s\n", scenario); return 2; }
  printf("PASS %s (I2C operations=%u, sample logs=%u, recoveries=%lu)\n",
         scenario, event_count, sample_lines, (unsigned long)g_i2c2_recovery_count);
  return 0;
}

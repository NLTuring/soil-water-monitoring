/* Actual Core/Src/ina226_bus_diag.c against deterministic dependency mocks.
 * Each scenario is a fresh process, resetting production static state. */
#include "hal_host_stub.h"
#include "ina226_bus_diag.h"
#include "ina226_test.h"
#include "i2c.h"
#include "i2c2_gpio_diag.h"
#include "usart1_test.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static I2C_TypeDef peripheral;
I2C_HandleTypeDef hi2c2 = { &peripheral };
GPIO_TypeDef host_gpiob;
RCC_TypeDef host_rcc;
volatile uint32_t g_i2c2_init_status = HAL_OK;
volatile uint32_t g_i2c2_recovery_count, g_i2c2_recovery_pulses;
volatile uint32_t g_i2c2_release_scl, g_i2c2_release_sda;
volatile uint32_t g_i2c2_recovery_result;
volatile uint32_t g_ina_ready = 1U, g_ina_valid = 1U;
volatile uint32_t g_ina_manufacturer_id, g_ina_die_id;

typedef struct { uint8_t reg; uint32_t tick; } SoftEvent;
static SoftEvent soft_events[64];
static unsigned soft_count, probe_count, mem_count, diagnostic_count;
static uint32_t fake_tick, mock_error, mock_state = 0x20U;
static HAL_StatusTypeDef probe_status = HAL_ERROR;
static uint32_t probe_duration, recovery_duration;
static uint32_t recovery_result = I2C2_RECOVERY_OK;
static uint32_t mid_status = I2C2_GPIO_OK, did_status = I2C2_GPIO_OK;
static uint32_t mid_duration, did_duration;
static uint16_t mid = 0x5449U, did = 0x2261U;
static int write_on_soft_error;
static GPIO_PinState scl = GPIO_PIN_SET, sda = GPIO_PIN_SET;
static char serial_log[32768];
static size_t recovery_log_offset;
static const char *scenario;

static void check(int passed, const char *expression, int line)
{
  if (passed) { return; }
  fprintf(stderr, "FAIL %s line %d: %s\nSERIAL:\n%s", scenario, line, expression, serial_log);
  exit(1);
}
#define CHECK(expression) check((expression) ? 1 : 0, #expression, __LINE__)

uint32_t HAL_GetTick(void) { return fake_tick; }
GPIO_PinState HAL_GPIO_ReadPin(GPIO_TypeDef *port, uint16_t pin)
{
  CHECK(port == GPIOB);
  CHECK(pin == GPIO_PIN_10 || pin == GPIO_PIN_11);
  return pin == GPIO_PIN_10 ? scl : sda;
}

void I2C2_Diagnostic(I2C2_DiagTypeDef *diag)
{
  CHECK(diag != NULL);
  ++diagnostic_count;
  diag->cr1 = peripheral.CR1;
  diag->sr1 = peripheral.SR1;
  diag->error = mock_error;
  diag->state = mock_state;
  diag->scl = (uint32_t)scl;
  diag->sda = (uint32_t)sda;
}

HAL_StatusTypeDef HAL_I2C_IsDeviceReady(I2C_HandleTypeDef *handle,
    uint16_t address, uint32_t trials, uint32_t timeout_ms)
{
  CHECK(handle == &hi2c2 && g_i2c2_init_status == HAL_OK);
  CHECK(address == 0x80U && trials == 1U && timeout_ms == 15U);
  CHECK(probe_count == 0U && soft_count == 0U);
  ++probe_count;
  fake_tick += probe_duration;
  peripheral.CR1 = 0x501U;
  peripheral.SR1 = 0x12U;
  mock_error = probe_status == HAL_OK ? 0U : 0x200U;
  mock_state = 0x24U;
  sda = probe_status == HAL_OK ? GPIO_PIN_SET : GPIO_PIN_RESET;
  return probe_status;
}

uint32_t I2C2_BusRecover(void)
{
  CHECK(soft_count == 0U && g_i2c2_recovery_count == 0U);
  ++g_i2c2_recovery_count;
  recovery_log_offset = strlen(serial_log);
  /* Model the evidence-destroying effect of real peripheral deinit/reset. */
  mock_error = 0U;
  mock_state = 0x20U;
  peripheral.CR1 = 1U;
  peripheral.SR1 = 0U;
  fake_tick += recovery_duration;
  g_i2c2_release_scl = g_i2c2_release_sda = 1U;
  g_i2c2_recovery_pulses = 0U;
  g_i2c2_recovery_result = recovery_result;
  g_i2c2_init_status = recovery_result == I2C2_RECOVERY_OK ? HAL_OK : HAL_ERROR;
  scl = GPIO_PIN_SET;
  sda = recovery_result == I2C2_RECOVERY_SDA_LOW ? GPIO_PIN_RESET : GPIO_PIN_SET;
  return recovery_result;
}

uint32_t I2C2_GPIO_ReadID(uint8_t reg, uint16_t *value, I2C2_SoftDiagTypeDef *diag)
{
  uint32_t result;
  CHECK(reg == 0xFEU || reg == 0xFFU);
  CHECK(value != NULL && diag != NULL);
  CHECK(soft_count < sizeof(soft_events) / sizeof(soft_events[0]));
  CHECK(reg == ((soft_count % 2U) == 0U ? 0xFEU : 0xFFU));
  soft_events[soft_count].reg = reg;
  soft_events[soft_count].tick = fake_tick;
  ++soft_count;
  result = reg == 0xFEU ? mid_status : did_status;
  fake_tick += reg == 0xFEU ? mid_duration : did_duration;
  if (result == I2C2_GPIO_OK || write_on_soft_error)
  {
    *value = reg == 0xFEU ? mid : did;
  }
  diag->status = result;
  diag->stage = result == I2C2_GPIO_OK ? I2C2_GPIO_STAGE_DONE : I2C2_GPIO_STAGE_ADDR_R;
  diag->ack_mask = result == I2C2_GPIO_OK ? 7U : 3U;
  diag->bit = result == I2C2_GPIO_OK ? I2C2_GPIO_BIT_NONE : 6U;
  diag->scl = 1U;
  diag->sda = result == I2C2_GPIO_OK ? 1U : 0U;
  /* The GPIO implementation owns the pins even after hardware recovery failed. */
  g_i2c2_init_status = HAL_ERROR;
  scl = sda = GPIO_PIN_SET;
  return result;
}

HAL_StatusTypeDef HAL_I2C_Mem_Read(I2C_HandleTypeDef *handle,
    uint16_t address, uint16_t reg, uint16_t reg_size,
    uint8_t *data, uint16_t size, uint32_t timeout_ms)
{
  (void)handle; (void)address; (void)reg; (void)reg_size;
  (void)data; (void)size; (void)timeout_ms;
  ++mem_count;
  CHECK(0); /* Diagnosis must never invoke normal measurement transfers. */
  return HAL_ERROR;
}
HAL_StatusTypeDef HAL_I2C_Mem_Write(I2C_HandleTypeDef *handle,
    uint16_t address, uint16_t reg, uint16_t reg_size,
    uint8_t *data, uint16_t size, uint32_t timeout_ms)
{
  (void)handle; (void)address; (void)reg; (void)reg_size;
  (void)data; (void)size; (void)timeout_ms;
  ++mem_count;
  CHECK(0);
  return HAL_ERROR;
}
HAL_StatusTypeDef USART1_Log(const char *text)
{
  size_t used = strlen(serial_log), length = strlen(text);
  CHECK(used + length < sizeof(serial_log));
  memcpy(serial_log + used, text, length + 1U);
  return HAL_OK;
}

static void begin_at(uint32_t tick)
{
  fake_tick = tick;
  peripheral.CR1 = 1U;
  peripheral.CR2 = 36U;
  peripheral.CCR = 180U;
  peripheral.TRISE = 37U;
  host_rcc.APB1ENR = 1U << 22;
  host_gpiob.MODER = (2U << 20) | (2U << 22);
  host_gpiob.OTYPER = (1U << 10) | (1U << 11);
  host_gpiob.AFR[1] = (4U << 8) | (4U << 12);
  INA226_BusDiag_Init();
  CHECK(g_ina_ready == 0U && g_ina_valid == 0U);
}
static void poll_at(uint32_t tick)
{
  fake_tick = tick;
  INA226_BusDiag_Poll(tick);
  CHECK(g_ina_ready == 0U && g_ina_valid == 0U);
  CHECK(mem_count == 0U && probe_count <= 1U);
}
static void next_after(uint32_t delay) { poll_at(fake_tick + delay); }
static void hardware_phase(void) { begin_at(0U); poll_at(200U); }
static void first_round(void)
{
  hardware_phase();
  next_after(50U);
  CHECK(soft_count == 1U && g_busdiag_rounds == 0U && g_busdiag_pass_count == 0U);
  next_after(50U);
  CHECK(soft_count == 2U && g_busdiag_rounds == 1U);
}
static void expect_pass(void)
{
  CHECK(g_busdiag_mid_status == I2C2_GPIO_OK && g_busdiag_did_status == I2C2_GPIO_OK);
  CHECK(g_busdiag_mid == 0x5449U && g_busdiag_did == did);
  CHECK(g_busdiag_pass_count == 1U && g_busdiag_rounds == 1U);
  CHECK(strstr(serial_log, "GPIO_ID PASS") != NULL);
  CHECK(strstr(serial_log, "samples disabled") != NULL);
}

static void startup_delay(void)
{
  begin_at(1000U);
  poll_at(1000U); poll_at(1199U);
  CHECK(probe_count == 0U && soft_count == 0U && diagnostic_count == 0U);
  poll_at(1200U);
  CHECK(probe_count == 1U && soft_count == 0U);
  CHECK(strstr(serial_log, "HW CFG CR2=0x24 CCR=0xB4 TRISE=0x25 EN=1 RST=0") != NULL);
  CHECK(strstr(serial_log, "PB10 mode=2 od=1 pull=0 af=4; PB11 mode=2 od=1 pull=0 af=4") != NULL);
}
static void original_probe_evidence(void)
{
  const char *probe_log, *recover_log;
  probe_duration = 15U; recovery_duration = 37U;
  hardware_phase();
  CHECK(fake_tick == 252U && probe_count == 1U && g_i2c2_recovery_count == 1U);
  CHECK(g_busdiag_hw_called == 1U && g_busdiag_hw_status == HAL_ERROR);
  CHECK(g_busdiag_hw_error == 0x200U && g_busdiag_hw_cr1 == 0x501U && g_busdiag_hw_sr1 == 0x12U);
  CHECK(mock_error == 0U && peripheral.CR1 == 1U && peripheral.SR1 == 0U);
  probe_log = strstr(serial_log, "PROBE called=1 status=1 error=0x200 CR1=0x501 SR1=0x12 state=0x24 SCL=1 SDA=0");
  recover_log = strstr(serial_log, "RECOVER result=0 release=1/1 pulses=0 end=1/1 n=1");
  CHECK(probe_log != NULL && recover_log != NULL && probe_log < recover_log);
  CHECK((size_t)(probe_log - serial_log) < recovery_log_offset);
  poll_at(301U); CHECK(soft_count == 0U);
  poll_at(302U); CHECK(soft_count == 1U);
  next_after(50U); expect_pass();
  CHECK(g_busdiag_hw_error == 0x200U && g_busdiag_hw_cr1 == 0x501U);
}
static void hardware_success(void)
{
  unsigned round;
  probe_status = HAL_OK;
  first_round(); expect_pass();
  CHECK(g_i2c2_recovery_count == 0U && g_busdiag_hw_status == HAL_OK);
  CHECK(strstr(serial_log, "RECOVER result=") == NULL);
  for (round = 0U; round < 3U; ++round) { next_after(2000U); next_after(50U); }
  CHECK(probe_count == 1U && g_i2c2_recovery_count == 0U && soft_count == 8U);
  CHECK(g_busdiag_rounds == 4U && g_busdiag_pass_count == 4U);
}
static void init_failure_still_soft(void)
{
  g_i2c2_init_status = HAL_ERROR;
  first_round(); expect_pass();
  CHECK(probe_count == 0U && g_busdiag_hw_called == 0U && g_i2c2_recovery_count == 1U);
}
static void recovery_failure_still_soft(void)
{
  recovery_result = I2C2_RECOVERY_SDA_LOW;
  first_round(); expect_pass();
  CHECK(g_i2c2_recovery_result == I2C2_RECOVERY_SDA_LOW);
  CHECK(strstr(serial_log, "RECOVER result=2") != NULL);
  CHECK(g_i2c2_recovery_count == 1U && g_i2c2_init_status == HAL_ERROR);
}
static void bad_identity(int bad_die)
{
  if (bad_die) { did = 0x2251U; } else { mid = 0x1234U; }
  first_round();
  CHECK(g_busdiag_pass_count == 0U && strstr(serial_log, "GPIO_ID FAIL") != NULL);
  CHECK(strstr(serial_log, "GPIO_ID PASS") == NULL);
}
static void soft_error(int die_error)
{
  write_on_soft_error = 1; /* Even matching bytes cannot excuse failed transfer status. */
  if (die_error) { did_status = I2C2_GPIO_NACK; }
  else { mid_status = I2C2_GPIO_SCL_LOW; }
  first_round();
  CHECK(g_busdiag_mid == 0x5449U && g_busdiag_did == 0x2261U);
  CHECK(g_busdiag_pass_count == 0U && strstr(serial_log, "GPIO_ID FAIL") != NULL);
}
static void die_revision(void) { did = 0x226FU; first_round(); expect_pass(); }
static void stage_spacing(void)
{
  hardware_phase();
  next_after(49U); CHECK(soft_count == 0U);
  next_after(1U); CHECK(soft_count == 1U && g_busdiag_rounds == 0U);
  CHECK(strstr(serial_log, "GPIO_ID PASS") == NULL);
  next_after(49U); CHECK(soft_count == 1U);
  next_after(1U); expect_pass();
}
static void retry_from_completion(void)
{
  uint32_t completion;
  probe_duration = 7U; recovery_duration = 37U;
  mid_duration = 13U; did_duration = 17U;
  first_round(); expect_pass();
  CHECK(soft_events[0].tick == 294U && soft_events[1].tick == 357U);
  CHECK(fake_tick == 374U);
  completion = fake_tick;
  poll_at(completion + 1999U); CHECK(soft_count == 2U);
  poll_at(completion + 2000U); CHECK(soft_count == 3U);
  CHECK(probe_count == 1U && g_i2c2_recovery_count == 1U);
  next_after(50U); CHECK(g_busdiag_rounds == 2U && g_busdiag_pass_count == 2U);
}
static void stale_round_id(void)
{
  first_round(); expect_pass();
  mid = 0x1234U;
  next_after(2000U);
  CHECK(g_busdiag_did == 0U && g_ina_die_id == 0U);
  CHECK(g_busdiag_did_status == I2C2_GPIO_BAD_ARG);
  CHECK(g_busdiag_rounds == 1U && g_busdiag_pass_count == 1U);
  next_after(50U);
  CHECK(g_busdiag_rounds == 2U && g_busdiag_pass_count == 1U);
}
static void startup_tick_wrap(void)
{
  begin_at(UINT32_MAX - 100U);
  poll_at(98U); CHECK(probe_count == 0U && soft_count == 0U);
  poll_at(99U); CHECK(probe_count == 1U && soft_count == 0U);
  next_after(50U); next_after(50U); expect_pass();
}
static void retry_tick_wrap(void)
{
  uint32_t completion;
  begin_at(UINT32_MAX - 500U);
  next_after(200U); next_after(50U); next_after(50U); expect_pass();
  completion = fake_tick;
  poll_at(completion + 1999U); CHECK(soft_count == 2U);
  poll_at(completion + 2000U); CHECK(soft_count == 3U);
  next_after(50U);
  CHECK(g_busdiag_pass_count == 2U && g_busdiag_rounds == 2U && probe_count == 1U);
}

int main(int argc, char **argv)
{
  scenario = argc == 2 ? argv[1] : "missing scenario";
  if (!strcmp(scenario, "startup_delay_and_registers")) { startup_delay(); }
  else if (!strcmp(scenario, "probe_failure_evidence")) { original_probe_evidence(); }
  else if (!strcmp(scenario, "hardware_success_once")) { hardware_success(); }
  else if (!strcmp(scenario, "init_failure_still_soft")) { init_failure_still_soft(); }
  else if (!strcmp(scenario, "recovery_failure_still_soft")) { recovery_failure_still_soft(); }
  else if (!strcmp(scenario, "wrong_manufacturer")) { bad_identity(0); }
  else if (!strcmp(scenario, "wrong_die")) { bad_identity(1); }
  else if (!strcmp(scenario, "manufacturer_transfer_failure")) { soft_error(0); }
  else if (!strcmp(scenario, "die_transfer_failure")) { soft_error(1); }
  else if (!strcmp(scenario, "die_revision_accepted")) { die_revision(); }
  else if (!strcmp(scenario, "stage_spacing")) { stage_spacing(); }
  else if (!strcmp(scenario, "retry_from_completion")) { retry_from_completion(); }
  else if (!strcmp(scenario, "stale_round_id_cleared")) { stale_round_id(); }
  else if (!strcmp(scenario, "startup_tick_wrap")) { startup_tick_wrap(); }
  else if (!strcmp(scenario, "retry_tick_wrap")) { retry_tick_wrap(); }
  else { fprintf(stderr, "Unknown scenario: %s\n", scenario); return 2; }
  CHECK(mem_count == 0U && probe_count <= 1U && g_i2c2_recovery_count <= 1U);
  CHECK(g_ina_ready == 0U && g_ina_valid == 0U);
  CHECK(strstr(serial_log, "[INA226] V=") == NULL);
  printf("PASS %s (probe=%u soft=%u recovery=%lu normalMem=%u)\n",
         scenario, probe_count, soft_count, (unsigned long)g_i2c2_recovery_count, mem_count);
  return 0;
}

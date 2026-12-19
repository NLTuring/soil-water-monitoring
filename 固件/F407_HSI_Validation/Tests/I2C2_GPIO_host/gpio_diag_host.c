#include "i2c2_gpio_diag.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define PINS ((uint16_t)(GPIO_PIN_10 | GPIO_PIN_11))
#define CHECK(condition) do { if (!(condition)) fail(#condition, __LINE__); } while (0)
enum { IDLE, RX_BITS, RX_ACK_PREP, RX_ACK_CLOCK, RX_ACK_DONE,
       WAIT_RESTART, TX_BITS, TX_MASTER_ACK, TX_ACK_DONE, WAIT_STOP };

GPIO_TypeDef host_gpiob;
DWT_Type host_dwt;
CoreDebug_Type host_coredebug;
I2C_HandleTypeDef hi2c2;
volatile uint32_t g_i2c2_init_status = HAL_OK;

static const char *scenario;
static uint32_t now_us, elapsed_us, gpio_clock, output_od, deinit_calls, gpio_init_calls;
static uint32_t scl = 1U, sda = 1U, master_hold_sda, slave_low;
static uint32_t force_scl_low, force_sda_low;
static uint32_t starts, stops, active, phase, protocol_errors;
static uint32_t rx_bits, rx_byte, rx_slot, ack_choice, nack_slot;
static uint32_t wire_bytes[8], wire_byte_count;
static uint32_t tx_byte, tx_bits, read_bytes, master_acks[2], master_ack_count;
static uint16_t slave_value = 0x5449U;
static uint8_t expected_reg = 0xFEU;
static uint32_t release_commands, stretch_at, stretch_duration, stretch_started, stretch_used;
static uint32_t inject_write_low, inject_restart_low, inject_stop_scl;
static uint32_t inject_stop_sda, inject_post_stop_sda, post_stop_pending;
static uint32_t last_scl_change_us, have_scl_edge;
static uint32_t last_rise_us, have_rise, maximum_period_us;
static uint32_t stopped_timer, stop_timer_at_us, hclk_hz = 144000000U;

static void fail(const char *condition, int line)
{
  fprintf(stderr, "FAIL %s line=%d %s phase=%lu starts=%lu stops=%lu bytes=%lu ms=%lu\n",
          scenario, line, condition, (unsigned long)phase, (unsigned long)starts,
          (unsigned long)stops, (unsigned long)wire_byte_count, (unsigned long)elapsed_us);
  exit(1);
}

static uint32_t master_releases(uint16_t pin)
{
  return !output_od || ((host_gpiob.ODR & pin) != 0U);
}

static uint32_t raw_scl(void)
{
  if (!master_releases(GPIO_PIN_10) || force_scl_low) { return 0U; }
  if (stretch_used && ((uint32_t)(now_us - stretch_started) < stretch_duration)) { return 0U; }
  return 1U;
}

static uint32_t raw_sda(void)
{
  return (!master_releases(GPIO_PIN_11) || master_hold_sda || slave_low || force_sda_low) ? 0U : 1U;
}

static uint32_t outgoing_bit(void)
{
  uint32_t byte = tx_byte == 0U ? ((uint32_t)slave_value >> 8) : ((uint32_t)slave_value & 0xFFU);
  return (byte >> (7U - tx_bits)) & 1U;
}

static void bus_start(void)
{
  if ((!active && phase != IDLE) || (active && phase != WAIT_RESTART)) { protocol_errors++; }
  starts++;
  active = 1U;
  phase = RX_BITS;
  rx_bits = 0U;
  rx_byte = 0U;
  rx_slot = starts == 1U ? 0U : 2U;
  slave_low = 0U;
}

static void bus_stop(void)
{
  if (active) { stops++; }
  active = 0U;
  phase = IDLE;
  slave_low = 0U;
  if (inject_post_stop_sda) { post_stop_pending = 1U; }
}

static void clock_rising(void)
{
  if (!active) { return; }
  switch (phase)
  {
    case RX_BITS:
      rx_byte = (rx_byte << 1) | raw_sda();
      rx_bits++;
      if (rx_bits == 8U)
      {
        CHECK(wire_byte_count < 8U);
        wire_bytes[wire_byte_count++] = rx_byte;
        if ((rx_slot == 0U && rx_byte != 0x80U) ||
            (rx_slot == 1U && rx_byte != expected_reg) ||
            (rx_slot == 2U && rx_byte != 0x81U)) { protocol_errors++; }
        ack_choice = nack_slot == rx_slot + 1U ? 0U : 1U;
        phase = RX_ACK_PREP;
      }
      break;
    case RX_ACK_CLOCK:
      if (!master_releases(GPIO_PIN_11)) { protocol_errors++; }
      phase = RX_ACK_DONE;
      break;
    case TX_BITS:
      if (!master_releases(GPIO_PIN_11)) { protocol_errors++; }
      tx_bits++;
      break;
    case TX_MASTER_ACK:
      CHECK(master_ack_count < 2U);
      master_acks[master_ack_count++] = raw_sda();
      phase = TX_ACK_DONE;
      break;
    case WAIT_RESTART:
    case WAIT_STOP: break; /* SCL raised before repeated START / STOP. */
    default: protocol_errors++; break;
  }
}

static void clock_falling(void)
{
  if (!active) { return; }
  switch (phase)
  {
    case RX_ACK_PREP:
      slave_low = ack_choice;
      phase = RX_ACK_CLOCK;
      break;
    case RX_ACK_DONE:
      slave_low = 0U;
      if (!ack_choice) { phase = WAIT_STOP; }
      else if (rx_slot == 0U)
      {
        rx_slot = 1U; rx_byte = 0U; rx_bits = 0U; phase = RX_BITS;
      }
      else if (rx_slot == 1U) { phase = WAIT_RESTART; }
      else
      {
        tx_byte = 0U; tx_bits = 0U; phase = TX_BITS;
        slave_low = outgoing_bit() ? 0U : 1U;
      }
      break;
    case TX_BITS:
      if (tx_bits == 8U)
      {
        slave_low = 0U;
        phase = TX_MASTER_ACK;
      }
      else { slave_low = outgoing_bit() ? 0U : 1U; }
      break;
    case TX_ACK_DONE:
      read_bytes++;
      if (tx_byte == 0U && master_acks[0] == 0U)
      {
        tx_byte = 1U; tx_bits = 0U; phase = TX_BITS;
        slave_low = outgoing_bit() ? 0U : 1U;
      }
      else { phase = WAIT_STOP; slave_low = 0U; }
      break;
    default: break;
  }
}

static void refresh(void)
{
  uint32_t next_scl = raw_scl();
  uint32_t next_sda = raw_sda();
  if (next_scl != scl)
  {
    if (have_scl_edge && ((uint32_t)(now_us - last_scl_change_us) < 100U)) { protocol_errors++; }
    have_scl_edge = 1U;
    last_scl_change_us = now_us;
    scl = next_scl;
    if (scl)
    {
      if (have_rise && (uint32_t)(now_us - last_rise_us) > maximum_period_us)
      { maximum_period_us = (uint32_t)(now_us - last_rise_us); }
      last_rise_us = now_us;
      have_rise = 1U;
      clock_rising();
    }
    else { clock_falling(); }
    sda = raw_sda();
  }
  else
  {
    if (scl && next_sda != sda)
    {
      if (next_sda == 0U) { bus_start(); }
      else { bus_stop(); }
    }
    sda = raw_sda();
  }
}

void host_enable_gpio(void) { gpio_clock = 1U; }

uint32_t HAL_RCC_GetHCLKFreq(void) { return hclk_hz; }

void host_nop(void)
{
  now_us++;
  elapsed_us++;
  CHECK(elapsed_us < 50000U);
  if (!stopped_timer && (!stop_timer_at_us || elapsed_us < stop_timer_at_us) &&
      (host_coredebug.DEMCR & CoreDebug_DEMCR_TRCENA_Msk) &&
      (host_dwt.CTRL & DWT_CTRL_CYCCNTENA_Msk))
  {
    host_dwt.CYCCNT += hclk_hz / 1000000U;
  }
  if (post_stop_pending) { force_sda_low = 1U; post_stop_pending = 0U; }
  refresh();
}

void HAL_Delay(uint32_t milliseconds)
{
  CHECK(milliseconds == 1U);
  CHECK(starts == 0U && active == 0U); /* No millisecond delays inside a transaction. */
  now_us += milliseconds * 1000U;
  elapsed_us += milliseconds * 1000U;
  CHECK(elapsed_us < 50000U);
  if (post_stop_pending) { force_sda_low = 1U; post_stop_pending = 0U; }
  refresh();
}

HAL_StatusTypeDef HAL_I2C_DeInit(I2C_HandleTypeDef *handle)
{
  CHECK(handle == &hi2c2);
  deinit_calls++;
  output_od = 0U;
  master_hold_sda = 0U;
  refresh();
  return HAL_OK;
}

void HAL_GPIO_Init(GPIO_TypeDef *port, GPIO_InitTypeDef *gpio)
{
  CHECK(port == GPIOB && gpio_clock == 1U);
  CHECK(gpio->Pin == PINS && gpio->Mode == GPIO_MODE_OUTPUT_OD);
  CHECK(gpio->Pull == GPIO_NOPULL && gpio->Speed == GPIO_SPEED_FREQ_LOW);
  CHECK((host_gpiob.ODR & PINS) == PINS);
  output_od = 1U;
  gpio_init_calls++;
  refresh();
}

void HAL_GPIO_WritePin(GPIO_TypeDef *port, uint16_t pins, GPIO_PinState state)
{
  uint32_t old_odr = host_gpiob.ODR;
  CHECK(port == GPIOB && gpio_clock == 1U);
  CHECK((pins & (uint16_t)~PINS) == 0U);
  if (output_od && (pins & GPIO_PIN_10) && state == GPIO_PIN_SET &&
      (old_odr & GPIO_PIN_10) == 0U)
  {
    release_commands++;
    if (stretch_at && release_commands == stretch_at)
    {
      stretch_used = 1U;
      stretch_started = now_us;
    }
    if (inject_write_low && release_commands == 1U) { force_sda_low = 1U; }
    if (inject_restart_low && phase == WAIT_RESTART) { force_sda_low = 1U; }
    if (inject_stop_scl && phase == WAIT_STOP && read_bytes == 2U) { force_scl_low = 1U; }
  }
  if (output_od && inject_stop_sda && phase == WAIT_STOP && read_bytes == 2U &&
      (pins & GPIO_PIN_11) && state == GPIO_PIN_SET && scl == 1U)
  {
    force_sda_low = 1U;
  }
  if (state == GPIO_PIN_SET) { host_gpiob.ODR |= pins; }
  else { host_gpiob.ODR &= ~(uint32_t)pins; }
  refresh();
}

GPIO_PinState HAL_GPIO_ReadPin(GPIO_TypeDef *port, uint16_t pin)
{
  CHECK(port == GPIOB && (pin == GPIO_PIN_10 || pin == GPIO_PIN_11));
  refresh();
  return (pin == GPIO_PIN_10 ? scl : sda) ? GPIO_PIN_SET : GPIO_PIN_RESET;
}

static void check_released(void)
{
  CHECK(output_od && gpio_init_calls == 1U && deinit_calls == 1U);
  CHECK((host_gpiob.ODR & PINS) == PINS);
  CHECK(g_i2c2_init_status == HAL_ERROR);
}

static void check_success(uint32_t status, uint16_t value, I2C2_SoftDiagTypeDef *diag)
{
  CHECK(status == I2C2_GPIO_OK && diag->status == status);
  CHECK(diag->stage == I2C2_GPIO_STAGE_DONE && diag->ack_mask == 7U);
  CHECK(diag->scl == 1U && diag->sda == 1U);
  CHECK(value == slave_value);
  CHECK(starts == 2U && stops == 1U && active == 0U);
  CHECK(wire_byte_count == 3U && read_bytes == 2U);
  CHECK(wire_bytes[0] == 0x80U && wire_bytes[1] == expected_reg && wire_bytes[2] == 0x81U);
  CHECK(master_ack_count == 2U && master_acks[0] == 0U && master_acks[1] == 1U);
  CHECK(protocol_errors == 0U);
  CHECK(maximum_period_us <= 1000U); /* At least 1 kHz, including repeated START. */
  check_released();
}

static void check_failure(uint32_t status, uint16_t value, I2C2_SoftDiagTypeDef *diag,
                          uint32_t expected_status, uint32_t expected_stage, uint32_t expected_ack)
{
  CHECK(status == expected_status && diag->status == expected_status);
  CHECK(diag->stage == expected_stage && diag->ack_mask == expected_ack);
  CHECK(value == 0xA55AU);
  check_released();
}

int main(int argc, char **argv)
{
  uint32_t status = 0U;
  uint16_t value = 0xA55AU;
  I2C2_SoftDiagTypeDef diag = {0};
  if (argc != 2) { return 2; }
  scenario = argv[1];
  gpio_clock = 1U;
  if (strcmp(scenario, "read_did_2260") == 0) { expected_reg = 0xFFU; slave_value = 0x2260U; }
  else if (strcmp(scenario, "read_did_2261") == 0) { expected_reg = 0xFFU; slave_value = 0x2261U; }
  else if (strcmp(scenario, "read_zero") == 0) { slave_value = 0U; }
  else if (strcmp(scenario, "nack_addr_w") == 0) { nack_slot = 1U; }
  else if (strcmp(scenario, "nack_reg") == 0) { nack_slot = 2U; }
  else if (strcmp(scenario, "nack_addr_r") == 0) { nack_slot = 3U; }
  else if (strcmp(scenario, "idle_scl_low") == 0) { force_scl_low = 1U; scl = 0U; }
  else if (strcmp(scenario, "idle_sda_low") == 0) { force_sda_low = 1U; sda = 0U; }
  else if (strcmp(scenario, "write_stretch") == 0) { stretch_at = 4U; stretch_duration = 300U; }
  else if (strcmp(scenario, "write_stretch_timeout") == 0) { stretch_at = 4U; stretch_duration = 10000U; }
  else if (strcmp(scenario, "read_stretch") == 0) { stretch_at = 32U; stretch_duration = 300U; }
  else if (strcmp(scenario, "read_stretch_timeout") == 0) { stretch_at = 32U; stretch_duration = 10000U; }
  else if (strcmp(scenario, "write_one_held_low") == 0) { inject_write_low = 1U; }
  else if (strcmp(scenario, "restart_sda_low") == 0) { inject_restart_low = 1U; }
  else if (strcmp(scenario, "stop_scl_low") == 0) { inject_stop_scl = 1U; }
  else if (strcmp(scenario, "stop_sda_low") == 0) { inject_stop_sda = 1U; }
  else if (strcmp(scenario, "post_stop_sda_low") == 0) { inject_post_stop_sda = 1U; }
  else if (strcmp(scenario, "mcu_held_sda") == 0) { master_hold_sda = 1U; sda = 0U; }
  else if (strcmp(scenario, "bad_reg") == 0) { expected_reg = 0x05U; }
  else if (strcmp(scenario, "timer_initial_stuck") == 0) { stopped_timer = 1U; }
  else if (strcmp(scenario, "timer_mid_transfer") == 0) { stop_timer_at_us = 1800U; }
  else if (strcmp(scenario, "timer_bad_hclk") == 0) { hclk_hz = 0U; }
  else if (strcmp(scenario, "timer_wrap") == 0) { host_dwt.CYCCNT = 0xFFFFF000U; }
  else if (strcmp(scenario, "null_value") != 0 && strcmp(scenario, "null_diag") != 0)
  { CHECK(strcmp(scenario, "read_mid") == 0); }

  if (strcmp(scenario, "null_diag") == 0) { status = I2C2_GPIO_ReadID(expected_reg, &value, NULL); }
  else if (strcmp(scenario, "null_value") == 0) { status = I2C2_GPIO_ReadID(expected_reg, NULL, &diag); }
  else { status = I2C2_GPIO_ReadID(expected_reg, &value, &diag); }

  if (strcmp(scenario, "bad_reg") == 0 || strcmp(scenario, "null_value") == 0 || strcmp(scenario, "null_diag") == 0)
  {
    CHECK(status == (uint32_t)(strcmp(scenario, "bad_reg") == 0 ? I2C2_GPIO_BAD_REG : I2C2_GPIO_BAD_ARG));
    CHECK(value == 0xA55AU && deinit_calls == 0U && gpio_init_calls == 0U);
    CHECK(starts == 0U && stops == 0U && release_commands == 0U);
    CHECK(g_i2c2_init_status == HAL_OK);
  }
  else if (stopped_timer || stop_timer_at_us || hclk_hz == 0U)
  {
    check_failure(status, value, &diag, I2C2_GPIO_TIMER_FAILED,
                  stop_timer_at_us ? I2C2_GPIO_STAGE_ADDR_W : I2C2_GPIO_STAGE_IDLE, 0U);
    CHECK(elapsed_us < 3000U);
  }
  else if (nack_slot)
  {
    uint32_t stage = nack_slot == 1U ? I2C2_GPIO_STAGE_ADDR_W :
                     nack_slot == 2U ? I2C2_GPIO_STAGE_REG : I2C2_GPIO_STAGE_ADDR_R;
    uint32_t ack = nack_slot == 1U ? 0U : nack_slot == 2U ? 1U : 3U;
    check_failure(status, value, &diag, I2C2_GPIO_NACK, stage, ack);
    CHECK(diag.bit == 8U && diag.scl == 1U && diag.sda == 1U);
    CHECK(wire_byte_count == nack_slot && read_bytes == 0U && stops == 1U);
  }
  else if (strcmp(scenario, "idle_scl_low") == 0 || strcmp(scenario, "idle_sda_low") == 0)
  {
    uint32_t fault = strcmp(scenario, "idle_scl_low") == 0 ? I2C2_GPIO_SCL_LOW : I2C2_GPIO_SDA_LOW;
    check_failure(status, value, &diag, fault, I2C2_GPIO_STAGE_IDLE, 0U);
    CHECK(starts == 0U && stops == 0U && release_commands == 0U);
    CHECK((fault == I2C2_GPIO_SCL_LOW && diag.scl == 0U) ||
          (fault == I2C2_GPIO_SDA_LOW && diag.sda == 0U));
  }
  else if (strcmp(scenario, "write_stretch_timeout") == 0 || strcmp(scenario, "read_stretch_timeout") == 0)
  {
    uint32_t stage = stretch_at == 4U ? I2C2_GPIO_STAGE_ADDR_W : I2C2_GPIO_STAGE_READ_MSB;
    check_failure(status, value, &diag, I2C2_GPIO_SCL_LOW, stage, stretch_at == 4U ? 0U : 7U);
    CHECK(diag.scl == 0U && diag.bit == 4U);
  }
  else if (inject_write_low)
  {
    check_failure(status, value, &diag, I2C2_GPIO_SDA_LOW, I2C2_GPIO_STAGE_ADDR_W, 0U);
    CHECK(diag.bit == 7U && diag.scl == 1U && diag.sda == 0U);
  }
  else if (inject_restart_low)
  {
    check_failure(status, value, &diag, I2C2_GPIO_SDA_LOW, I2C2_GPIO_STAGE_RESTART, 3U);
    CHECK(diag.bit == I2C2_GPIO_BIT_NONE && diag.scl == 1U && diag.sda == 0U);
  }
  else if (inject_stop_scl || inject_stop_sda || inject_post_stop_sda)
  {
    check_failure(status, value, &diag, inject_stop_scl ? I2C2_GPIO_SCL_LOW : I2C2_GPIO_SDA_LOW,
                  I2C2_GPIO_STAGE_STOP, 7U);
    CHECK(diag.bit == I2C2_GPIO_BIT_NONE && read_bytes == 2U);
    CHECK(inject_stop_scl ? diag.scl == 0U : diag.sda == 0U);
  }
  else { check_success(status, value, &diag); }

  printf("PASS %s: status=%lu stage=%lu ack=%lu bit=%lu lines=%lu/%lu value=%04X starts=%lu stops=%lu us=%lu maxPeriod=%luus\n",
         scenario, (unsigned long)status, (unsigned long)diag.stage,
         (unsigned long)diag.ack_mask, (unsigned long)diag.bit,
         (unsigned long)diag.scl, (unsigned long)diag.sda, (unsigned int)value,
         (unsigned long)starts, (unsigned long)stops, (unsigned long)elapsed_us,
         (unsigned long)maximum_period_us);
  return 0;
}


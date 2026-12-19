/* Link both actual production sources. GPIO is an edge/OD-drive model;
 * UART bytes enter via the real HAL callback and leave via real main Poll. */
#include "i2c2_static_diag.h"
#include "usart1_test.h"
#include "usart.h"
#include "rs485_probe_test.h"
#include "app_config.h"
/* Only the selected provider is linked; a wrong reference also fails the link. */
#if APP_AIR_MODE == APP_AIR_MODE_R8_CLOUD
#include "air780_mqtt.h"
#define SPY_RX Air780_Mqtt_RxCpltCallback
#define SPY_TX Air780_Mqtt_TxCpltCallback
#define SPY_ERROR Air780_Mqtt_ErrorCallback
#else
#include "air780_at_test.h"
#define SPY_RX Air780_AT_RxCpltCallback
#define SPY_TX Air780_AT_TxCpltCallback
#define SPY_ERROR Air780_AT_ErrorCallback
#endif
#include "i2c.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define SCL GPIO_PIN_10
#define SDA GPIO_PIN_11
#define BOTH ((uint32_t)(SCL | SDA))
#define MODE_MASK (15U << 20)
#define CHECK(expr) do { if (!(expr)) fail(#expr, __LINE__); } while (0)

GPIO_TypeDef host_gpiob, host_gpioc;
USART_TypeDef host_usart1, host_usart2, host_uart4;
UART_HandleTypeDef huart1, huart2, huart4;
I2C_HandleTypeDef hi2c2;
volatile uint32_t g_i2c2_init_status = HAL_OK;
volatile uint32_t g_ina_ready = 1U, g_ina_valid = 1U;

static const char *scenario;
static uint32_t tick, in_isr;
static uint32_t ignore_scl_low, ignore_sda_low, external_scl_low, external_sda_low;
static uint32_t gpio_enabled, deinit_count, gpio_init_count, reset_force, reset_release, i2c_disable;
static uint32_t writes, scl_edges, sda_edges, unsafe_sda_edges, sda_writes;
static uint32_t other_moder, other_otyper, other_pupdr, other_odr;
static uint8_t *rx_target;
static uint8_t *tx_active;
static uint16_t tx_size;
static uint8_t tx_snapshot[128];
static uint8_t wire[131072];
static size_t wire_size;
static uint32_t rx_arm_count, tx_start_count, tx_complete_count;
static uint32_t rs485_rx_dispatch, rs485_error_dispatch;
static uint32_t air_rx_dispatch, air_tx_dispatch, air_error_dispatch;
static void fail(const char *condition, int line);

/* The RS485 parser has its own actual-source suite. These spies verify that
 * the shared HAL callbacks route USART2 without touching USART1 state. */
void RS485_Probe_RxCpltCallback(UART_HandleTypeDef *handle)
{
  CHECK(handle == &huart2);
  rs485_rx_dispatch++;
}

void RS485_Probe_ErrorCallback(UART_HandleTypeDef *handle)
{
  CHECK(handle == &huart2);
  rs485_error_dispatch++;
}

void SPY_RX(UART_HandleTypeDef *handle)
{
  CHECK(handle == &huart4);
  air_rx_dispatch++;
}

void SPY_TX(UART_HandleTypeDef *handle)
{
  CHECK(handle == &huart4);
  air_tx_dispatch++;
}

void SPY_ERROR(UART_HandleTypeDef *handle)
{
  CHECK(handle == &huart4);
  air_error_dispatch++;
}

static void fail(const char *condition, int line)
{
  fprintf(stderr, "FAIL %s line %d: %s (state=%lu request=%lu ODR=%lX IDR=%lX blocked=%lu tick=%lu)\n",
          scenario, line, condition, (unsigned long)g_static_state,
          (unsigned long)g_static_requested, (unsigned long)(GPIOB->ODR & BOTH),
          (unsigned long)(GPIOB->IDR & BOTH), (unsigned long)g_static_blocked,
          (unsigned long)tick);
  exit(1);
}

static uint32_t expected(uint32_t state)
{
  static const uint32_t levels[4] = { BOTH, SDA, 0U, SCL };
  CHECK(state < 4U);
  return levels[state];
}

static uint32_t driven_low(uint32_t pin, uint32_t shift)
{
  return (((GPIOB->MODER >> shift) & 3U) == 1U) &&
         ((GPIOB->OTYPER & pin) != 0U) && ((GPIOB->ODR & pin) == 0U);
}

static void refresh_lines(void)
{
  uint32_t before = GPIOB->IDR & BOTH;
  uint32_t after = BOTH;
  if (external_scl_low || (driven_low(SCL, 20U) && !ignore_scl_low)) { after &= ~((uint32_t)SCL); }
  if (external_sda_low || (driven_low(SDA, 22U) && !ignore_sda_low)) { after &= ~((uint32_t)SDA); }
  if (((before ^ after) & SCL) != 0U) { scl_edges++; }
  if (((before ^ after) & SDA) != 0U)
  {
    sda_edges++;
    if (((before & SCL) != 0U) && ((after & SCL) != 0U)) { unsafe_sda_edges++; }
  }
  GPIOB->IDR = (GPIOB->IDR & ~BOTH) | after;
}

void host_clock(uint32_t operation)
{
  CHECK(in_isr == 0U);
  if (operation == 1U) { gpio_enabled = 1U; }
  else if (operation == 2U) { reset_force++; }
  else if (operation == 3U) { CHECK(reset_force == reset_release + 1U); reset_release++; }
  else if (operation == 4U) { i2c_disable++; }
  else { CHECK(0); }
}

uint32_t HAL_GetTick(void) { return tick; }
void HAL_Delay(uint32_t milliseconds)
{
  CHECK(in_isr == 0U);
  CHECK(milliseconds == 1U);
  tick += milliseconds;
  refresh_lines();
}
uint32_t HAL_RCC_GetSysClockFreq(void) { return 144000000U; }
uint32_t HAL_RCC_GetHCLKFreq(void) { return 144000000U; }
uint32_t HAL_RCC_GetPCLK1Freq(void) { return 36000000U; }
uint32_t HAL_RCC_GetPCLK2Freq(void) { return 72000000U; }

HAL_StatusTypeDef HAL_I2C_DeInit(I2C_HandleTypeDef *handle)
{
  CHECK(in_isr == 0U);
  CHECK(handle == &hi2c2);
  deinit_count++;
  /* Real MSP deinit resets only the two owned GPIO configurations. */
  GPIOB->MODER &= ~MODE_MASK;
  GPIOB->OTYPER &= ~BOTH;
  GPIOB->PUPDR &= ~MODE_MASK;
  refresh_lines();
  return HAL_OK;
}

void HAL_GPIO_Init(GPIO_TypeDef *port, GPIO_InitTypeDef *gpio)
{
  CHECK(in_isr == 0U);
  CHECK(port == GPIOB && gpio_enabled != 0U);
  CHECK(gpio->Pin == BOTH && gpio->Mode == GPIO_MODE_OUTPUT_OD);
  CHECK(gpio->Pull == GPIO_NOPULL && gpio->Speed == GPIO_SPEED_FREQ_LOW);
  CHECK((GPIOB->ODR & BOTH) == BOTH); /* Released ODR preloaded before OD mode. */
  GPIOB->MODER = (GPIOB->MODER & ~MODE_MASK) | (5U << 20);
  GPIOB->OTYPER |= BOTH;
  GPIOB->PUPDR &= ~MODE_MASK;
  gpio_init_count++;
  refresh_lines();
}

void HAL_GPIO_WritePin(GPIO_TypeDef *port, uint16_t pins, GPIO_PinState state)
{
  CHECK(in_isr == 0U);
  CHECK(port == GPIOB && gpio_enabled != 0U);
  CHECK(pins != 0U && (((uint32_t)pins & ~BOTH) == 0U));
  writes++;
  if ((pins & SDA) != 0U) { sda_writes++; }
  if (state == GPIO_PIN_SET) { port->ODR |= pins; }
  else { port->ODR &= ~((uint32_t)pins); }
  refresh_lines();
}

GPIO_PinState HAL_GPIO_ReadPin(GPIO_TypeDef *port, uint16_t pin)
{
  if (port == GPIOC)
  {
    CHECK(pin == GPIO_PIN_13);
    return (port->IDR & pin) != 0U ? GPIO_PIN_SET : GPIO_PIN_RESET;
  }
  CHECK(port == GPIOB && (pin == SCL || pin == SDA));
  refresh_lines();
  return (port->IDR & pin) != 0U ? GPIO_PIN_SET : GPIO_PIN_RESET;
}

HAL_StatusTypeDef HAL_UART_Receive_IT(UART_HandleTypeDef *handle, uint8_t *data, uint16_t length)
{
  CHECK(handle == &huart1 && data != NULL && length == 1U);
  CHECK(handle->RxState == HAL_UART_STATE_READY);
  rx_target = data;
  handle->RxState = HAL_UART_STATE_BUSY_RX;
  rx_arm_count++;
  return HAL_OK;
}

HAL_StatusTypeDef HAL_UART_Transmit_IT(UART_HandleTypeDef *handle, uint8_t *data, uint16_t length)
{
  CHECK(in_isr == 0U);
  CHECK(handle == &huart1 && tx_active == NULL && data != NULL);
  CHECK(length > 0U && length <= sizeof(tx_snapshot));
  tx_active = data;
  tx_size = length;
  memcpy(tx_snapshot, data, length);
  tx_start_count++;
  return HAL_OK;
}

uint32_t HAL_UART_GetError(UART_HandleTypeDef *handle)
{
  CHECK(handle == &huart1);
  return handle->ErrorCode;
}

static void uart_poll(void)
{
  USART1_Test_Poll(tick, 0U, 0U);
}

static void finish_tx(void)
{
  CHECK(tx_active != NULL);
  CHECK(memcmp(tx_active, tx_snapshot, tx_size) == 0); /* Queue cannot overwrite in-flight bytes. */
  CHECK(wire_size + tx_size < sizeof(wire));
  memcpy(wire + wire_size, tx_active, tx_size);
  wire_size += tx_size;
  wire[wire_size] = 0U;
  tx_active = NULL;
  tx_size = 0U;
  in_isr = 1U;
  HAL_UART_TxCpltCallback(&huart1);
  in_isr = 0U;
  tx_complete_count++;
}

static void drain_tx(void)
{
  uint32_t guard;
  for (guard = 0U; guard < 4096U; guard++)
  {
    uart_poll();
    if (tx_active == NULL) { return; }
    finish_tx();
  }
  CHECK(0);
}

static void inject_byte(uint8_t byte)
{
  uint32_t before_writes = writes;
  CHECK(rx_target != NULL && huart1.RxState == HAL_UART_STATE_BUSY_RX);
  *rx_target = byte;
  huart1.RxState = HAL_UART_STATE_READY;
  in_isr = 1U;
  HAL_UART_RxCpltCallback(&huart1);
  in_isr = 0U;
  CHECK(writes == before_writes); /* GPIO changes must happen in main, never RX ISR. */
  CHECK(huart1.RxState == HAL_UART_STATE_BUSY_RX);
}

static void inject_text(const char *text)
{
  while (*text != '\0') { inject_byte((uint8_t)*text++); }
}

static void check_other_pins(void)
{
  CHECK((GPIOB->MODER & ~MODE_MASK) == other_moder);
  CHECK((GPIOB->OTYPER & ~BOTH) == other_otyper);
  CHECK((GPIOB->PUPDR & ~MODE_MASK) == other_pupdr);
  CHECK((GPIOB->ODR & ~BOTH) == other_odr);
}

static void check_state(uint32_t state)
{
  CHECK(g_static_state == state && g_static_requested == state);
  CHECK(g_static_blocked == 0U && g_static_local_match == 1U);
  CHECK((GPIOB->ODR & BOTH) == expected(state));
  CHECK((GPIOB->IDR & BOTH) == expected(state));
  CHECK(g_static_odr == expected(state) && g_static_idr == expected(state));
  CHECK(g_ina_ready == 0U && g_ina_valid == 0U && g_i2c2_init_status == HAL_ERROR);
  check_other_pins();
}

static void command(uint32_t state)
{
  CHECK(state < 4U);
  inject_byte((uint8_t)('0' + state));
  uart_poll();
}

static void initialize(void)
{
  GPIOB->MODER = 0xA65A99A6U;
  GPIOB->OTYPER = 0x0000A5A5U;
  GPIOB->PUPDR = 0x59A66AA5U;
  GPIOB->ODR = 0x0000DA55U | BOTH;
  GPIOB->IDR = 0x00005A33U | BOTH;
  other_moder = GPIOB->MODER & ~MODE_MASK;
  other_otyper = GPIOB->OTYPER & ~BOTH;
  other_pupdr = GPIOB->PUPDR & ~MODE_MASK;
  other_odr = GPIOB->ODR & ~BOTH;
  GPIOC->IDR = 0U;
  huart1.Instance = USART1;
  huart1.RxState = HAL_UART_STATE_READY;
  huart1.ErrorCode = HAL_UART_ERROR_NONE;
  USART1->BRR = 0x271U;
  USART1_Test_Init();
  CHECK(g_uart_ready == 1U && rx_arm_count == 1U);
  I2C2_StaticDiag_Init();
  CHECK(deinit_count == 1U && gpio_init_count == 1U);
  CHECK(reset_force == 1U && reset_release == 1U && i2c_disable == 1U);
  check_state(0U);
  CHECK(unsafe_sda_edges == 0U);
  drain_tx();
  wire_size = 0U;
  wire[0] = 0U;
}

static void held(uint32_t state)
{
  uint32_t before_writes, before_edges, index;
  command(state);
  check_state(state);
  before_writes = writes;
  before_edges = scl_edges + sda_edges;
  for (index = 0U; index < 40U; index++)
  {
    tick += 1001U;
    g_ina_ready = 1U;
    g_ina_valid = 1U;
    I2C2_StaticDiag_Poll(tick);
    uart_poll();
    check_state(state);
    drain_tx();
  }
  CHECK(writes == before_writes && scl_edges + sda_edges == before_edges);
  CHECK(deinit_count == 1U && gpio_init_count == 1U);
}

static void fill_tx(void)
{
  uint32_t count = 0U;
  while (USART1_Log("Q") == HAL_OK) { count++; CHECK(count <= 65535U); }
  CHECK(count >= 1023U); /* Fill without binding this scenario to queue size. */
  uart_poll(); /* Begin an actual transfer, but do not complete its interrupt. */
  CHECK(tx_active != NULL);
}

int main(int argc, char **argv)
{
  uint32_t from, to, before_writes, before_sda_writes, before_edges, index;
  CHECK(argc == 2);
  scenario = argv[1];
  if (strcmp(scenario, "tick_wrap") == 0) { tick = 0xFFFFFFF0U; }
  initialize();

  if (strcmp(scenario, "boot_release") == 0)
  {
    CHECK(writes == 1U && scl_edges == 0U && sda_edges == 0U);
    CHECK(((GPIOB->MODER >> 20) & 15U) == 5U);
    CHECK((GPIOB->OTYPER & BOTH) == BOTH && (GPIOB->PUPDR & MODE_MASK) == 0U);
  }
  else if (sscanf_s(scenario, "transition_%u_%u", &from, &to) == 2)
  {
    CHECK(from < 4U && to < 4U);
    command(from);
    check_state(from);
    before_writes = writes;
    before_edges = scl_edges + sda_edges;
    command(to);
    check_state(to);
    CHECK(unsafe_sda_edges == 0U);
    if (from == to) { CHECK(writes == before_writes && scl_edges + sda_edges == before_edges); }
    before_writes = writes;
    before_edges = scl_edges + sda_edges;
    command(to); /* Every target also checks duplicate command idempotence. */
    check_state(to);
    CHECK(writes == before_writes && scl_edges + sda_edges == before_edges);
  }
  else if (sscanf_s(scenario, "hold_%u", &from) == 1) { held(from); }
  else if (strcmp(scenario, "scl_low_failure") == 0)
  {
    ignore_scl_low = 1U;
    before_sda_writes = sda_writes;
    before_edges = sda_edges;
    command(2U);
    CHECK(g_static_state == 4U && g_static_requested == 2U && g_static_blocked == 1U);
    CHECK(g_static_local_match == 0U && g_static_odr == SDA && g_static_idr == BOTH);
    CHECK(sda_writes == before_sda_writes && sda_edges == before_edges);
    CHECK(unsafe_sda_edges == 0U);
  }
  else if (strcmp(scenario, "scl_fault_release") == 0)
  {
    command(3U);
    ignore_scl_low = 1U;
    before_sda_writes = sda_writes;
    command(2U);
    CHECK(g_static_blocked == 1U && sda_writes == before_sda_writes);
    command(0U); /* Release remains possible despite SCL low-drive fault. */
    check_state(0U);
  }
  else if (strcmp(scenario, "sda_low_failure") == 0)
  {
    ignore_sda_low = 1U;
    command(2U);
    CHECK(g_static_state == 2U && g_static_requested == 2U && g_static_blocked == 0U);
    CHECK(g_static_odr == 0U && g_static_idr == SDA && g_static_local_match == 0U);
    CHECK(unsafe_sda_edges == 0U);
  }
  else if ((strcmp(scenario, "external_scl_low") == 0) || (strcmp(scenario, "external_sda_low") == 0))
  {
    if (strcmp(scenario, "external_scl_low") == 0) { external_scl_low = 1U; }
    else { external_sda_low = 1U; }
    refresh_lines();
    before_writes = writes;
    tick += 2000U;
    I2C2_StaticDiag_Poll(tick);
    CHECK(g_static_state == 0U && g_static_odr == BOTH && g_static_idr != BOTH);
    CHECK(g_static_local_match == 0U && g_static_blocked == 0U);
    CHECK(writes == before_writes);
  }
  else if (strcmp(scenario, "config_mismatch") == 0)
  {
    GPIOB->PUPDR |= (1U << 20);
    tick += 2000U;
    I2C2_StaticDiag_Poll(tick);
    CHECK(g_static_odr == BOTH && g_static_idr == BOTH && g_static_local_match == 0U);
    GPIOB->PUPDR &= ~MODE_MASK;
    tick += 2000U;
    I2C2_StaticDiag_Poll(tick);
    check_state(0U);
  }
  else if (strcmp(scenario, "tick_wrap") == 0)
  {
    held(2U);
    CHECK(tick < 100000U);
    CHECK(strstr((const char *)wire, "STATIC state=2") != NULL);
  }
  else if (strcmp(scenario, "uart_main_only") == 0)
  {
    before_writes = writes;
    inject_text("2\r\nx");
    CHECK(g_static_state == 0U && writes == before_writes && g_uart_rx_count == 4U);
    uart_poll();
    check_state(2U);
    CHECK(unsafe_sda_edges == 0U);
    drain_tx();
    CHECK(strstr((const char *)wire, "STATIC state=2") != NULL);
  }
  else if (strcmp(scenario, "tx_full_release") == 0)
  {
    command(2U);
    drain_tx();
    fill_tx();
    before_writes = writes;
    inject_text("ordinary\r\n0");
    CHECK(g_static_state == 2U && writes == before_writes);
    uart_poll();
    check_state(0U);
    CHECK(g_uart_tx_drop_count > 1U); /* Confirmation log dropped, action still completed. */
    drain_tx();
    USART1_Test_SetCommandHandler(NULL);
    wire_size = 0U;
    wire[0] = 0U;
    inject_text("Z");
    drain_tx();
    CHECK(wire_size == 1U && wire[0] == (uint8_t)'Z'); /* No old ordinary bytes were stranded. */
  }
  else if (strcmp(scenario, "raw_echo_handler_null") == 0)
  {
    static const char text[] = "0A\r\n";
    command(2U);
    drain_tx();
    USART1_Test_SetCommandHandler(NULL);
    wire_size = 0U;
    wire[0] = 0U;
    before_writes = writes;
    inject_text(text);
    drain_tx();
    CHECK(wire_size == sizeof(text) - 1U && memcmp(wire, text, sizeof(text) - 1U) == 0);
    check_state(2U);
    CHECK(writes == before_writes);
  }
  else if (strcmp(scenario, "uart2_callback_routing") == 0)
  {
    huart2.Instance = USART2;
    before_writes = rx_arm_count;
    HAL_UART_RxCpltCallback(&huart2);
    HAL_UART_ErrorCallback(&huart2);
    HAL_UART_TxCpltCallback(&huart2);
    CHECK(rs485_rx_dispatch == 1U && rs485_error_dispatch == 1U);
    CHECK(g_uart_rx_count == 0U && g_uart_error_count == 0U);
    CHECK(rx_arm_count == before_writes);
    inject_byte((uint8_t)'0');
    uart_poll();
    check_state(0U);
    CHECK(g_uart_rx_count == 1U);
  }
  else if (strcmp(scenario, "uart4_callback_routing") == 0)
  {
    huart4.Instance = UART4;
    before_writes = rx_arm_count;
    HAL_UART_RxCpltCallback(&huart4);
    HAL_UART_ErrorCallback(&huart4);
    HAL_UART_TxCpltCallback(&huart4);
    CHECK(air_rx_dispatch == 1U && air_tx_dispatch == 1U && air_error_dispatch == 1U);
    CHECK(rs485_rx_dispatch == 0U && rs485_error_dispatch == 0U);
    CHECK(g_uart_rx_count == 0U && g_uart_error_count == 0U);
    CHECK(rx_arm_count == before_writes);
    inject_byte((uint8_t)'0');
    uart_poll();
    check_state(0U);
    CHECK(g_uart_rx_count == 1U);
  }
  else if (strcmp(scenario, "uart_poll_budget") == 0)
  {
    for (index = 0U; index < 128U; index++) { inject_byte((uint8_t)'x'); }
    inject_byte((uint8_t)'3');
    uart_poll();
    check_state(0U); /* 129th byte cannot be processed in the first poll. */
    uart_poll();
    check_state(3U);
    CHECK(g_uart_rx_overflow == 0U);
  }
  else { CHECK(0); }

  check_other_pins();
  CHECK(deinit_count == 1U && gpio_init_count == 1U);
  CHECK(in_isr == 0U && g_uart_error_count == 0U && g_uart_rx_overflow == 0U);
  printf("PASS %s: state=%lu request=%lu ODR=%lX IDR=%lX match=%lu blocked=%lu writes=%lu edges=%lu/%lu RX=%lu TXchunks=%lu/%lu\n",
         scenario, (unsigned long)g_static_state, (unsigned long)g_static_requested,
         (unsigned long)g_static_odr, (unsigned long)g_static_idr,
         (unsigned long)g_static_local_match, (unsigned long)g_static_blocked,
         (unsigned long)writes, (unsigned long)scl_edges, (unsigned long)sda_edges,
         (unsigned long)g_uart_rx_count, (unsigned long)tx_start_count, (unsigned long)tx_complete_count);
  return 0;
}

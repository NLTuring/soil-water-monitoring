/* Non-blocking USART1 validation: periodic log plus raw byte echo.
 * RX: ISR producer, main-loop consumer. TX: main producer, ISR consumer.
 * Owns huart1 RX/TX and routes HAL callbacks for RS485 huart2 / Air huart4.
 * huart4 goes to exactly one owner chosen by APP_AIR_MODE in app_config.h. */
#include "usart1_test.h"
#include "usart.h"
#include "rs485_probe_test.h"
#include "app_config.h"
#if APP_AIR_MODE == APP_AIR_MODE_R8_CLOUD
#include "air780_mqtt.h"
#define AIR_RX_CPLT(uart)  Air780_Mqtt_RxCpltCallback(uart)
#define AIR_TX_CPLT(uart)  Air780_Mqtt_TxCpltCallback(uart)
#define AIR_ERROR(uart)    Air780_Mqtt_ErrorCallback(uart)
#else
#include "air780_at_test.h"
#define AIR_RX_CPLT(uart)  Air780_AT_RxCpltCallback(uart)
#define AIR_TX_CPLT(uart)  Air780_AT_TxCpltCallback(uart)
#define AIR_ERROR(uart)    Air780_AT_ErrorCallback(uart)
#endif
#include <stdio.h>
#include <string.h>

#define RX_QUEUE_SIZE       256U
#define TX_QUEUE_SIZE       4096U
#define TX_CHUNK_SIZE       128U
#define LOG_PERIOD_MS       1000U
#define BUTTON_DEBOUNCE_MS  20U

volatile uint32_t g_uart_ready = 0U;
volatile uint32_t g_uart_rx_count = 0U;
volatile uint32_t g_uart_tx_count = 0U;
volatile uint32_t g_uart_rx_last = 0U;
volatile uint32_t g_uart_error_count = 0U;
volatile uint32_t g_uart_last_error = 0U;
volatile uint32_t g_uart_rx_overflow = 0U;
volatile uint32_t g_uart_tx_drop_count = 0U;
volatile uint32_t g_uart_rx_rearm_fail = 0U;
volatile uint32_t g_uart_tx_start_fail = 0U;
volatile uint32_t g_uart_brr = 0U;

static uint8_t rx_byte;
static uint8_t rx_queue[RX_QUEUE_SIZE];
static volatile uint32_t rx_head = 0U;
static volatile uint32_t rx_tail = 0U;
static uint8_t tx_queue[TX_QUEUE_SIZE];
static volatile uint32_t tx_head = 0U;
static volatile uint32_t tx_tail = 0U;
static volatile uint32_t tx_busy = 0U;
static volatile uint32_t tx_active_size = 0U;
static uint32_t last_log_ms;
static uint32_t button_candidate;
static uint32_t button_stable;
static uint32_t button_changed_ms;
static USART1_CommandHandler command_handler;

void USART1_Test_SetCommandHandler(USART1_CommandHandler handler)
{
  command_handler = handler;
}

static uint32_t TX_Free(void)
{
  return (tx_tail + TX_QUEUE_SIZE - tx_head - 1U) % TX_QUEUE_SIZE;
}

/* Called only by the main loop. Publish head after the copied bytes. */
static void TX_EnqueueByte(uint8_t byte)
{
  uint32_t head = tx_head;
  tx_queue[head] = byte;
  __DMB();
  tx_head = (head + 1U) % TX_QUEUE_SIZE;
}

HAL_StatusTypeDef USART1_Log(const char *text)
{
  uint32_t length;
  uint32_t index;

  if (text == NULL)
  {
    return HAL_ERROR;
  }
  length = (uint32_t)strlen(text);
  if (length > TX_Free())
  {
    g_uart_tx_drop_count += length;
    return HAL_BUSY;
  }
  for (index = 0U; index < length; index++)
  {
    TX_EnqueueByte((uint8_t)text[index]);
  }
  return HAL_OK;
}

static void TX_Start(void)
{
  uint32_t tail;
  uint32_t length;

  if ((tx_busy != 0U) || (tx_head == tx_tail))
  {
    return;
  }
  tail = tx_tail;
  length = (tx_head >= tail) ? (tx_head - tail) : (TX_QUEUE_SIZE - tail);
  if (length > TX_CHUNK_SIZE)
  {
    length = TX_CHUNK_SIZE;
  }
  tx_active_size = length;
  tx_busy = 1U;
  __DMB();
  if (HAL_UART_Transmit_IT(&huart1, &tx_queue[tail], (uint16_t)length) != HAL_OK)
  {
    /* Keep queued bytes for the next poll; no ISR owns them on failure. */
    tx_busy = 0U;
    g_uart_tx_start_fail++;
  }
}

/* ORE ends HAL reception; FE/NE may leave an active RX transfer intact. */
static void RX_ArmIfIdle(void)
{
  if (huart1.RxState == HAL_UART_STATE_READY)
  {
    if (HAL_UART_Receive_IT(&huart1, &rx_byte, 1U) != HAL_OK)
    {
      g_uart_rx_rearm_fail++;
    }
  }
}

void USART1_Test_Init(void)
{
  char line[160];

  last_log_ms = HAL_GetTick();
  command_handler = NULL;
  button_candidate = (HAL_GPIO_ReadPin(GPIOC, GPIO_PIN_13) == GPIO_PIN_SET) ? 1U : 0U;
  button_stable = button_candidate;
  button_changed_ms = last_log_ms;
  g_uart_brr = USART1->BRR;
  RX_ArmIfIdle();
  g_uart_ready = (huart1.RxState == HAL_UART_STATE_BUSY_RX) ? 1U : 0U;

  USART1_Log("\r\n[BOOT] F407_HSI_Validation USART1 PB6=TX PB7=RX 115200 8N1\r\n");
  snprintf(line, sizeof(line), "[CLOCK] SYS=%lu HCLK=%lu PCLK1=%lu PCLK2=%lu BRR=0x%lX\r\n",
           (unsigned long)HAL_RCC_GetSysClockFreq(), (unsigned long)HAL_RCC_GetHCLKFreq(),
           (unsigned long)HAL_RCC_GetPCLK1Freq(), (unsigned long)HAL_RCC_GetPCLK2Freq(),
           (unsigned long)g_uart_brr);
  USART1_Log(line);
  USART1_Log("[TEST] USART1 RX enabled; terminal local echo OFF. Active diagnostics may reserve commands.\r\n");
  TX_Start();
}

void USART1_Test_Poll(uint32_t now_ms, uint32_t pb0_level, uint32_t sw2_pressed)
{
  char line[192];
  uint32_t tail;
  uint32_t processed = 0U;

  RX_ArmIfIdle();
  g_uart_ready = (huart1.RxState == HAL_UART_STATE_BUSY_RX) ? 1U : 0U;

  if (sw2_pressed != button_candidate)
  {
    button_candidate = sw2_pressed;
    button_changed_ms = now_ms;
  }
  if ((button_candidate != button_stable) &&
      ((uint32_t)(now_ms - button_changed_ms) >= BUTTON_DEBOUNCE_MS))
  {
    button_stable = button_candidate;
    USART1_Log(button_stable ? "\r\n[SW2] pressed\r\n" : "\r\n[SW2] released\r\n");
  }

  if ((uint32_t)(now_ms - last_log_ms) >= LOG_PERIOD_MS)
  {
    last_log_ms = now_ms;
    snprintf(line, sizeof(line),
             "\r\n[HB] ms=%lu PB0=%lu SW2=%lu RX=%lu TX=%lu ERR=%lu RX_OVF=%lu TX_DROP=%lu\r\n",
             (unsigned long)now_ms, (unsigned long)pb0_level, (unsigned long)button_stable,
             (unsigned long)g_uart_rx_count, (unsigned long)g_uart_tx_count,
             (unsigned long)g_uart_error_count, (unsigned long)g_uart_rx_overflow,
             (unsigned long)g_uart_tx_drop_count);
    USART1_Log(line);
  }

  /* Commands can execute even while log TX is full. Unhandled echo bytes
   * remain queued until there is room. Bound work to 128 RX bytes per poll. */
  while ((rx_tail != rx_head) && (processed < 128U))
  {
    tail = rx_tail;
    if ((command_handler == NULL) || (command_handler(rx_queue[tail]) == 0U))
    {
      if (TX_Free() == 0U) { break; }
      TX_EnqueueByte(rx_queue[tail]);
    }
    __DMB();
    rx_tail = (tail + 1U) % RX_QUEUE_SIZE;
    processed++;
  }
  TX_Start();
}

void HAL_UART_RxCpltCallback(UART_HandleTypeDef *uartHandle)
{
  uint32_t head;
  uint32_t next;

  if (uartHandle->Instance == UART4)
  {
    AIR_RX_CPLT(uartHandle);
    return;
  }
  if (uartHandle->Instance == USART2)
  {
    RS485_Probe_RxCpltCallback(uartHandle);
    return;
  }
  if (uartHandle->Instance != USART1)
  {
    return;
  }
  g_uart_rx_count++;
  g_uart_rx_last = rx_byte;
  head = rx_head;
  next = (head + 1U) % RX_QUEUE_SIZE;
  if (next == rx_tail)
  {
    g_uart_rx_overflow++;
  }
  else
  {
    rx_queue[head] = rx_byte;
    __DMB();
    rx_head = next;
  }
  /* In HAL's error path RxCplt runs before ErrorCallback. Re-arming here
   * would clear ErrorCode too early (including ORE). Let ErrorCallback do
   * it after HAL has classified and reported the error. */
  if (HAL_UART_GetError(uartHandle) == HAL_UART_ERROR_NONE)
  {
    RX_ArmIfIdle();
  }
}

void HAL_UART_TxCpltCallback(UART_HandleTypeDef *uartHandle)
{
  if (uartHandle->Instance == UART4)
  {
    AIR_TX_CPLT(uartHandle);
    return;
  }
  if (uartHandle->Instance == USART1)
  {
    tx_tail = (tx_tail + tx_active_size) % TX_QUEUE_SIZE;
    g_uart_tx_count += tx_active_size;
    __DMB();
    tx_busy = 0U;
  }
}

void HAL_UART_ErrorCallback(UART_HandleTypeDef *uartHandle)
{
  if (uartHandle->Instance == UART4)
  {
    AIR_ERROR(uartHandle);
    return;
  }
  if (uartHandle->Instance == USART2)
  {
    RS485_Probe_ErrorCallback(uartHandle);
    return;
  }
  if (uartHandle->Instance == USART1)
  {
    g_uart_error_count++;
    g_uart_last_error = HAL_UART_GetError(uartHandle);
    RX_ArmIfIdle();
  }
}

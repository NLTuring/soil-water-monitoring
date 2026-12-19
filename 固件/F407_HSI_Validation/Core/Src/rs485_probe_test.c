/* Read-only first test for the CN4 soil probe. USART2 and its IRQ are owned by
 * usart.c; USART1 carries the diagnostic text. No register writes or address
 * scans are issued. The receive ISR only queues bytes, then re-arms reception. */
#include "rs485_probe_test.h"
#include "usart.h"
#include "usart1_test.h"
#include <stdio.h>

#define PROBE_ADDRESS         1U
#define STARTUP_MS            3000U
#define REQUEST_PERIOD_MS     2000U
#define RESPONSE_TIMEOUT_MS   500U
/* 4800 8N1: four complete characters take 8.34 ms. Round up generously. */
#define FRAME_GAP_MS          12U
#define RX_QUEUE_SIZE         128U
#define RX_FRAME_SIZE         64U
#define TX_TIMEOUT_MS         100U

volatile uint32_t g_rs485_ready, g_rs485_valid;
volatile uint32_t g_rs485_request_count, g_rs485_sample_count;
volatile uint32_t g_rs485_error_count, g_rs485_timeout_count;
volatile uint32_t g_rs485_crc_error_count, g_rs485_exception_count;
volatile uint32_t g_rs485_uart_error_count, g_rs485_last_uart_error;
volatile uint32_t g_rs485_rx_overflow, g_rs485_rx_rearm_fail;
volatile uint32_t g_rs485_rx_count, g_rs485_echo_discard_count;
volatile uint32_t g_rs485_last_status, g_rs485_last_rx_len;
volatile uint32_t g_rs485_last_exception, g_rs485_sample_ms;
volatile uint32_t g_rs485_water_x10, g_rs485_ec_uScm, g_rs485_ph_x10;
volatile int32_t g_rs485_temperature_x10;

typedef struct
{
  uint8_t byte;
  uint32_t ms;
} RxEntry;

/* One producer (USART2 IRQ), one consumer (main). Both publication indices and
 * entry fields are volatile; naturally aligned 32-bit indices are atomic on
 * Cortex-M4. No interrupt masking or logging is needed to transfer ownership. */
static volatile RxEntry rx_queue[RX_QUEUE_SIZE];
static volatile uint32_t rx_head, rx_tail;
static volatile uint32_t tx_active;
static uint8_t rx_byte;
static uint8_t frame[RX_FRAME_SIZE];
static uint32_t frame_len, frame_last_ms;
static uint32_t last_attempt_ms, attempt_delay_ms, response_start_ms;
static uint32_t waiting_response;
static uint32_t uart_error_at_start, overflow_at_start, rearm_fail_at_start;

static uint16_t CRC16(const uint8_t *bytes, uint32_t count)
{
  uint16_t crc = 0xFFFFU;
  uint32_t i, bit;
  for (i = 0U; i < count; i++)
  {
    crc ^= bytes[i];
    for (bit = 0U; bit < 8U; bit++)
    {
      crc = (crc & 1U) ? (uint16_t)((crc >> 1) ^ 0xA001U)
                       : (uint16_t)(crc >> 1);
    }
  }
  return crc;
}

static uint16_t ReadBE16(const uint8_t *bytes)
{
  return (uint16_t)(((uint16_t)bytes[0] << 8) | bytes[1]);
}

static void LogHex(const char *name, const uint8_t *bytes, uint32_t count)
{
  char line[240];
  uint32_t i, used;
  int written;
  written = snprintf(line, sizeof(line), "[RS485] %s len=%lu:", name,
                     (unsigned long)count);
  used = (written > 0) ? (uint32_t)written : 0U;
  for (i = 0U; i < count && used + 5U < sizeof(line); i++)
  {
    written = snprintf(&line[used], sizeof(line) - used, " %02X",
                       (unsigned int)bytes[i]);
    if (written > 0) used += (uint32_t)written;
  }
  if (count == 0U && used + 4U < sizeof(line))
  {
    line[used++] = ' ';
    line[used++] = '-';
    line[used++] = '-';
  }
  line[used++] = '\r';
  line[used++] = '\n';
  line[used] = '\0';
  (void)USART1_Log(line);
}

static void ArmReceive(void)
{
  HAL_StatusTypeDef status;
  if (huart2.RxState == HAL_UART_STATE_READY)
  {
    status = HAL_UART_Receive_IT(&huart2, &rx_byte, 1U);
    if (status != HAL_OK)
    {
      g_rs485_rx_rearm_fail++;
      g_rs485_last_status = (uint32_t)status;
      g_rs485_ready = 0U;
      return;
    }
  }
  g_rs485_ready = (huart2.RxState == HAL_UART_STATE_BUSY_RX) ? 1U : 0U;
}

static void Failed(const char *reason)
{
  char line[220];
  waiting_response = 0U;
  g_rs485_valid = 0U;
  g_rs485_error_count++;
  g_rs485_last_rx_len = frame_len;
  LogHex("RX", frame, frame_len);
  snprintf(line, sizeof(line),
           "[RS485] FAIL %s valid=0 request=%lu good=%lu errors=%lu status=%lu uart=0x%lX overflow=%lu rearm=%lu exception=0x%02lX\r\n",
           reason, (unsigned long)g_rs485_request_count,
           (unsigned long)g_rs485_sample_count,
           (unsigned long)g_rs485_error_count,
           (unsigned long)g_rs485_last_status,
           (unsigned long)g_rs485_last_uart_error,
           (unsigned long)g_rs485_rx_overflow,
           (unsigned long)g_rs485_rx_rearm_fail,
           (unsigned long)g_rs485_last_exception);
  (void)USART1_Log(line);
}

static uint32_t ReceiveFault(void)
{
  if (g_rs485_rx_overflow != overflow_at_start)
  {
    Failed("overflow");
    return 1U;
  }
  if (g_rs485_uart_error_count != uart_error_at_start ||
      g_rs485_rx_rearm_fail != rearm_fail_at_start)
  {
    Failed("UART");
    return 1U;
  }
  return 0U;
}

static void CompleteFrame(void)
{
  uint16_t crc, received_crc, raw_temperature;
  uint32_t abs_temperature;
  int32_t temperature;
  char line[196];
  if (ReceiveFault()) return;
  if (frame_len < 5U)
  {
    Failed("LEN");
    return;
  }
  crc = CRC16(frame, frame_len - 2U);
  received_crc = (uint16_t)(frame[frame_len - 2U] |
                          ((uint16_t)frame[frame_len - 1U] << 8));
  if (crc != received_crc)
  {
    g_rs485_crc_error_count++;
    Failed("CRC");
    return;
  }
  if (frame[0] != PROBE_ADDRESS)
  {
    Failed("ADDR");
    return;
  }
  if (frame[1] == 0x83U)
  {
    if (frame_len != 5U)
    {
      Failed("LEN");
      return;
    }
    g_rs485_last_exception = frame[2];
    g_rs485_exception_count++;
    Failed("EXCEPTION");
    return;
  }
  if (frame[1] != 0x03U)
  {
    Failed("FUNC");
    return;
  }
  if (frame_len != 13U || frame[2] != 8U)
  {
    Failed("LEN");
    return;
  }

  raw_temperature = ReadBE16(&frame[5]);
  temperature = (raw_temperature & 0x8000U) ?
                ((int32_t)raw_temperature - 65536L) : (int32_t)raw_temperature;
  g_rs485_water_x10 = ReadBE16(&frame[3]);
  g_rs485_temperature_x10 = temperature;
  g_rs485_ec_uScm = ReadBE16(&frame[7]);
  g_rs485_ph_x10 = ReadBE16(&frame[9]);
  g_rs485_sample_ms = frame_last_ms;
  g_rs485_last_rx_len = frame_len;
  g_rs485_sample_count++;
  g_rs485_valid = 1U;
  waiting_response = 0U;
  abs_temperature = (uint32_t)((temperature < 0) ? -temperature : temperature);
  LogHex("RX", frame, frame_len);
  snprintf(line, sizeof(line),
           "[RS485] OK n=%lu valid=1 water=%lu.%lu%% temp=%s%lu.%luC EC=%luuS/cm pH=%lu.%lu\r\n",
           (unsigned long)g_rs485_sample_count,
           (unsigned long)(g_rs485_water_x10 / 10U),
           (unsigned long)(g_rs485_water_x10 % 10U),
           (temperature < 0) ? "-" : "",
           (unsigned long)(abs_temperature / 10U),
           (unsigned long)(abs_temperature % 10U),
           (unsigned long)g_rs485_ec_uScm,
           (unsigned long)(g_rs485_ph_x10 / 10U),
           (unsigned long)(g_rs485_ph_x10 % 10U));
  (void)USART1_Log(line);
}

static void StartRequest(uint32_t now_ms)
{
  /* Default address 1, function 03, registers 0000..0003; CRC low byte first. */
  static const uint8_t request[8] = {0x01U, 0x03U, 0x00U, 0x00U,
                                    0x00U, 0x04U, 0x44U, 0x09U};
  HAL_StatusTypeDef status;
  last_attempt_ms = now_ms;
  attempt_delay_ms = REQUEST_PERIOD_MS;
  g_rs485_valid = 0U;
  g_rs485_last_exception = 0U;
  frame_len = 0U;
  g_rs485_last_rx_len = 0U;

  /* Ignore stale bytes and transmit echo before taking the fault baselines.
   * Reception is already armed while /RE is disabled by the direction pin. */
  tx_active = 1U;
  rx_tail = rx_head;
  uart_error_at_start = g_rs485_uart_error_count;
  overflow_at_start = g_rs485_rx_overflow;
  rearm_fail_at_start = g_rs485_rx_rearm_fail;
  if (g_rs485_uart_init_status != (uint32_t)HAL_OK)
  {
    tx_active = 0U;
    g_rs485_last_status = g_rs485_uart_init_status;
    Failed("UART_INIT");
    return;
  }
  ArmReceive();
  if (!g_rs485_ready || g_rs485_rx_rearm_fail != rearm_fail_at_start)
  {
    tx_active = 0U;
    Failed("UART_RX_ARM");
    return;
  }
  g_rs485_request_count++;
  LogHex("TX", request, sizeof(request));
  HAL_GPIO_WritePin(GPIOD, GPIO_PIN_4, GPIO_PIN_SET);
  HAL_Delay(1U);
  status = HAL_UART_Transmit(&huart2, (uint8_t *)request,
                            (uint16_t)sizeof(request), TX_TIMEOUT_MS);
  g_rs485_last_status = (uint32_t)status;
  response_start_ms = HAL_GetTick();
  waiting_response = (status == HAL_OK) ? 1U : 0U;

  /* The local HAL waits for TC, including the final stop bit, before HAL_OK.
   * Clear filtering BEFORE releasing DE so even the first immediate reply byte
   * can enter the already-armed receiver. Never flush after this transition. */
  tx_active = 0U;
  HAL_GPIO_WritePin(GPIOD, GPIO_PIN_4, GPIO_PIN_RESET);
  if (status != HAL_OK) Failed("UART_TX");
}

void RS485_Probe_Init(void)
{
  HAL_GPIO_WritePin(GPIOD, GPIO_PIN_4, GPIO_PIN_RESET);
  tx_active = 0U;
  rx_head = 0U;
  rx_tail = 0U;
  frame_len = 0U;
  frame_last_ms = 0U;
  waiting_response = 0U;
  g_rs485_ready = g_rs485_valid = 0U;
  g_rs485_request_count = g_rs485_sample_count = 0U;
  g_rs485_error_count = g_rs485_timeout_count = 0U;
  g_rs485_crc_error_count = g_rs485_exception_count = 0U;
  g_rs485_uart_error_count = g_rs485_last_uart_error = 0U;
  g_rs485_rx_overflow = g_rs485_rx_rearm_fail = 0U;
  g_rs485_rx_count = g_rs485_echo_discard_count = 0U;
  g_rs485_last_status = g_rs485_uart_init_status;
  g_rs485_last_rx_len = g_rs485_last_exception = g_rs485_sample_ms = 0U;
  g_rs485_water_x10 = g_rs485_ec_uScm = g_rs485_ph_x10 = 0U;
  g_rs485_temperature_x10 = 0;
  last_attempt_ms = HAL_GetTick();
  attempt_delay_ms = STARTUP_MS;
  (void)USART1_Log("[RS485] TEST R5: CN4 soil probe USART2 PA2/PA3 DE=PD4 4800 8N1 addr=1\r\n");
  (void)USART1_Log("[RS485] read only reg=0000 count=4; first TX after 3s, period=2s, timeout=500ms\r\n");
  if (g_rs485_uart_init_status == (uint32_t)HAL_OK) ArmReceive();
}

void RS485_Probe_Poll(uint32_t now_ms)
{
  uint32_t tail, byte_ms, budget;
  uint8_t byte;
  if (!waiting_response)
  {
    /* The next request owns a new frame; idle traffic is not a sample. */
    rx_tail = rx_head;
    if ((uint32_t)(now_ms - last_attempt_ms) >= attempt_delay_ms)
      StartRequest(now_ms);
    return;
  }
  if (ReceiveFault()) return;
  budget = RX_QUEUE_SIZE;
  while (rx_tail != rx_head && budget > 0U)
  {
    budget--;
    tail = rx_tail;
    byte = rx_queue[tail].byte;
    byte_ms = rx_queue[tail].ms;
    rx_tail = (tail + 1U) % RX_QUEUE_SIZE;
    /* Preserve arrival times: a delayed main loop cannot merge two frames or
     * accept data arriving after the 500 ms response deadline. */
    if (frame_len > 0U && (uint32_t)(byte_ms - frame_last_ms) >= FRAME_GAP_MS)
    {
      CompleteFrame();
      return;
    }
    if ((uint32_t)(byte_ms - response_start_ms) >= RESPONSE_TIMEOUT_MS)
    {
      g_rs485_timeout_count++;
      Failed("TIMEOUT");
      return;
    }
    if (frame_len >= RX_FRAME_SIZE)
    {
      g_rs485_rx_overflow++;
      Failed("overflow");
      return;
    }
    frame[frame_len++] = byte;
    frame_last_ms = byte_ms;
  }
  if (ReceiveFault()) return;
  /* An RX IRQ can run after the caller sampled now_ms, including exactly on a
   * SysTick edge. A byte timestamp one tick in the future is not a huge gap. */
  if (frame_len > 0U &&
      (uint32_t)(now_ms - frame_last_ms) < 0x80000000UL &&
      (uint32_t)(now_ms - frame_last_ms) >= FRAME_GAP_MS)
  {
    CompleteFrame();
    return;
  }
  if ((uint32_t)(now_ms - response_start_ms) >= RESPONSE_TIMEOUT_MS)
  {
    g_rs485_timeout_count++;
    Failed("TIMEOUT");
  }
}

void RS485_Probe_RxCpltCallback(UART_HandleTypeDef *uart)
{
  uint32_t head, next;
  if (uart->Instance != USART2) return;
  g_rs485_rx_count++;
  if (tx_active)
  {
    g_rs485_echo_discard_count++;
  }
  else
  {
    head = rx_head;
    next = (head + 1U) % RX_QUEUE_SIZE;
    if (next == rx_tail)
    {
      g_rs485_rx_overflow++;
    }
    else
    {
      rx_queue[head].byte = rx_byte;
      rx_queue[head].ms = HAL_GetTick();
      rx_head = next;
    }
  }
  /* HAL may call RxCplt before classifying FE/NE/ORE. Re-arming here would clear
   * ErrorCode and hide that error from HAL's subsequent ErrorCallback path. */
  if (HAL_UART_GetError(uart) == HAL_UART_ERROR_NONE) ArmReceive();
}

void RS485_Probe_ErrorCallback(UART_HandleTypeDef *uart)
{
  if (uart->Instance != USART2) return;
  g_rs485_uart_error_count++;
  g_rs485_last_uart_error = HAL_UART_GetError(uart);
  /* For ORE/complete errored transfers HAL sets READY before this callback;
   * a recoverable error may leave BUSY_RX, which ArmReceive leaves in place. */
  ArmReceive();
}

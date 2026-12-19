/* Isolated T2: HSI 144 MHz / SDIO 36 MHz kernel / polling SD card stress tests. */
#include "main.h"
#include "tf_board.h"
#include "tf_disk.h"
#include "tf_test.h"
#include "tf_t2.h"
#include <stdio.h>
#include <string.h>
UART_HandleTypeDef huart1;
volatile uint32_t g_fatal_stage, g_uart_errors, g_uart_drops;
static volatile uint8_t rx_fifo[64];
static volatile uint32_t rx_write, rx_read;
static FATFS filesystem;
static uint8_t mounted;
static char line[256];
static uint32_t status_ms;
/* Bus modes: SDIO_CK = 36 MHz / (div + 2). Mode 1 reproduces T1 apart from multi-block. */
typedef struct { uint32_t width, div; uint8_t multi; const char *label; } BusMode;
static const BusMode modes[] = {
  { 1U, 7U, 0U, "1-bit 4MHz single-block (T1 baseline)" },
  { 4U, 7U, 1U, "4-bit 4MHz multi-block" },
  { 4U, 2U, 1U, "4-bit 9MHz multi-block" },
  { 4U, 1U, 1U, "4-bit 12MHz multi-block" },
};
#define MODE_COUNT (sizeof(modes) / sizeof(modes[0]))
static uint32_t mode = 0U;
void Error_Handler(void) { __disable_irq(); while (1) {} }
void HAL_MspInit(void) { __HAL_RCC_SYSCFG_CLK_ENABLE(); __HAL_RCC_PWR_CLK_ENABLE(); }
static void Clock_Init(void)
{
  RCC_OscInitTypeDef osc = {0}; RCC_ClkInitTypeDef clk = {0};
  __HAL_RCC_PWR_CLK_ENABLE(); __HAL_PWR_VOLTAGESCALING_CONFIG(PWR_REGULATOR_VOLTAGE_SCALE1);
  osc.OscillatorType = RCC_OSCILLATORTYPE_HSI; osc.HSIState = RCC_HSI_ON;
  osc.HSICalibrationValue = RCC_HSICALIBRATION_DEFAULT;
  osc.PLL.PLLState = RCC_PLL_ON; osc.PLL.PLLSource = RCC_PLLSOURCE_HSI;
  osc.PLL.PLLM = 10U; osc.PLL.PLLN = 180U;
  osc.PLL.PLLP = RCC_PLLP_DIV2; osc.PLL.PLLQ = 8U; /* VCO288 / 8 = SDIO36, HSI margin. */
  if (HAL_RCC_OscConfig(&osc) != HAL_OK) { g_fatal_stage = 1U; Error_Handler(); }
  clk.ClockType = RCC_CLOCKTYPE_SYSCLK | RCC_CLOCKTYPE_HCLK | RCC_CLOCKTYPE_PCLK1 | RCC_CLOCKTYPE_PCLK2;
  clk.SYSCLKSource = RCC_SYSCLKSOURCE_PLLCLK; clk.AHBCLKDivider = RCC_SYSCLK_DIV1;
  clk.APB1CLKDivider = RCC_HCLK_DIV4; clk.APB2CLKDivider = RCC_HCLK_DIV2;
  if (HAL_RCC_ClockConfig(&clk, FLASH_LATENCY_5) != HAL_OK) { g_fatal_stage = 2U; Error_Handler(); }
}
static void UART_Init(void)
{
  GPIO_InitTypeDef g = {0};
  __HAL_RCC_GPIOB_CLK_ENABLE(); __HAL_RCC_USART1_CLK_ENABLE();
  g.Pin = TF_UART_PINS; g.Mode = GPIO_MODE_AF_PP; g.Pull = GPIO_PULLUP;
  g.Speed = GPIO_SPEED_FREQ_VERY_HIGH; g.Alternate = TF_UART_AF; HAL_GPIO_Init(TF_UART_PORT, &g);
  huart1.Instance = USART1; huart1.Init.BaudRate = 115200U;
  huart1.Init.WordLength = UART_WORDLENGTH_8B; huart1.Init.StopBits = UART_STOPBITS_1;
  huart1.Init.Parity = UART_PARITY_NONE; huart1.Init.Mode = UART_MODE_TX_RX;
  huart1.Init.HwFlowCtl = UART_HWCONTROL_NONE; huart1.Init.OverSampling = UART_OVERSAMPLING_16;
  if (HAL_UART_Init(&huart1) != HAL_OK) { g_fatal_stage = 3U; Error_Handler(); }
  HAL_NVIC_SetPriority(USART1_IRQn, 5U, 0U); HAL_NVIC_EnableIRQ(USART1_IRQn);
  __HAL_UART_ENABLE_IT(&huart1, UART_IT_RXNE);
}
void TF_UART_IRQHandler(void)
{
  uint32_t sr = USART1->SR;
  if (sr & (USART_SR_RXNE | USART_SR_ORE | USART_SR_FE | USART_SR_NE | USART_SR_PE)) {
    uint8_t ch = (uint8_t)USART1->DR;
    if (sr & (USART_SR_ORE | USART_SR_FE | USART_SR_NE | USART_SR_PE)) g_uart_errors++;
    if (sr & USART_SR_RXNE) {
      uint32_t next = (rx_write + 1U) & 63U;
      if (next != rx_read) { rx_fifo[rx_write] = ch; rx_write = next; } else g_uart_drops++;
    }
  }
}
void TF_Log(const char *text)
{
  if (HAL_UART_Transmit(&huart1, (uint8_t *)text, (uint16_t)strlen(text), 250U) != HAL_OK) g_uart_errors++;
}
/* Long tests stop at the next check when any byte arrives; CR/LF from the terminal are ignored. */
static uint8_t KeyPending(void)
{
  while (rx_read != rx_write) {
    uint8_t ch = rx_fifo[rx_read];
    rx_read = (rx_read + 1U) & 63U;
    if (ch != '\r' && ch != '\n') return 1U;
  }
  return 0U;
}
/* Microseconds accumulated from the DWT cycle counter. CYCCNT wraps every ~29.8 s at 144 MHz,
 * so this stays exact only if called at least that often; tf_t2.c calls it every 4 KiB chunk.
 * The 32-bit result wraps after ~71 min; unsigned differences of shorter intervals stay valid. */
static uint32_t cyc_last, cyc_rem, cyc_per_us, us_total;
static uint32_t Micros(void)
{
  uint32_t now = DWT->CYCCNT, d = now - cyc_last;
  cyc_last = now;
  us_total += d / cyc_per_us; cyc_rem += d % cyc_per_us;
  if (cyc_rem >= cyc_per_us) { us_total++; cyc_rem -= cyc_per_us; }
  return us_total;
}
static void Micros_Init(void)
{
  cyc_per_us = SystemCoreClock / 1000000U;
  CoreDebug->DEMCR |= CoreDebug_DEMCR_TRCENA_Msk; DWT->CYCCNT = 0U; DWT->CTRL |= DWT_CTRL_CYCCNTENA_Msk;
  cyc_last = 0U; cyc_rem = 0U; us_total = 0U;
}
static void Help(void)
{
  TF_Log("[HELP] i=init+mount  m=next bus mode then i  w=T1 16KiB test  r=re-check T1 file\r\n"
    "[HELP] b=4MiB speed test  v=verify all T2/TK files (after power cycle)  e=endurance loop (key stops)\r\n"
    "[HELP] c=capacity: fill with TK files until 512MiB free, then re-read all (hours; key stops a phase)  s=status  h=help\r\n"
    "[SAFE] Only new T2nnnnnn/TKnnnnnn/TFVnnnnn files. No formatting, raw-sector writes, overwriting or deletion.\r\n"
    "[CARD] FAT16/FAT32 supported; exFAT is not enabled. Power off before card changes, then i.\r\n");
}
static void Status(void)
{
  const TF_TestState *s = TF_TestStatus();
  const TF_T2Stats *t = TF_T2Status();
  snprintf(line, sizeof(line), "[STATUS] ready=%u mount=%u mode=%lu CD_PD3=%u HALerr=%08lX ioerr=%lu uarterr=%lu drops=%lu T1file=%s T1pass=%u\r\n",
    (unsigned)TF_DiskReady(), (unsigned)mounted, (unsigned long)(mode + 1U), (unsigned)HAL_GPIO_ReadPin(GPIOD, GPIO_PIN_3),
    (unsigned long)g_tf_last_hal_error, (unsigned long)g_tf_io_errors,
    (unsigned long)g_uart_errors, (unsigned long)g_uart_drops,
    s->owned ? s->name : "NONE", (unsigned)s->passed);
  TF_Log(line);
  snprintf(line, sizeof(line), "[STATUS] T2 ok=%lu bad=%lu worst_chunk=%lums endure_rounds=%lu endure_fail=%lu scan_ok=%lu scan_bad=%lu\r\n",
    (unsigned long)t->files_ok, (unsigned long)t->files_bad, (unsigned long)(t->worst_write_us / 1000U),
    (unsigned long)t->endure_rounds, (unsigned long)t->endure_fail, (unsigned long)t->scan_ok, (unsigned long)t->scan_bad);
  TF_Log(line);
}
static void RootList(void)
{
  DIR dir; FILINFO info; FRESULT result; uint32_t n = 0U, total = 0U;
  result = f_opendir(&dir, "0:/");
  if (result != FR_OK) { snprintf(line, sizeof(line), "[ROOT] open FR=%u\r\n", (unsigned)result); TF_Log(line); return; }
  while (1) {
    result = f_readdir(&dir, &info);
    if (result != FR_OK || info.fname[0] == '\0') break;
    if (n < 12U) {
      snprintf(line, sizeof(line), "[ROOT] %s %s size=%lu\r\n", (info.fattrib & AM_DIR) ? "DIR " : "FILE", info.fname, (unsigned long)info.fsize);
      TF_Log(line); n++;
    }
    total++;
  }
  (void)f_closedir(&dir);
  snprintf(line, sizeof(line), "[ROOT] read-only listing shown=%lu total=%lu FR=%u\r\n", (unsigned long)n, (unsigned long)total, (unsigned)result); TF_Log(line);
}
static void FreeSpace(void)
{
  FATFS *fs; DWORD clusters; FRESULT result = f_getfree("0:", &clusters, &fs);
  if (result == FR_OK)
    snprintf(line, sizeof(line), "[FREE] free_MiB=%lu total_MiB=%lu cluster_KiB=%lu FR=0\r\n",
      (unsigned long)(((uint64_t)clusters * fs->csize) / 2048U),
      (unsigned long)(((uint64_t)(fs->n_fatent - 2U) * fs->csize) / 2048U), (unsigned long)(fs->csize / 2U));
  else snprintf(line, sizeof(line), "[FREE] FR=%u\r\n", (unsigned)result);
  TF_Log(line);
}
static void InitCard(void)
{
  HAL_SD_CardInfoTypeDef info; HAL_SD_CardCIDTypeDef cid;
  const BusMode *m = &modes[mode];
  FRESULT result;
  mounted = 0U;
  (void)f_mount(NULL, "0:", 0U); TF_TestReset(TF_Log);
  snprintf(line, sizeof(line), "[INIT] mode=%lu %s; SDIO_CK=%luHz nominal; identification ~281kHz. No card writes.\r\n",
    (unsigned long)(mode + 1U), m->label, (unsigned long)(36000000UL / (m->div + 2U))); TF_Log(line);
  if (!TF_DiskInit(m->width, m->div, m->multi)) {
    snprintf(line, sizeof(line), "[INIT] SD FAIL mode=%lu HALerr=%08lX; m selects another mode, then i.\r\n",
      (unsigned long)(mode + 1U), (unsigned long)g_tf_last_hal_error); TF_Log(line); Status(); return;
  }
  if (HAL_SD_GetCardInfo(&hsd, &info) == HAL_OK) {
    snprintf(line, sizeof(line), "[CARD] type=%lu version=%lu class=%lu sectors=%lu sector_bytes=%lu capacity_MiB=%lu RCA=%lu\r\n",
      (unsigned long)info.CardType, (unsigned long)info.CardVersion, (unsigned long)info.Class,
      (unsigned long)info.LogBlockNbr, (unsigned long)info.LogBlockSize,
      (unsigned long)(info.LogBlockNbr / 2048U), (unsigned long)info.RelCardAdd); TF_Log(line);
  }
  if (HAL_SD_GetCardCID(&hsd, &cid) == HAL_OK) {
    snprintf(line, sizeof(line), "[CID] MID=%02X OEM=%04X NAME_HEX=%08lX%02X REV=%02X SN=%08lX DATE=%04X\r\n",
      (unsigned)cid.ManufacturerID, (unsigned)cid.OEM_AppliID, (unsigned long)cid.ProdName1,
      (unsigned)cid.ProdName2, (unsigned)cid.ProdRev, (unsigned long)cid.ProdSN, (unsigned)cid.ManufactDate); TF_Log(line);
  }
  result = f_mount(&filesystem, "0:", 1U);
  snprintf(line, sizeof(line), "[MOUNT] FR=%u (0=OK,13=no supported filesystem); formatting disabled\r\n", (unsigned)result); TF_Log(line);
  if (result == FR_OK) { mounted = 1U; RootList(); FreeSpace(); TF_T2Mounted(); }
  Status();
}
static uint8_t Ready(void)
{
  if (mounted && TF_DiskCheck()) return 1U;
  mounted = 0U; TF_Log("[TF] REFUSED: card not ready/mounted; fix card then i.\r\n"); Status(); return 0U;
}
static void After(void)
{
  if (!TF_DiskReady()) {
    mounted = 0U;
    snprintf(line, sizeof(line), "[CARD] I/O error HALerr=%08lX (0x10 TX underrun / 0x20 RX overrun = bus too fast for polling; 0x02/0x08 = CRC/timeout, check wiring). i required.\r\n",
      (unsigned long)g_tf_last_hal_error); TF_Log(line);
  }
  Status();
}
static void Command(uint8_t ch)
{
  if (ch >= 'A' && ch <= 'Z') ch = (uint8_t)(ch + ('a' - 'A'));
  switch (ch) {
    case 'i': InitCard(); break;
    case 's': Status(); break;
    case 'h': case '?': Help(); break;
    case 'm':
      mode = (mode + 1U) % MODE_COUNT; mounted = 0U;
      snprintf(line, sizeof(line), "[MODE] next mode=%lu %s; send i to apply\r\n", (unsigned long)(mode + 1U), modes[mode].label);
      TF_Log(line); break;
    case 'w': case 'r':
      if (!Ready()) break;
      if (ch == 'w') (void)TF_TestCreate(HAL_GetTick() ^ 0x54F00001UL); else (void)TF_TestVerify();
      After(); break;
    case 'b':
      if (!Ready()) break;
      snprintf(line, sizeof(line), "[SPEED] mode=%lu %s, %lu bytes\r\n", (unsigned long)(mode + 1U), modes[mode].label, (unsigned long)TF_T2_SPEED_BYTES);
      TF_Log(line);
      (void)TF_T2WriteVerify("T2", TF_T2_SPEED_BYTES, DWT->CYCCNT ^ 0x7B2F0001UL, 1U); After(); break;
    case 'v': if (!Ready()) break; (void)TF_T2Scan(); After(); break;
    case 'e': if (!Ready()) break; (void)TF_T2Endure(DWT->CYCCNT ^ 0x3E6D0001UL); After(); break;
    case 'c': if (!Ready()) break; (void)TF_T2Capacity(DWT->CYCCNT ^ 0x1CA90001UL); FreeSpace(); After(); break;
    default: break;
  }
}
int main(void)
{
  GPIO_InitTypeDef g = {0};
  HAL_Init(); Clock_Init(); UART_Init(); Micros_Init();
  __HAL_RCC_GPIOD_CLK_ENABLE(); g.Pin = GPIO_PIN_3; g.Mode = GPIO_MODE_INPUT;
  g.Pull = GPIO_PULLUP; HAL_GPIO_Init(GPIOD, &g); /* Diagnostic only; not a mount gate. */
  TF_T2Reset(TF_Log, KeyPending, Micros);
  TF_Log("\r\n[BOOT] F407_TF_Validation T2 / USART1 PB6 TX PB7 RX / 115200 8N1\r\n"
    "[CLOCK] HSI PLL M10 N180 P2 Q8: SYS144 APB1=36 APB2=72 SDIO=36MHz nominal\r\n"
    "[PINS] PC8=D0 PC9=D1 PC10=D2 PC11=D3 PC12=CLK PD2=CMD PD3=CD(diagnostic)\r\n");
  Help(); HAL_Delay(300U); InitCard(); status_ms = HAL_GetTick();
  while (1) {
    if (rx_read != rx_write) {
      uint8_t ch = rx_fifo[rx_read]; rx_read = (rx_read + 1U) & 63U; Command(ch);
      status_ms = HAL_GetTick();
    }
    /* Status every 30 s (T1 used 5 s) keeps idle logs short. */
    if (HAL_GetTick() - status_ms >= 30000U) {
      status_ms = HAL_GetTick();
      if (mounted && !TF_DiskCheck()) { mounted = 0U; TF_Log("[CARD] communication lost; i required after correction.\r\n"); }
      Status();
    }
    HAL_Delay(1U);
  }
}

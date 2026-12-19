#include "tf_disk.h"
#include "tf_board.h"
#include "tf_logic.h"
#include "diskio.h"
#include <string.h>
SD_HandleTypeDef hsd;
volatile uint32_t g_tf_io_errors, g_tf_last_hal_error, g_tf_write_refused;
static uint8_t ready, multi, write_lock = 1U; /* C4: locked until a 'c' save unlocks */
static uint32_t sectors, began, budget;
void TF_Deadline(uint32_t ms) { began=HAL_GetTick(); budget=ms; }
void TF_SetWriteLock(uint8_t lock) { write_lock = lock ? 1U : 0U; }
static uint32_t left_ms(void) { uint32_t elapsed=HAL_GetTick()-began; return elapsed<budget ? budget-elapsed : 0; }
static uint32_t io_ms(void) { uint32_t left=left_ms(); return left<TF_IO_TIMEOUT_MS ? left : TF_IO_TIMEOUT_MS; }
static uint8_t timeout_fail(void);
/* Aligned bounce buffer also makes FatFs unaligned buffers safe. No DMA used. */
#define TF_BOUNCE_SECTORS 8U
static uint32_t bounce[128U * TF_BOUNCE_SECTORS];
static uint8_t Fail(void)
{
  g_tf_last_hal_error = HAL_SD_GetError(&hsd); g_tf_io_errors++;
  ready = 0U; return 0U;
}
static uint8_t timeout_fail(void) { hsd.ErrorCode |= HAL_SD_ERROR_TIMEOUT; return Fail(); }
static uint8_t WaitReady(void)
{
  uint32_t start = HAL_GetTick();
  do {
    HAL_SD_CardStateTypeDef state;
    if(!left_ms() || HAL_GetTick()-start>=TF_READY_TIMEOUT_MS) return timeout_fail();
    state = HAL_SD_GetCardState(&hsd);
    if (state == HAL_SD_CARD_TRANSFER) return 1U;
    if (state == HAL_SD_CARD_ERROR || (HAL_GetTick() - start >= TF_READY_TIMEOUT_MS)) return Fail();
    /* T2: poll CMD13 without a 1 ms sleep so programming time, not the sleep, sets write speed. */
  } while (1);
}
void HAL_SD_MspInit(SD_HandleTypeDef *handle)
{
  GPIO_InitTypeDef g = {0};
  if (handle->Instance != SDIO) return;
  __HAL_RCC_GPIOC_CLK_ENABLE(); __HAL_RCC_GPIOD_CLK_ENABLE(); __HAL_RCC_SDIO_CLK_ENABLE();
  /* External 47 kOhm pull-ups (R1..R5) remain the primary pull-ups. */
  g.Mode = GPIO_MODE_AF_PP; g.Pull = GPIO_PULLUP;
  g.Speed = GPIO_SPEED_FREQ_VERY_HIGH; g.Alternate = TF_SDIO_AF;
  /* C3: configure D0 only; PC9..11 remain untouched. */
  g.Pin = TF_DATA0_PIN; HAL_GPIO_Init(TF_DATA_PORT, &g);
  g.Pin = TF_COMMAND_PIN; HAL_GPIO_Init(TF_COMMAND_PORT, &g);
  g.Pin = TF_CLOCK_PIN; g.Pull = GPIO_NOPULL; HAL_GPIO_Init(TF_CLOCK_PORT, &g);
}
void HAL_SD_MspDeInit(SD_HandleTypeDef *handle)
{
  if (handle->Instance != SDIO) return;
  __HAL_RCC_SDIO_FORCE_RESET(); __HAL_RCC_SDIO_RELEASE_RESET(); __HAL_RCC_SDIO_CLK_DISABLE();
  HAL_GPIO_DeInit(TF_DATA_PORT, TF_DATA0_PIN);
  HAL_GPIO_DeInit(TF_CLOCK_PORT, TF_CLOCK_PIN); HAL_GPIO_DeInit(TF_COMMAND_PORT, TF_COMMAND_PIN);
}
uint8_t TF_DiskInit(uint32_t bus_width, uint32_t clock_div, uint8_t multi_block)
{
  HAL_SD_CardInfoTypeDef info;
  if (bus_width != 1U) return 0U;
  ready = 0U; sectors = 0U; multi = 0U;
  if (hsd.Instance == SDIO) (void)HAL_SD_DeInit(&hsd);
  memset(&hsd, 0, sizeof(hsd)); hsd.Instance = SDIO;
  hsd.Init.ClockEdge = SDIO_CLOCK_EDGE_RISING;
  hsd.Init.ClockBypass = SDIO_CLOCK_BYPASS_DISABLE;
  hsd.Init.ClockPowerSave = SDIO_CLOCK_POWER_SAVE_DISABLE;
  hsd.Init.BusWide = SDIO_BUS_WIDE_1B;           /* Identification is always 1-bit. */
  /* Flow control stays off as in T1 (STM32F40x errata lists SDIO flow-control issues).
   * A polling CPU too slow for the bus shows up as TX underrun / RX overrun (HAL 0x10/0x20). */
  hsd.Init.HardwareFlowControl = SDIO_HARDWARE_FLOW_CONTROL_DISABLE;
  hsd.Init.ClockDiv = clock_div;
  if (HAL_SD_Init(&hsd) != HAL_OK) return Fail();
  if (HAL_SD_GetCardInfo(&hsd, &info) != HAL_OK || info.LogBlockSize != 512U || info.LogBlockNbr == 0U) return Fail();
  sectors = info.LogBlockNbr;
  if (!WaitReady()) return 0U;
  multi = multi_block ? 1U : 0U;
  ready = 1U; g_tf_last_hal_error = 0U; return 1U;
}
uint8_t TF_DiskReady(void) { return ready; }
uint8_t TF_DiskCheck(void) { return ready ? WaitReady() : 0U; }
DSTATUS disk_initialize(BYTE drive)
{
  if (drive != 0U) return STA_NOINIT;
  /* Initialisation is explicit in the main commands, never retried silently. */
  return ready ? (write_lock ? STA_PROTECT : 0U) : STA_NOINIT;
}
DSTATUS disk_status(BYTE drive) { return (drive == 0U && ready) ? (write_lock ? STA_PROTECT : 0U) : STA_NOINIT; }
DRESULT disk_read(BYTE drive, BYTE *data, DWORD sector, UINT count)
{
  UINT done = 0U, n;
  if (drive != 0U || data == NULL || !TF_RangeValid(sector, count, sectors)) return RES_PARERR;
  if (!ready) return RES_NOTRDY;
  while (done < count) {
    if (!left_ms()) { (void)timeout_fail(); return RES_ERROR; }
    n = count - done;
    if (!multi) n = 1U; else if (n > TF_BOUNCE_SECTORS) n = TF_BOUNCE_SECTORS;
    if (HAL_SD_ReadBlocks(&hsd, (uint8_t *)bounce, sector + done, n, io_ms()) != HAL_OK) { (void)Fail(); return RES_ERROR; }
    if (!WaitReady()) return RES_ERROR;
    memcpy(data + done * 512U, bounce, n * 512U);
    done += n;
  }
  return RES_OK;
}
DRESULT disk_write(BYTE drive, const BYTE *data, DWORD sector, UINT count)
{
  UINT done = 0U, n;
  if (write_lock) { g_tf_write_refused++; return RES_WRPRT; } /* C4 read-only guard, checked first */
  if (drive != 0U || data == NULL || !TF_RangeValid(sector, count, sectors)) return RES_PARERR;
  if (!ready) return RES_NOTRDY;
  while (done < count) {
    if (!left_ms()) { (void)timeout_fail(); return RES_ERROR; }
    n = count - done;
    if (!multi) n = 1U; else if (n > TF_BOUNCE_SECTORS) n = TF_BOUNCE_SECTORS;
    memcpy(bounce, data + done * 512U, n * 512U);
    if (HAL_SD_WriteBlocks(&hsd, (uint8_t *)bounce, sector + done, n, io_ms()) != HAL_OK) { (void)Fail(); return RES_ERROR; }
    if (!WaitReady()) return RES_ERROR;
    done += n;
  }
  return RES_OK;
}
DRESULT disk_ioctl(BYTE drive, BYTE command, void *data)
{
  if (drive != 0U) return RES_PARERR;
  if (!ready) return RES_NOTRDY;
  if (command == CTRL_SYNC) return WaitReady() ? RES_OK : RES_ERROR;
  if (data == NULL) return RES_PARERR;
  switch (command) {
    case GET_SECTOR_COUNT: *(DWORD *)data = sectors; return RES_OK;
    case GET_SECTOR_SIZE: *(WORD *)data = 512U; return RES_OK;
    case GET_BLOCK_SIZE: *(DWORD *)data = 1U; return RES_OK;
    default: return RES_PARERR; /* Includes TRIM/FORMAT/erase. */
  }
}

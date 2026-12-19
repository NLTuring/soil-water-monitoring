/* USER CODE BEGIN Header */
/**
  ******************************************************************************
  * @file           : main.c
  * @brief          : Main program body
  ******************************************************************************
  * @attention
  *
  * Copyright (c) 2026 STMicroelectronics.
  * All rights reserved.
  *
  * This software is licensed under terms that can be found in the LICENSE file
  * in the root directory of this software component.
  * If no LICENSE file comes with this software, it is provided AS-IS.
  *
  ******************************************************************************
  */
/* USER CODE END Header */
/* Includes ------------------------------------------------------------------*/
#include "main.h"
#include "gpio.h"
#include "usart.h"
#include "i2c.h"

/* Private includes ----------------------------------------------------------*/
/* USER CODE BEGIN Includes */
#include "usart1_test.h"
#include "ina226_test.h"
#include "ina226_bus_diag.h"
#include "i2c2_static_diag.h"
#include "rs485_probe_test.h"
#include "app_config.h"
#if APP_AIR_MODE == APP_AIR_MODE_R8_CLOUD
#include "air780_mqtt.h"
#include "cloud_report.h"
#else
#include "air780_at_test.h"
#include "probe_air_chain.h"
#endif
/* USER CODE END Includes */

/* Private typedef -----------------------------------------------------------*/
/* USER CODE BEGIN PTD */

/* USER CODE END PTD */

/* Private define ------------------------------------------------------------*/
/* USER CODE BEGIN PD */
#define CLOCK_TEST_TOGGLE_MS       1000U
#define CLOCK_TEST_ENABLE_MCO1     1U
/* Select one owner of PB10/PB11: 4=INA226 samples, 3=static, 2=ID diagnosis. */
#define I2C2_TEST_MODE             4U
#if (I2C2_TEST_MODE != 2U) && (I2C2_TEST_MODE != 3U) && (I2C2_TEST_MODE != 4U)
#error "I2C2_TEST_MODE must be 2, 3 or 4"
#endif
/* USER CODE END PD */

/* Private macro -------------------------------------------------------------*/
/* USER CODE BEGIN PM */

/* USER CODE END PM */

/* Private variables ---------------------------------------------------------*/

/* USER CODE BEGIN PV */
/* Watch these volatile variables in Keil. Frequencies are calculated values. */
volatile uint32_t g_test_stage = 0U;   /* 1: clock init, 2: peripheral init, 3: running */
volatile uint32_t g_error_stage = 0U;  /* Stage saved on entry to Error_Handler */
volatile uint32_t g_hse_ready = 0U;
volatile uint32_t g_hsi_ready = 0U;
volatile uint32_t g_pll_ready = 0U;
volatile uint32_t g_clock_source = 0U; /* SWS: 0 = HSI, 1 = HSE, 2 = PLL */
volatile uint32_t g_sysclk_hz = 0U;
volatile uint32_t g_hclk_hz = 0U;
volatile uint32_t g_pclk1_hz = 0U;
volatile uint32_t g_pclk2_hz = 0U;
volatile uint32_t g_tick_ms = 0U;
volatile uint32_t g_toggle_count = 0U;
volatile uint32_t g_pb0_level = 0U;
volatile uint32_t g_sw2_pressed = 0U;
volatile uint32_t g_rcc_cr = 0U;
volatile uint32_t g_rcc_cfgr = 0U;
/* USER CODE END PV */

/* Private function prototypes -----------------------------------------------*/
void SystemClock_Config(void);
/* USER CODE BEGIN PFP */
static void Clock_Test_UpdateClockStatus(void);
#if (I2C2_TEST_MODE == 4U) && (APP_AIR_MODE == APP_AIR_MODE_R8_CLOUD)
static const char *Boot_ResetCause(void);
static uint32_t Boot_Random(uint32_t *random_ok);
#endif
/* USER CODE END PFP */

/* Private user code ---------------------------------------------------------*/
/* USER CODE BEGIN 0 */
#if I2C2_TEST_MODE == 4U
/* Exactly one UART4 owner is built in: R8 cloud (default) or R7 local echo. */
static uint32_t Validation_CommandHandler(uint8_t byte)
{
#if APP_AIR_MODE == APP_AIR_MODE_R8_CLOUD
  if (CloudReport_CommandHandler(byte)) return 1U;
  return Air780_Mqtt_CommandHandler(byte);
#else
  if (ProbeAir_Chain_CommandHandler(byte)) return 1U;
  return Air780_AT_CommandHandler(byte);
#endif
}
#endif

/* USER CODE END 0 */

/**
  * @brief  The application entry point.
  * @retval int
  */
int main(void)
{

  /* USER CODE BEGIN 1 */
  uint32_t now_ms;
  uint32_t last_toggle_ms;
#if (I2C2_TEST_MODE == 4U) && (APP_AIR_MODE == APP_AIR_MODE_R8_CLOUD)
  uint32_t boot_random, random_ok;
  const char *reset_cause;
#endif
  /* USER CODE END 1 */

  /* MCU Configuration--------------------------------------------------------*/

  /* Reset of all peripherals, Initializes the Flash interface and the Systick. */
  HAL_Init();

  /* USER CODE BEGIN Init */
  g_test_stage = 1U;
  /* USER CODE END Init */

  /* Configure the system clock */
  SystemClock_Config();

  /* USER CODE BEGIN SysInit */
  g_test_stage = 2U;
  Clock_Test_UpdateClockStatus();
  /* USER CODE END SysInit */

  /* Initialize all configured peripherals */
  MX_GPIO_Init();
  MX_USART1_UART_Init();
  MX_USART2_UART_Init();
  MX_UART4_Init();
  MX_I2C2_Init();
  /* USER CODE BEGIN 2 */
#if CLOCK_TEST_ENABLE_MCO1
  /* PA8 outputs HSI / 2 (nominal 8 MHz), not the external crystal. */
  HAL_RCC_MCOConfig(RCC_MCO1, RCC_MCO1SOURCE_HSI, RCC_MCODIV_2);
#endif

  HAL_GPIO_WritePin(GPIOB, GPIO_PIN_0, GPIO_PIN_RESET);
  last_toggle_ms = HAL_GetTick();
  USART1_Test_Init();
  RS485_Probe_Init();
#if I2C2_TEST_MODE == 3U
  I2C2_StaticDiag_Init();
#elif I2C2_TEST_MODE == 2U
  INA226_BusDiag_Init();
#else
  INA226_Test_Init();
#endif
#if I2C2_TEST_MODE == 4U
#if APP_AIR_MODE == APP_AIR_MODE_R8_CLOUD
  reset_cause = Boot_ResetCause();
  boot_random = Boot_Random(&random_ok);
  Air780_Mqtt_Init();
  CloudReport_Init(boot_random, random_ok, reset_cause);
#else
  Air780_AT_Init();
  ProbeAir_Chain_Init();
#endif
  USART1_Test_SetCommandHandler(Validation_CommandHandler);
#endif
  g_test_stage = 3U;
  /* USER CODE END 2 */

  /* Infinite loop */
  /* USER CODE BEGIN WHILE */
  while (1)
  {
    /* USER CODE END WHILE */

    /* USER CODE BEGIN 3 */
    now_ms = HAL_GetTick();
    if ((uint32_t)(now_ms - last_toggle_ms) >= CLOCK_TEST_TOGGLE_MS)
    {
      last_toggle_ms = now_ms;
      HAL_GPIO_TogglePin(GPIOB, GPIO_PIN_0);
      g_toggle_count++;
    }

    g_tick_ms = now_ms;
    g_pb0_level = (HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_0) == GPIO_PIN_SET) ? 1U : 0U;
    g_sw2_pressed = (HAL_GPIO_ReadPin(GPIOC, GPIO_PIN_13) == GPIO_PIN_SET) ? 1U : 0U;
    Clock_Test_UpdateClockStatus();
    USART1_Test_Poll(now_ms, g_pb0_level, g_sw2_pressed);
#if I2C2_TEST_MODE == 3U
    I2C2_StaticDiag_Poll(HAL_GetTick());
#elif I2C2_TEST_MODE == 2U
    INA226_BusDiag_Poll(now_ms);
#else
    INA226_Test_Poll(HAL_GetTick());
#endif
    RS485_Probe_Poll(HAL_GetTick());
#if I2C2_TEST_MODE == 4U
#if APP_AIR_MODE == APP_AIR_MODE_R8_CLOUD
    Air780_Mqtt_Poll(HAL_GetTick());
    CloudReport_Poll(HAL_GetTick());
#else
    Air780_AT_Poll(HAL_GetTick());
    ProbeAir_Chain_Poll(HAL_GetTick());
#endif
#endif
    HAL_Delay(1U);
  }
  /* USER CODE END 3 */
}

/**
  * @brief System Clock Configuration
  * @retval None
  */
void SystemClock_Config(void)
{
  RCC_OscInitTypeDef RCC_OscInitStruct = {0};
  RCC_ClkInitTypeDef RCC_ClkInitStruct = {0};

  /** Configure the main internal regulator output voltage
  */
  __HAL_RCC_PWR_CLK_ENABLE();
  __HAL_PWR_VOLTAGESCALING_CONFIG(PWR_REGULATOR_VOLTAGE_SCALE1);

  /** Initializes the RCC Oscillators according to the specified parameters
  * in the RCC_OscInitTypeDef structure.
  */
  RCC_OscInitStruct.OscillatorType = RCC_OSCILLATORTYPE_HSI;
  RCC_OscInitStruct.HSIState = RCC_HSI_ON;
  RCC_OscInitStruct.HSICalibrationValue = RCC_HSICALIBRATION_DEFAULT;
  RCC_OscInitStruct.PLL.PLLState = RCC_PLL_ON;
  RCC_OscInitStruct.PLL.PLLSource = RCC_PLLSOURCE_HSI;
  /* 16 MHz / 10 * 180 / 2 = nominal 144 MHz, with HSI drift headroom. */
  RCC_OscInitStruct.PLL.PLLM = 10;
  RCC_OscInitStruct.PLL.PLLN = 180;
  RCC_OscInitStruct.PLL.PLLP = RCC_PLLP_DIV2;
  /* PLLQ domain is nominal 36 MHz: suitable for SDIO, not USB FS. */
  RCC_OscInitStruct.PLL.PLLQ = 8;
  if (HAL_RCC_OscConfig(&RCC_OscInitStruct) != HAL_OK)
  {
    Error_Handler();
  }

  /** Initializes the CPU, AHB and APB buses clocks
  */
  RCC_ClkInitStruct.ClockType = RCC_CLOCKTYPE_HCLK|RCC_CLOCKTYPE_SYSCLK
                              |RCC_CLOCKTYPE_PCLK1|RCC_CLOCKTYPE_PCLK2;
  RCC_ClkInitStruct.SYSCLKSource = RCC_SYSCLKSOURCE_PLLCLK;
  RCC_ClkInitStruct.AHBCLKDivider = RCC_SYSCLK_DIV1;
  RCC_ClkInitStruct.APB1CLKDivider = RCC_HCLK_DIV4;
  RCC_ClkInitStruct.APB2CLKDivider = RCC_HCLK_DIV2;

  if (HAL_RCC_ClockConfig(&RCC_ClkInitStruct, FLASH_LATENCY_5) != HAL_OK)
  {
    Error_Handler();
  }
}

/* USER CODE BEGIN 4 */
static void Clock_Test_UpdateClockStatus(void)
{
  g_rcc_cr = RCC->CR;
  g_rcc_cfgr = RCC->CFGR;
  g_hse_ready = ((g_rcc_cr & RCC_CR_HSERDY) != 0U) ? 1U : 0U;
  g_hsi_ready = ((g_rcc_cr & RCC_CR_HSIRDY) != 0U) ? 1U : 0U;
  g_pll_ready = ((g_rcc_cr & RCC_CR_PLLRDY) != 0U) ? 1U : 0U;
  g_clock_source = (g_rcc_cfgr & RCC_CFGR_SWS) >> RCC_CFGR_SWS_Pos;
  g_sysclk_hz = HAL_RCC_GetSysClockFreq();
  g_hclk_hz = HAL_RCC_GetHCLKFreq();
  g_pclk1_hz = HAL_RCC_GetPCLK1Freq();
  g_pclk2_hz = HAL_RCC_GetPCLK2Freq();
}

#if (I2C2_TEST_MODE == 4U) && (APP_AIR_MODE == APP_AIR_MODE_R8_CLOUD)
/* Read once and clear. BOR without POR points at a supply dip, e.g. during
 * an LTE transmit burst; SOFT is also what a debugger reset reports. */
static const char *Boot_ResetCause(void)
{
  uint32_t csr = RCC->CSR;
  const char *name = "unknown";
  if ((csr & RCC_CSR_IWDGRSTF) != 0U) name = "IWDG";
  else if ((csr & RCC_CSR_WWDGRSTF) != 0U) name = "WWDG";
  else if ((csr & RCC_CSR_SFTRSTF) != 0U) name = "SOFT";
  else if ((csr & RCC_CSR_LPWRRSTF) != 0U) name = "LPWR";
  else if ((csr & RCC_CSR_PORRSTF) != 0U) name = "POR";
  else if ((csr & RCC_CSR_BORRSTF) != 0U) name = "BOR";
  else if ((csr & RCC_CSR_PINRSTF) != 0U) name = "PIN";
  RCC->CSR |= RCC_CSR_RMVF;
  return name;
}

/* boot_id source: hardware RNG on PLL48CLK (nominal 36 MHz here, above the
 * HCLK/16 minimum). The first word after enabling is discarded and the next
 * must differ from it. Bounded wait; on any error the caller is told. */
static uint32_t Boot_Random(uint32_t *random_ok)
{
  uint32_t i, words = 0U, first = 0U, value = 0U;
  *random_ok = 0U;
  __HAL_RCC_RNG_CLK_ENABLE();
  RNG->CR |= RNG_CR_RNGEN;
  for (i = 0U; i < 100000U && words < 2U; i++)
  {
    if ((RNG->SR & (RNG_SR_SECS | RNG_SR_CECS)) != 0U) break;
    if ((RNG->SR & RNG_SR_DRDY) != 0U)
    {
      value = RNG->DR;
      if (words == 0U) first = value;
      words++;
    }
  }
  RNG->CR &= ~RNG_CR_RNGEN;
  __HAL_RCC_RNG_CLK_DISABLE();
  if (words == 2U && value != first && value != 0U)
  {
    *random_ok = 1U;
    return value;
  }
  /* Not random: distinguishes chips, not boots. */
  return HAL_GetUIDw0() ^ HAL_GetUIDw1() ^ HAL_GetUIDw2() ^ SysTick->VAL;
}
#endif
/* USER CODE END 4 */

/**
  * @brief  This function is executed in case of error occurrence.
  * @retval None
  */
void Error_Handler(void)
{
  /* USER CODE BEGIN Error_Handler_Debug */
  /* User can add his own implementation to report the HAL error return state */
  g_error_stage = g_test_stage;
  Clock_Test_UpdateClockStatus();
  g_tick_ms = HAL_GetTick();
  g_test_stage = 0xEEU;
  __disable_irq();
  while (1)
  {
  }
  /* USER CODE END Error_Handler_Debug */
}
#ifdef USE_FULL_ASSERT
/**
  * @brief  Reports the name of the source file and the source line number
  *         where the assert_param error has occurred.
  * @param  file: pointer to the source file name
  * @param  line: assert_param error line source number
  * @retval None
  */
void assert_failed(uint8_t *file, uint32_t line)
{
  /* USER CODE BEGIN 6 */
  /* User can add his own implementation to report the file name and line number,
     ex: printf("Wrong parameters value: file %s on line %d\r\n", file, line) */
  /* USER CODE END 6 */
}
#endif /* USE_FULL_ASSERT */

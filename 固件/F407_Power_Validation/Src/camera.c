/* OV5640 Camera Board (A). Use J2's 1280 x 960 JPEG stream without storing
 * images. PB7 frame sync proves that the sensor continues to run. */
#include "power_test.h"
#include "stm32f4xx_hal.h"
#include "../../F407_Camera_J2_Validation/Src/ov5640_profile.h"

#define CAMERA_ADDR  (0x3CU << 1)
#define SCCB_MS      20U
#define COUNT(a)     (sizeof(a) / sizeof((a)[0]))

static I2C_HandleTypeDef sccb;
static volatile uint32_t frames;
static volatile uint32_t last_frame_ms;
static CameraState state;
static uint32_t attempt_ms;
static int standby_requested;

void EXTI9_5_IRQHandler(void)
{
    if (__HAL_GPIO_EXTI_GET_IT(GPIO_PIN_7)) {
        __HAL_GPIO_EXTI_CLEAR_IT(GPIO_PIN_7);
        last_frame_ms = HAL_GetTick();
        if (frames < 2U) frames++;
    }
    __DSB();
}

static int write_reg(uint16_t reg, uint8_t value)
{
    uint8_t data[] = {(uint8_t)(reg >> 8), (uint8_t)reg, value};
    return HAL_I2C_Master_Transmit(&sccb, CAMERA_ADDR, data, 3U, SCCB_MS) == HAL_OK;
}

static int read_reg(uint16_t reg, uint8_t *value)
{
    /* Keep the STOP between SCCB address and data, as in the J2 driver. */
    uint8_t index[] = {(uint8_t)(reg >> 8), (uint8_t)reg};
    return HAL_I2C_Master_Transmit(&sccb, CAMERA_ADDR, index, 2U, SCCB_MS) == HAL_OK &&
           HAL_I2C_Master_Receive(&sccb, CAMERA_ADDR, value, 1U, SCCB_MS) == HAL_OK;
}

static int matches(uint16_t reg, uint8_t expected)
{
    uint8_t value;
    return read_reg(reg, &value) && value == expected;
}

static int change_bits(uint16_t reg, uint8_t clear, uint8_t set)
{
    uint8_t value;
    return read_reg(reg, &value) && write_reg(reg, (uint8_t)((value & ~clear) | set));
}

static int apply(const RegVal *table, unsigned count)
{
    unsigned i;
    for (i = 0; i < count; ++i) {
        if (!write_reg(table[i].reg, table[i].value)) return 0;
    }
    return 1;
}

static int configure(void)
{
    static const RegVal clocks[] = {
        {0x3036,0x40}, {0x3037,0x12}, {0x3035,0x81},
        {0x3034,0x18}, {0x3108,0x01}, {0x3103,0x03}
    };
    if (!write_reg(0x3103, 0x11) || !write_reg(0x3008, 0x82)) return 0;
    HAL_Delay(10U);
    if (!write_reg(0x3008, 0x42) || !apply(clocks, COUNT(clocks))) return 0;
    HAL_Delay(10U);
    if (!apply(st_common, COUNT(st_common)) ||
        !apply(st_sxga_jpeg, COUNT(st_sxga_jpeg))) return 0;
    if (!change_bits(0x3821, 0, 0x20) || !change_bits(0x3002, 0x1C, 0) ||
        !change_bits(0x3006, 0, 0x28) || !change_bits(0x3820, 0, 0x06) ||
        !change_bits(0x3821, 0x06, 0)) return 0;
    if (!write_reg(0x4407, 0x0C) || !write_reg(0x503D, 0) ||
        !write_reg(0x3008, 0x02)) return 0;
    HAL_Delay(300U);
    return matches(0x3008, 0x02) && matches(0x3821, 0x20) &&
           matches(0x3808, 0x05) && matches(0x3809, 0x00) &&
           matches(0x380A, 0x03) && matches(0x380B, 0xC0);
}

static CameraState start_sensor(void)
{
    HAL_GPIO_WritePin(GPIOE, GPIO_PIN_7, GPIO_PIN_RESET);
    __HAL_RCC_I2C1_FORCE_RESET();
    __HAL_RCC_I2C1_RELEASE_RESET();
    sccb.Instance = I2C1;
    sccb.Init.ClockSpeed = 100000U;
    sccb.Init.DutyCycle = I2C_DUTYCYCLE_2;
    sccb.Init.AddressingMode = I2C_ADDRESSINGMODE_7BIT;
    if (HAL_I2C_Init(&sccb) != HAL_OK) return CAM_CONFIG;
    HAL_Delay(20U);
    HAL_GPIO_WritePin(GPIOE, GPIO_PIN_7, GPIO_PIN_SET);
    HAL_Delay(30U);
    if (!matches(0x300A, 0x56) || !matches(0x300B, 0x40)) return CAM_NO_ID;
    if (standby_requested) {
        /* U27 has no PWDN control. Keep XCLK active for SCCB software standby. */
        if (!write_reg(0x3008, 0x42)) return CAM_CONFIG;
        HAL_Delay(20U);
        if (!matches(0x3008, 0x42)) return CAM_CONFIG;
        frames = 0;
        return CAM_SLEEP;
    }
    if (!configure()) return CAM_CONFIG;
    frames = 0;
    return CAM_INIT;
}

void Camera_Init(void)
{
    Camera_SetStandby(0);
}

void Camera_SetStandby(int standby)
{
    GPIO_InitTypeDef pin = {0};
    standby_requested = standby;
    __HAL_RCC_GPIOA_CLK_ENABLE();
    __HAL_RCC_GPIOB_CLK_ENABLE();
    __HAL_RCC_GPIOE_CLK_ENABLE();
    __HAL_RCC_I2C1_CLK_ENABLE();
    __HAL_RCC_SYSCFG_CLK_ENABLE();
    HAL_GPIO_WritePin(GPIOE, GPIO_PIN_7, GPIO_PIN_RESET);
    pin.Pin = GPIO_PIN_7;
    pin.Mode = GPIO_MODE_OUTPUT_PP;
    HAL_GPIO_Init(GPIOE, &pin);
    HAL_RCC_MCOConfig(RCC_MCO1, RCC_MCO1SOURCE_HSI, RCC_MCODIV_1);
    pin.Pin = GPIO_PIN_8 | GPIO_PIN_9;
    pin.Mode = GPIO_MODE_AF_OD;
    pin.Alternate = GPIO_AF4_I2C1;
    pin.Speed = GPIO_SPEED_FREQ_HIGH;
    HAL_GPIO_Init(GPIOB, &pin);
    /* PB6 and all other DVP data pins stay high impedance. No USART1. */
    pin.Pin = GPIO_PIN_7;
    pin.Mode = GPIO_MODE_IT_FALLING;
    pin.Pull = standby ? GPIO_PULLUP : GPIO_NOPULL;
    HAL_GPIO_Init(GPIOB, &pin);
    HAL_NVIC_SetPriority(EXTI9_5_IRQn, 3U, 0U);
    HAL_NVIC_EnableIRQ(EXTI9_5_IRQn);
    state = start_sensor();
    attempt_ms = HAL_GetTick();
}

CameraState Camera_Poll(void)
{
    uint32_t frame_ms = last_frame_ms;
    uint32_t now = HAL_GetTick();
    if (standby_requested) {
        /* A lost SCCB link or an unexpected restart must not count as low power.
         * Recovery always re-enters standby, never the streaming profile. */
        if (state == CAM_SLEEP && (frames >= 2U || now - attempt_ms >= 2000U)) {
            if (frames >= 2U || !matches(0x3008, 0x42)) state = CAM_CONFIG;
            attempt_ms = HAL_GetTick();
        } else if (state != CAM_SLEEP && now - attempt_ms >= 5000U) {
            state = start_sensor();
            attempt_ms = HAL_GetTick();
        }
        return state;
    }
    if (state == CAM_INIT || state == CAM_STREAM || state == CAM_NO_SYNC) {
        if (frames >= 2U) {
            attempt_ms = frame_ms;
            state = CAM_STREAM;
        }
        if (now - attempt_ms >= 2000U) state = CAM_NO_SYNC;
    }
    if (state != CAM_STREAM && now - attempt_ms >= 5000U) {
        state = start_sensor();
        attempt_ms = HAL_GetTick();
    }
    return state;
}

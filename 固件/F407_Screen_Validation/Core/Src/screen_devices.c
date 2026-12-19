#include "screen_devices.h"
#include "stm32f4xx_hal.h"
#include <stdio.h>
#include <string.h>

extern I2C_HandleTypeDef hi2c2;
extern void Screen_Log(const char *text);

/* Official board example sources are saved in References/official_*.c.
 * FT6336: status 0x02, two 6-byte point records, chip 0xA3, firmware 0xA6.
 * AP3216C manufacturer datasheet Rev 0.80 pp.12-17 defines the packed
 * IR/PS data, overflow flags, reset delay and mode 0x03 (ALS+PS+IR).
 * Addresses below are 7-bit; STM32 HAL receives the address shifted left. */
#define TOUCH_ADDRESS          0x38U
#define LIGHT_ADDRESS          0x1EU
#define TOUCH_EXPECTED_CHIP_ID 0x64U
#define DEVICE_TIMEOUT_MS      20U

volatile uint32_t g_touch_present;
volatile uint32_t g_light_present;
volatile uint32_t g_touch_errors;
volatile uint32_t g_light_errors;
volatile uint32_t g_touch_chip_id;
volatile uint32_t g_touch_firmware_id;
volatile uint32_t g_touch_id_expected;
volatile uint32_t g_light_mode;
volatile uint32_t g_touch_last_i2c_error;
volatile uint32_t g_light_last_i2c_error;

static HAL_StatusTypeDef Device_Read(uint8_t address, uint8_t reg,
                                     uint8_t *data, uint16_t length)
{
    return HAL_I2C_Mem_Read(&hi2c2, (uint16_t)address << 1, reg,
                            I2C_MEMADD_SIZE_8BIT, data, length,
                            DEVICE_TIMEOUT_MS);
}

static HAL_StatusTypeDef Device_Write(uint8_t address, uint8_t reg,
                                      uint8_t value)
{
    return HAL_I2C_Mem_Write(&hi2c2, (uint16_t)address << 1, reg,
                             I2C_MEMADD_SIZE_8BIT, &value, 1U,
                             DEVICE_TIMEOUT_MS);
}

static int Touch_I2C_Failure(void)
{
    ++g_touch_errors;
    g_touch_last_i2c_error = HAL_I2C_GetError(&hi2c2);
    return -1;
}

static int Light_I2C_Failure(void)
{
    ++g_light_errors;
    g_light_last_i2c_error = HAL_I2C_GetError(&hi2c2);
    return -1;
}

void ScreenDevices_Init(void)
{
    uint8_t chip = 0U;
    uint8_t firmware = 0U;
    uint8_t mode = 0U;
    char line[128];

    g_touch_present = 0U;
    g_light_present = 0U;
    g_touch_chip_id = 0U;
    g_touch_firmware_id = 0U;
    g_touch_id_expected = 0U;
    g_light_mode = 0U;

    if (Device_Read(TOUCH_ADDRESS, 0xA3U, &chip, 1U) == HAL_OK &&
        Device_Read(TOUCH_ADDRESS, 0xA6U, &firmware, 1U) == HAL_OK) {
        g_touch_chip_id = chip;
        g_touch_firmware_id = firmware;
        g_touch_id_expected = (chip == TOUCH_EXPECTED_CHIP_ID) ? 1U : 0U;
        g_touch_present = 1U;
        g_touch_last_i2c_error = HAL_I2C_ERROR_NONE;
        (void)snprintf(line, sizeof(line),
                       "[TOUCH] addr=0x38 chip=0x%02X fw=0x%02X expected_id=%lu\r\n",
                       (unsigned int)chip, (unsigned int)firmware,
                       (unsigned long)g_touch_id_expected);
        Screen_Log(line);
        if (g_touch_id_expected == 0U) {
            Screen_Log("[TOUCH] WARNING: official FT6336 example expects chip=0x64; verify module identity.\r\n");
        }
    } else {
        (void)Touch_I2C_Failure();
        (void)snprintf(line, sizeof(line),
                       "[TOUCH] identity read FAIL i2c_error=0x%08lX\r\n",
                       (unsigned long)g_touch_last_i2c_error);
        Screen_Log(line);
    }

    /* Reset only this I2C device. Do not touch the shared LCD/touch reset.
     * The AP3216C datasheet requires no commands for 10 ms after reset. */
    if (Device_Write(LIGHT_ADDRESS, 0x00U, 0x04U) != HAL_OK) {
        (void)Light_I2C_Failure();
        Screen_Log("[LIGHT] AP3216C software reset FAIL\r\n");
        return;
    }
    HAL_Delay(20U);
    if (Device_Write(LIGHT_ADDRESS, 0x00U, 0x03U) != HAL_OK ||
        Device_Read(LIGHT_ADDRESS, 0x00U, &mode, 1U) != HAL_OK) {
        (void)Light_I2C_Failure();
        Screen_Log("[LIGHT] AP3216C mode write/read FAIL\r\n");
        return;
    }
    g_light_mode = mode;
    if ((mode & 0x07U) != 0x03U) {
        ++g_light_errors;
        g_light_last_i2c_error = HAL_I2C_ERROR_NONE;
        (void)snprintf(line, sizeof(line),
                       "[LIGHT] mode readback mismatch: 0x%02X expected 0x03\r\n",
                       (unsigned int)mode);
        Screen_Log(line);
        return;
    }
    /* Combined ALS+PS+IR cycle is nominally 112.5 ms after enabling. */
    HAL_Delay(150U);
    g_light_present = 1U;
    g_light_last_i2c_error = HAL_I2C_ERROR_NONE;
    Screen_Log("[LIGHT] addr=0x1E mode=0x03 readback OK; ALS+PS+IR raw counts. No chip-ID register.\r\n");
}

int ScreenTouch_Read(ScreenTouchSample *sample)
{
    uint8_t data[13];
    uint8_t i;
    ScreenTouchSample next;

    if (sample == NULL || g_touch_present == 0U) {
        return -1;
    }
    if (Device_Read(TOUCH_ADDRESS, 0x02U, data, sizeof(data)) != HAL_OK) {
        return Touch_I2C_Failure();
    }
    g_touch_last_i2c_error = HAL_I2C_ERROR_NONE;
    memset(&next, 0, sizeof(next));
    next.count = data[0] & 0x0FU;
    if (next.count > 2U) {
        ++g_touch_errors;
        return -1;
    }
    for (i = 0U; i < next.count; ++i) {
        const uint8_t *point = &data[1U + 6U * i];
        next.event[i] = (point[0] >> 6) & 0x03U;
        next.id[i] = (point[2] >> 4) & 0x0FU;
        next.x[i] = (uint16_t)(((uint16_t)(point[0] & 0x0FU) << 8) | point[1]);
        next.y[i] = (uint16_t)(((uint16_t)(point[2] & 0x0FU) << 8) | point[3]);
        if (next.event[i] > SCREEN_TOUCH_CONTACT ||
            next.id[i] == 0x0FU ||
            next.x[i] >= SCREEN_TOUCH_WIDTH ||
            next.y[i] >= SCREEN_TOUCH_HEIGHT ||
            (i != 0U && next.id[0] == next.id[i])) {
            ++g_touch_errors;
            return -1;
        }
    }
    *sample = next;
    return 0;
}

int ScreenLight_Read(ScreenLightSample *sample)
{
    uint8_t data[6];
    uint8_t i;
    ScreenLightSample next;

    if (sample == NULL || g_light_present == 0U) {
        return -1;
    }
    /* AP3216C does not document a linear burst across the three channels.
     * S1 hardware returned the initial low/high pair repeatedly during a
     * six-byte read. Explicitly address every register, as in the official
     * Factory driver. Datasheet Rev0.86 pp.16-17: reading a low byte latches
     * that channel's high byte until its subsequent read, so separate
     * low/high transactions retain one conversion result per channel. */
    for (i = 0U; i < sizeof(data); ++i) {
        if (Device_Read(LIGHT_ADDRESS, (uint8_t)(0x0AU + i), &data[i], 1U) != HAL_OK) {
            return Light_I2C_Failure();
        }
    }
    g_light_last_i2c_error = HAL_I2C_ERROR_NONE;
    next.ir = (uint16_t)(((uint16_t)data[1] << 2) | (data[0] & 0x03U));
    next.als = (uint16_t)(((uint16_t)data[3] << 8) | data[2]);
    next.ps = (uint16_t)(((uint16_t)(data[5] & 0x3FU) << 4) | (data[4] & 0x0FU));
    next.ir_invalid = ((data[0] & 0x80U) != 0U) ? 1U : 0U;
    next.ps_invalid = (next.ir_invalid != 0U ||
                       ((data[4] | data[5]) & 0x40U) != 0U) ? 1U : 0U;
    next.object_near = ((data[5] & 0x80U) != 0U) ? 1U : 0U;
    memcpy(next.raw, data, sizeof(data));
    *sample = next;
    return 0;
}

void ScreenDevices_Scan(void)
{
    uint16_t address;
    uint16_t found = 0U;
    char line[96];

    Screen_Log("[I2C2] scan 7-bit 0x01..0x7E, ACK is not device identity.\r\n");
    for (address = 1U; address <= 126U; ++address) {
        /* Avoid repeated HAL BUSY waits if a peripheral holds the bus low. */
        if (HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_10) == GPIO_PIN_RESET ||
            HAL_GPIO_ReadPin(GPIOB, GPIO_PIN_11) == GPIO_PIN_RESET) {
            Screen_Log("[I2C2] scan stopped: SCL or SDA held low; inspect/recover bus before retry.\r\n");
            return;
        }
        if (HAL_I2C_IsDeviceReady(&hi2c2, address << 1, 1U, 5U) == HAL_OK) {
            ++found;
            (void)snprintf(line, sizeof(line), "[I2C2] ACK 7-bit 0x%02X\r\n",
                           (unsigned int)address);
            Screen_Log(line);
        }
    }
    (void)snprintf(line, sizeof(line), "[I2C2] scan complete; ACK count=%u\r\n",
                   (unsigned int)found);
    Screen_Log(line);
}

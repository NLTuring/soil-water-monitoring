/* Baseboard U28, main buck input. R2 = 15 milliohms, same calibration as R8.
 * Trigger each pair of conversions so the readings belong to one sample.
 * Bus and shunt each 1.1 ms. High uses AVG=1, dark uses AVG=64 to let the
 * CPU sleep during acquisition. Readout and LCD updates leave gaps. */
#include "power_test.h"
#include "i2c.h"
#include <string.h>

#define ADDRESS        (0x40U << 1)
#define CALIBRATION    3413U
#define TRIGGER        0x4123U
#define TRIGGER_64     0x4723U
#define TIMEOUT_MS     15U
enum { CONFIG = 0, BUS = 2, POWER = 3, CURRENT = 4, CAL = 5, MASK = 6 };

static int read_word(uint8_t reg, uint16_t *value)
{
    uint8_t bytes[2];
    if (HAL_I2C_Mem_Read(&hi2c2, ADDRESS, reg, I2C_MEMADD_SIZE_8BIT,
                         bytes, 2U, TIMEOUT_MS) != HAL_OK) return 0;
    *value = (uint16_t)((bytes[0] << 8) | bytes[1]);
    return 1;
}

static int write_word(uint8_t reg, uint16_t value)
{
    uint8_t bytes[] = {(uint8_t)(value >> 8), (uint8_t)value};
    return HAL_I2C_Mem_Write(&hi2c2, ADDRESS, reg, I2C_MEMADD_SIZE_8BIT,
                             bytes, 2U, TIMEOUT_MS) == HAL_OK;
}

static int configure(void)
{
    uint16_t value;
    return g_i2c2_init_status == HAL_OK &&
           read_word(0xFE, &value) && value == 0x5449U &&
           read_word(0xFF, &value) && (value & 0xFFF0U) == 0x2260U &&
           write_word(CONFIG, 0x4120U) && write_word(CAL, CALIBRATION) &&
           read_word(CAL, &value) && value == CALIBRATION;
}

static int read_sample(PowerMeter *meter, int all_on)
{
    uint16_t bus, current, power, cal;
    if (!read_word(BUS, &bus) || !read_word(CURRENT, &current) ||
        !read_word(POWER, &power) || !read_word(CAL, &cal) ||
        cal != CALIBRATION || (current & 0x8000U) || !bus) return 0;
    meter->bus_mV = (bus * 5U + 2U) / 4U;
    meter->current_mA = (current + 5U) / 10U;
    meter->power_mW = (power * 5U + 1U) / 2U;
    meter->valid = 1;
    if (all_on) {
        if (meter->current_mA > meter->max_mA) meter->max_mA = meter->current_mA;
        if (meter->power_mW > meter->max_mW) meter->max_mW = meter->power_mW;
        if (meter->samples < UINT32_MAX) meter->samples++;
    }
    return 1;
}

static int configured, pending, eligible, slow;
static uint32_t started, retry_at;

void Meter_Start(PowerMeter *meter, int low_power)
{
    /* Discard any in-flight conversion from the previous lighting state. */
    memset(meter, 0, sizeof(*meter));
    configured = pending = eligible = 0;
    slow = low_power;
    retry_at = HAL_GetTick();
}

void Meter_Poll(PowerMeter *meter, int all_on)
{
    uint16_t mask;
    uint32_t now = HAL_GetTick();
    if (!configured) {
        if ((int32_t)(now - retry_at) < 0) return;
        if (!configure()) goto failed;
        configured = 1;
    }
    if (pending) {
        eligible = eligible && all_on;
        if (now - started < (slow ? 140U : 2U)) return;
        if (!read_word(MASK, &mask)) goto failed;
        if (!(mask & 0x0008U)) {
            if (HAL_GetTick() - started < (slow ? 300U : 50U)) return;
            goto failed;
        }
        if (mask & 0x0004U) {
            meter->overflow = 1;  /* Latch until reset: a peak was out of range. */
            meter->valid = 0;
        } else if (!read_sample(meter, eligible)) {
            goto failed;
        }
    }
    if (!write_word(CONFIG, slow ? TRIGGER_64 : TRIGGER)) goto failed;
    started = HAL_GetTick();
    eligible = all_on;
    pending = 1;
    return;

failed:
    meter->valid = 0;
    pending = 0;
    configured = 0;
    (void)I2C2_BusRecover();
    retry_at = HAL_GetTick() + 2000U;
}

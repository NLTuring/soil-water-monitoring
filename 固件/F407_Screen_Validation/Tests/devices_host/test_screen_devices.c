#include "screen_devices.h"
#include "stm32f4xx_hal.h"
#include <assert.h>
#include <stdio.h>
#include <string.h>

I2C_HandleTypeDef hi2c2;
static uint8_t touch[13], light[6], mode, chip = 0x64U;
static uint16_t failing_address;
static uint16_t failing_light_register = 0xFFFFU;
static unsigned probes, writes, delays, log_lines;
static unsigned ap_data_reads;
static uint8_t ap_registers[128];
static int bus_high = 1;

/* AP3216C S1 observation: a long transaction repeats the addressed
 * channel's low/high pair instead of walking across all three channels.
 * Keep that behavior in the emulator so a linear-memory fiction cannot
 * conceal the original defect again. Driver transactions are separately
 * constrained to the single-register format specified in the datasheet. */
static void AP_ReadEmulated(uint16_t reg, uint8_t *out, uint16_t length)
{
    unsigned i;
    unsigned index = reg - 0x0AU;
    unsigned base = index & ~1U;
    for (i = 0U; i < length; ++i) {
        out[i] = light[base + ((index + i) & 1U)];
    }
}

void Screen_Log(const char *text) { assert(text != NULL); ++log_lines; }
void HAL_Delay(uint32_t ms) { delays += ms; }
uint32_t HAL_I2C_GetError(I2C_HandleTypeDef *h) { return h->ErrorCode; }
GPIO_PinState HAL_GPIO_ReadPin(void *port, uint16_t pin)
{ assert(port == GPIOB); assert(pin == GPIO_PIN_10 || pin == GPIO_PIN_11); return bus_high ? GPIO_PIN_SET : GPIO_PIN_RESET; }

HAL_StatusTypeDef HAL_I2C_Mem_Read(I2C_HandleTypeDef *h, uint16_t address,
    uint16_t reg, uint16_t regsize, uint8_t *data, uint16_t length, uint32_t timeout)
{
    assert(regsize == I2C_MEMADD_SIZE_8BIT && timeout == 20U);
    if (address == 0x3CU && reg >= 0x0AU && reg <= 0x0FU) {
        assert(length == 1U); /* Never allow >2 bytes across AP channels. */
        assert(ap_data_reads < sizeof(ap_registers));
        ap_registers[ap_data_reads++] = (uint8_t)reg;
    }
    if (address == failing_address ||
        (address == 0x3CU && reg == failing_light_register)) {
        h->ErrorCode = 4U;
        return HAL_ERROR;
    }
    h->ErrorCode = 0U;
    if (address == 0x70U && reg == 0xA3U && length == 1U) data[0] = chip;
    else if (address == 0x70U && reg == 0xA6U && length == 1U) data[0] = 0x12U;
    else if (address == 0x70U && reg == 2U && length == 13U) memcpy(data, touch, length);
    else if (address == 0x3CU && reg == 0U && length == 1U) data[0] = mode;
    else if (address == 0x3CU && reg >= 0x0AU && reg <= 0x0FU) AP_ReadEmulated(reg, data, length);
    else assert(0);
    return HAL_OK;
}

HAL_StatusTypeDef HAL_I2C_Mem_Write(I2C_HandleTypeDef *h, uint16_t address,
    uint16_t reg, uint16_t regsize, uint8_t *data, uint16_t length, uint32_t timeout)
{
    assert(address == 0x3CU && reg == 0U && regsize == 1U && length == 1U && timeout == 20U);
    assert(data[0] == 4U || data[0] == 3U);
    if (address == failing_address) { h->ErrorCode = 4U; return HAL_ERROR; }
    mode = data[0]; ++writes; return HAL_OK;
}

HAL_StatusTypeDef HAL_I2C_IsDeviceReady(I2C_HandleTypeDef *h, uint16_t address,
    uint32_t trials, uint32_t timeout)
{
    (void)h;
    assert(address >= 2U && address <= 252U && (address & 1U) == 0U);
    assert(trials == 1U && timeout == 5U);
    ++probes;
    return address == 0x70U || address == 0x3CU || address == 0x80U ? HAL_OK : HAL_ERROR;
}

int main(void)
{
    ScreenTouchSample ts, ts_before;
    ScreenLightSample ls, ls_before;
    uint32_t errors;
    unsigned writes_before;
    unsigned i;
    uint8_t bad_burst[6];

    ScreenDevices_Init();
    assert(g_touch_present == 1U && g_touch_chip_id == 0x64U && g_touch_id_expected == 1U);
    assert(g_touch_firmware_id == 0x12U && g_light_present == 1U && g_light_mode == 3U);
    assert(writes == 2U && delays == 170U);

    touch[0] = 1U; touch[1] = 0x80U; touch[2] = 239U; touch[3] = 0x31U; touch[4] = 63U;
    assert(ScreenTouch_Read(&ts) == 0);
    assert(ts.count == 1U && ts.event[0] == 2U && ts.id[0] == 3U && ts.x[0] == 239U && ts.y[0] == 319U);
    touch[0] = 2U;
    touch[7] = 0U; touch[8] = 10U; touch[9] = 0x40U; touch[10] = 20U;
    assert(ScreenTouch_Read(&ts) == 0);
    assert(ts.count == 2U && ts.id[0] == 3U && ts.id[1] == 4U);
    assert(ts.event[1] == 0U && ts.x[1] == 10U && ts.y[1] == 20U);
    ts_before = ts;
    errors = g_touch_errors;
    touch[0] = 3U;
    assert(ScreenTouch_Read(&ts) == -1 && memcmp(&ts, &ts_before, sizeof(ts)) == 0);
    assert(g_touch_errors == errors + 1U);
    touch[0] = 1U; touch[2] = 240U;
    assert(ScreenTouch_Read(&ts) == -1);
    touch[2] = 239U; touch[1] = 0xC0U;
    assert(ScreenTouch_Read(&ts) == -1);
    touch[1] = 0x80U; touch[0] = 2U;
    memcpy(&touch[7], &touch[1], 6U);
    assert(ScreenTouch_Read(&ts) == -1);
    touch[0] = 1U;
    failing_address = 0x70U;
    assert(ScreenTouch_Read(&ts) == -1 && memcmp(&ts, &ts_before, sizeof(ts)) == 0);
    assert(g_touch_last_i2c_error == 4U);
    failing_address = 0U;
    assert(ScreenTouch_Read(&ts) == 0 && g_touch_last_i2c_error == 0U);
    touch[0] = 0U;
    assert(ScreenTouch_Read(&ts) == 0 && ts.count == 0U);

    light[0] = 3U; light[1] = 255U; light[2] = 0x34U; light[3] = 0x12U;
    light[4] = 0x0FU; light[5] = 0xBFU;
    AP_ReadEmulated(0x0AU, bad_burst, sizeof(bad_burst));
    assert(bad_burst[0] == bad_burst[2] && bad_burst[2] == bad_burst[4]);
    assert(bad_burst[1] == bad_burst[3] && bad_burst[3] == bad_burst[5]);
    assert((((unsigned)bad_burst[3] << 8) | bad_burst[2]) != 0x1234U);
    ap_data_reads = 0U;
    assert(ScreenLight_Read(&ls) == 0);
    assert(ap_data_reads == 6U);
    for (i = 0U; i < 6U; ++i) assert(ap_registers[i] == 0x0AU + i);
    assert(ls.ir == 1023U && ls.als == 0x1234U && ls.ps == 1023U && ls.object_near == 1U);
    assert(ls.ir_invalid == 0U && ls.ps_invalid == 0U);
    assert(memcmp(ls.raw, light, sizeof(light)) == 0);
    light[4] |= 0x40U;
    assert(ScreenLight_Read(&ls) == 0 && ls.ps_invalid == 1U && ls.ps == 1023U);
    light[4] &= 0xBFU; light[5] |= 0x40U;
    assert(ScreenLight_Read(&ls) == 0 && ls.ps_invalid == 1U);
    light[5] &= 0xBFU; light[0] |= 0x80U;
    assert(ScreenLight_Read(&ls) == 0 && ls.ir_invalid == 1U && ls.ps_invalid == 1U);
    ls_before = ls;
    failing_address = 0x3CU;
    assert(ScreenLight_Read(&ls) == -1 && memcmp(&ls, &ls_before, sizeof(ls)) == 0);
    assert(g_light_last_i2c_error == 4U);
    failing_address = 0U;
    assert(ScreenLight_Read(&ls) == 0 && g_light_last_i2c_error == 0U);
    /* Every one of the six transactions can fail, including after some
     * bytes have arrived. A partial frame must never reach the caller. */
    ls_before = ls;
    for (i = 0U; i < 6U; ++i) {
        errors = g_light_errors;
        failing_light_register = (uint16_t)(0x0AU + i);
        ap_data_reads = 0U;
        assert(ScreenLight_Read(&ls) == -1);
        assert(memcmp(&ls, &ls_before, sizeof(ls)) == 0);
        assert(g_light_errors == errors + 1U && g_light_last_i2c_error == 4U);
        assert(ap_data_reads == i + 1U);
    }
    failing_light_register = 0xFFFFU;
    assert(ScreenLight_Read(&ls) == 0 && memcmp(ls.raw, light, sizeof(light)) == 0);

    writes_before = writes;
    ScreenDevices_Scan();
    assert(probes == 126U && writes == writes_before);
    bus_high = 0; probes = 0U;
    ScreenDevices_Scan();
    assert(probes == 0U);
    assert(ScreenTouch_Read(NULL) == -1 && ScreenLight_Read(NULL) == -1);
    assert(log_lines > 0U);
    puts("screen_devices: initialization, touch validation/error recovery, AP3216C explicit registers/raw/partial failures/pair-wrap regression, scan bounds PASS");
    return 0;
}

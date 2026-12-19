/* P2. One image, same probe traffic and LTE settings in both tests.
 * VIEW is deliberately excluded from the dark measurement. */
#include "power_test.h"
#include "probe.h"
#include "screen_lcd.h"
#include "screen_logic.h"
#include "i2c.h"
#include <stdio.h>
#include <string.h>

typedef enum { VIEW, DARK, HIGH } Mode;
typedef struct {
    PowerMeter meter;
    uint64_t sum_mW, sum_mA;
    uint32_t min_mW;
    uint32_t start_ms, duration_s;
    uint32_t first_probe_count, good_reads;
    uint32_t first_error_count, failed_reads;
} Run;

static Run low_run, high_run;
static Mode mode;
static CameraState camera;
static AirState air;
static uint32_t last_activity, next_display;
static const uint16_t timeouts_s[] = {30U, 60U, 120U, 300U};
static unsigned timeout_index = 2U;
static const uint16_t ink = 0x10E6, green = 0x0349, red = 0xA904;

static void begin_run(Run *run, int low)
{
    memset(run, 0, sizeof(*run));
    Meter_Start(&run->meter, low);
    run->start_ms = HAL_GetTick();
    run->first_probe_count = Probe_Count();
    run->first_error_count = g_probe.failed;
}

static void measure(Run *run)
{
    PowerMeter *meter = &run->meter;
    uint32_t previous = meter->samples;
    uint32_t elapsed = HAL_GetTick() - run->start_ms;
    int ready = air >= AIR_ON && g_lcd_ready;
    /* Power is still useful without a probe. Show actual probe successes and
     * failures independently so a missing sensor cannot appear to have passed. */
    run->good_reads = Probe_Count() - run->first_probe_count;
    run->failed_reads = g_probe.failed - run->first_error_count;
    run->duration_s = elapsed / 1000U;
    if (mode == DARK) {
        ready = ready && camera == CAM_SLEEP && elapsed >= 2000U;
    } else {
        ready = ready && camera == CAM_STREAM;
    }
    Meter_Poll(meter, ready);
    if (meter->samples == previous) return;
    if (!previous || meter->power_mW < run->min_mW) run->min_mW = meter->power_mW;
    run->sum_mW += meter->power_mW;
    run->sum_mA += meter->current_mA;
}

static void keys_init(void)
{
    GPIO_InitTypeDef pin = {0};
    pin.Mode = GPIO_MODE_INPUT;
    pin.Pull = GPIO_NOPULL;
    pin.Pin = GPIO_PIN_10 | GPIO_PIN_11;
    HAL_GPIO_Init(GPIOE, &pin);
    pin.Pin = GPIO_PIN_11;
    HAL_GPIO_Init(GPIOD, &pin);
}

/* Only poll the FT6336 finger count. No light/proximity emitter is enabled. */
static int touching(uint32_t now)
{
    static uint32_t next_touch;
    static int down;
    uint8_t count;
    if ((int32_t)(now - next_touch) < 0) return down;
    next_touch = now + 80U;
    if (g_i2c2_init_status != HAL_OK ||
        HAL_I2C_Mem_Read(&hi2c2, 0x38U << 1, 0x02U, I2C_MEMADD_SIZE_8BIT,
                         &count, 1U, 10U) != HAL_OK) {
        next_touch = now + 2000U;
        down = 0;
    } else {
        down = (count == 1U || count == 2U);
    }
    return down;
}

static void change_mode(Mode next)
{
    if (next == DARK) HAL_GPIO_WritePin(GPIOD, GPIO_PIN_12, GPIO_PIN_SET);
    /* Waking the display alone must never start the camera. */
    if ((next == HIGH) != (mode == HIGH)) {
        Camera_SetStandby(next != HIGH);
        camera = Camera_Poll();
    }
    mode = next;
    if (mode == DARK) {
        begin_run(&low_run, 1);
    } else {
        if (mode == HIGH) begin_run(&high_run, 0);
        HAL_GPIO_WritePin(GPIOD, GPIO_PIN_12, GPIO_PIN_RESET);
    }
    last_activity = HAL_GetTick();
    next_display = last_activity;
}

static void controls(void)
{
    static ScreenKey keys[3];
    static uint32_t previous;
    uint32_t now = HAL_GetTick();
    uint8_t k1, k2, k3;
    int touch;
    if (now - previous < 5U) return;
    previous = now;
    k1 = ScreenKey_Update(&keys[0], HAL_GPIO_ReadPin(GPIOE, GPIO_PIN_10), now) & 1U;
    k2 = ScreenKey_Update(&keys[1], HAL_GPIO_ReadPin(GPIOE, GPIO_PIN_11), now) & 1U;
    k3 = ScreenKey_Update(&keys[2], HAL_GPIO_ReadPin(GPIOD, GPIO_PIN_11), now) & 1U;
    touch = touching(now);
    if (mode == DARK) {
        if (k1 || k2 || k3 || touch) change_mode(VIEW);
        return;
    }
    if (k1 || k2 || k3 || touch) last_activity = now;
    if (k1) {
        change_mode(DARK);
    } else if (k2) {
        change_mode(mode == HIGH ? VIEW : HIGH);
    } else if (mode == VIEW && k3) {
        timeout_index = (timeout_index + 1U) % (sizeof(timeouts_s) / sizeof(timeouts_s[0]));
        next_display = now;
    } else if (mode == VIEW && now - last_activity >= timeouts_s[timeout_index] * 1000U) {
        change_mode(DARK);
    }
}

static void row(uint16_t y, const char *text, uint16_t color)
{
    char padded[19];
    snprintf(padded, sizeof(padded), "%-18.18s", text);
    LCD_Text(12, y, padded, color, LCD_WHITE, 2);
}

static unsigned long capped(uint32_t count, uint32_t limit)
{
    return count > limit ? limit : count;
}

static void watts(uint16_t y, const char *label, uint32_t value, int valid)
{
    char number[16];
    LCD_Text(12, y + 4U, label, ink, LCD_WHITE, 2);
    if (valid) {
        snprintf(number, sizeof(number), "%3lu.%03lu W",
                 (unsigned long)(value / 1000U), (unsigned long)(value % 1000U));
    } else {
        strcpy(number, " --.--- W");
    }
    LCD_Text(66, y, number, valid ? green : ink, LCD_WHITE, 3);
}

static void display(void)
{
    static const char *const cam_text[] = {"START", "NO ID", "ERROR", "STALL", "RUN", "SLEEP"};
    static const char *const air_text[] = {"WAIT", "TEST", "ON", "LTE"};
    const Run *run = mode == HIGH ? &high_run : &low_run;
    const PowerMeter *meter = &run->meter;
    uint32_t n = meter->samples;
    int valid = n && !meter->overflow;
    uint32_t avg_power = n ? (uint32_t)((run->sum_mW + n / 2U) / n) : 0;
    uint32_t avg_current = n ? (uint32_t)((run->sum_mA + n / 2U) / n) : 0;
    int camera_ok = camera == (mode == HIGH ? CAM_STREAM : CAM_SLEEP);
    char line[48];
    const char *title = mode == HIGH ? "P2 HIGH    BL 100%" : "P2 LOW     REVIEW ";
    LCD_Text(12, 9, title, LCD_WHITE, ink, 2);
    snprintf(line, sizeof(line), "CAM %-5s AIR %-4s", cam_text[camera], air_text[air]);
    row(40, line, camera_ok && air >= AIR_ON ? green : red);
    snprintf(line, sizeof(line), "PROBE %-5s %6lu", Probe_Ready() ? "OK" : "NO RX",
             capped(Probe_Count(), 999999U));
    row(62, line, Probe_Ready() ? green : red);
    if (mode == HIGH) watts(91, "NOW", meter->power_mW, meter->valid);
    else watts(91, "MIN", run->min_mW, valid);
    watts(124, "AVG", avg_power, valid);
    watts(157, "MAX", meter->max_mW, valid);
    if (valid) {
        snprintf(line, sizeof(line), "MA AVG%4lu MAX%4lu",
                 (unsigned long)avg_current, (unsigned long)meter->max_mA);
        row(193, line, ink);
    } else {
        row(193, meter->overflow ? "OVER RANGE" : "NO SAMPLES", red);
    }
    if (meter->overflow) {
        row(216, "RESTART TEST", red);
    } else if (run->duration_s && !meter->valid) {
        row(216, "INA226 NO DATA", red);
    } else if (!run->duration_s && mode == VIEW) {
        row(216, "K1 START DARK", ink);
    } else {
        snprintf(line, sizeof(line), "%5luS RX%5lu E%2lu",
                 capped(run->duration_s, 99999U), capped(run->good_reads, 99999U),
                 capped(run->failed_reads, 99U));
        row(216, line, run->failed_reads || !run->good_reads ? red : green);
    }
    row(251, mode == HIGH ? "K1 DARK   K2 BACK" : "K1 DARK   K2 HIGH", ink);
    if (mode == HIGH) {
        row(276, camera_ok && air >= AIR_ON && meter->valid ? "HIGH HOLD" : "STATS PAUSED",
            camera_ok && air >= AIR_ON && meter->valid ? green : red);
        row(298, " ", ink);
    } else {
        uint32_t seconds = timeouts_s[timeout_index];
        uint32_t elapsed = (HAL_GetTick() - last_activity) / 1000U;
        snprintf(line, sizeof(line), "K3 TIMEOUT %3lu S", (unsigned long)seconds);
        row(276, line, ink);
        snprintf(line, sizeof(line), "DARK IN    %3lu S",
                 (unsigned long)(elapsed < seconds ? seconds - elapsed : 0U));
        row(298, line, ink);
    }
}

static void draw_frame(void)
{
    LCD_FillRect(0, 0, LCD_WIDTH, 33, ink);
    LCD_FillRect(12, 82, 216, 2, ink);
    LCD_FillRect(12, 240, 216, 2, ink);
}

int main(void)
{
    uint32_t retry_display;
    Board_Init();
    keys_init();
    MX_I2C2_Init();
    Air_Init();
    Probe_Init();
    Camera_SetStandby(1);
    draw_frame();
    last_activity = next_display = HAL_GetTick();
    retry_display = last_activity + 5000U;
    for (;;) {
        Probe_Poll();
        air = Air_Poll();
        camera = Camera_Poll();
        controls();
        if (mode == DARK) measure(&low_run);
        if (mode == HIGH) measure(&high_run);
        if (mode != DARK && (int32_t)(HAL_GetTick() - next_display) >= 0) {
            if (!g_lcd_ready && (int32_t)(HAL_GetTick() - retry_display) >= 0) {
                Screen_Init();
                draw_frame();
                retry_display = HAL_GetTick() + 5000U;
            }
            display();
            next_display = HAL_GetTick() + 1000U;
        }
        if (mode != HIGH) __WFI();
    }
}

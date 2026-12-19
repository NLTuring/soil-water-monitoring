/* A3. One owner of the ST7789 display. Buttons work without I2C.
 * Each foreground pass paints at most one changed line or one JPEG slice.
 * The poller never accesses UART4, PA0, camera pins, or the shared reset. */
#include "a3_ui.h"
#include "a3_schedule.h"
#include "a3_ui_jpeg.h"
#include "a3_app.h"
#include "a3_gps.h"
#include "station_time.h"
#include "a3_history.h"
#include "screen_lcd.h"
/* Keep the original rendering for the bridge and its ASCII-only test stub. */
#if defined(A3_BRIDGE_LAB) || (defined(A3_UI_TEST) && !defined(A3_UI_TEST_CN))
#define A3_UI_LEGACY
#endif
#ifdef A3_UI_LEGACY
#define UI_TEXT(original, translated) original
#define UI_LEN(original) original
#define A3_ZH_BYTES 21U
#define zh_gps(text) (text)
#define zh_camera(text) (text)
#define zh_sync(text, out) (text)
#define zh_power(text, out) (text)
#define zh_battery(text) (text)
#else
#define UI_TEXT(original, translated) translated
#define UI_LEN(original) A3_ZH_BYTES
#include "a3_ui_zh.h"
#endif
#ifndef A3_UI_TEST
#include "i2c.h"
#endif
#include <stdio.h>
#include <string.h>

#define UL(x) ((unsigned long)(x))
#define NAVY  0x1129U
#define GREEN 0x036BU
#define ALERT 0xA102U
#define UNSET 0x93A0U
#define PAPER 0xFFFFU
#define SOFT  0xE739U
#define MUTED 0x39EBU
#define HEADER 0x018DU

typedef enum {
    HOME, MENU, DATA_LOG, PHOTO, ALBUM, POSITION, POWER, SETTINGS, PANEL, ALARMS,
    NUMBER, ALARM_EDIT, CLOCK_EDIT, FIND, RECORD_EDIT, LIMIT_EDIT, HEALTH
} Page;
typedef enum { SAMPLE, SEND_MIN, LIGHT, DARK_S } Field;
typedef struct { char text[A3_ZH_BYTES]; uint16_t ink, paper; } Line;
typedef struct { uint32_t changed, down; uint8_t raw, stable, consumed; } Key;

static struct {
    Line home[12], lines[12];
    A3Config draft;
    A3Photo photo;
    StationRecord row;
    Key k1,k2,k3;
    uint32_t touch_due, idle, hint_since, refreshed, back, saved;
    uint32_t target, before; /* requested reverse index and inclusive UTC limit */
    uint16_t dirty;
    uint8_t available, focus, touch, asleep, level, blocked, toast_fail;
    uint8_t started, redraw, preview, have_saved;
    char hint[A3_ZH_BYTES], read_error[A3_ZH_BYTES];
    Page page, parent;
    Field item;
    unsigned index, step, jump, field, values[6], enabled;
    int mounted, pending, found, thumb;
} ui;
static const unsigned steps[] = {1U, 10U, 100U, 1000U, 2880U, 10000U, 100000U, 1000000U};
#define STEP_COUNT (sizeof(steps) / sizeof(steps[0]))
static const unsigned increments[] = {1U, 5U, 10U, 60U, 300U};
static const char *const names[] = {UI_TEXT("SAMPLE EVERY", "采样间隔"), UI_TEXT("UPLOAD EVERY", "上传间隔"), UI_TEXT("BRIGHTNESS", "屏幕亮度"), UI_TEXT("SCREEN OFF", "息屏延时")};
static const char *const units[] = {UI_TEXT("S", "秒"), UI_TEXT("MIN", "分钟"), "%", UI_TEXT("S", "秒")};
static const unsigned low[] = {10U, 1U, 5U, 15U};
static const unsigned high[] = {3600U, 120U, 100U, 3600U};
static const char *const parts[] = {UI_TEXT("YEAR", "年"), UI_TEXT("MONTH", "月"), UI_TEXT("DAY", "日"), UI_TEXT("HOUR", "时"), UI_TEXT("MINUTE", "分"), UI_TEXT("SECOND", "秒")};

static void hardware_init(void)
{
    GPIO_InitTypeDef pin = {0};
    __HAL_RCC_GPIOE_CLK_ENABLE();
    __HAL_RCC_GPIOD_CLK_ENABLE();
    pin.Mode = GPIO_MODE_INPUT;
    pin.Pull = GPIO_NOPULL;
    pin.Pin = GPIO_PIN_10 | GPIO_PIN_11;
    HAL_GPIO_Init(GPIOE, &pin); /* K1, K2: active high, external pull-downs */
    pin.Pin = GPIO_PIN_11;
    HAL_GPIO_Init(GPIOD, &pin); /* K3 */
    /* S2: PD12 / TIM4_CH1. APB1 36 MHz, timer clock 72 MHz. PNP active low. */
    __HAL_RCC_TIM4_CLK_ENABLE();
    TIM4->PSC = 71U;
    TIM4->ARR = 999U;
    TIM4->CCR1 = 0U;
    TIM4->CCMR1 = TIM_CCMR1_OC1M_1 | TIM_CCMR1_OC1M_2 | TIM_CCMR1_OC1PE;
    TIM4->CCER = TIM_CCER_CC1E | TIM_CCER_CC1P;
    TIM4->CR1 = TIM_CR1_ARPE;
    TIM4->EGR = TIM_EGR_UG;
    TIM4->CR1 |= TIM_CR1_CEN;
    pin.Mode = GPIO_MODE_AF_PP;
    pin.Speed = GPIO_SPEED_FREQ_LOW;
    pin.Pin = GPIO_PIN_12;
    pin.Alternate = GPIO_AF2_TIM4;
    HAL_GPIO_Init(GPIOD, &pin);
}

static void brightness(unsigned percent) { TIM4->CCR1 = percent * 10U; }
static int raw_key(unsigned k)
{
    return HAL_GPIO_ReadPin(k == 3U ? GPIOD : GPIOE, k == 1U ? GPIO_PIN_10 : GPIO_PIN_11);
}

/* Invalid or two-finger packets block actions until an all-up packet. */
static int touch_read(unsigned *y)
{
    uint8_t p[5];
    unsigned event, x;
    if (g_i2c2_init_status != HAL_OK ||
        HAL_I2C_Mem_Read(&hi2c2, 0x38U << 1, 0x02U, I2C_MEMADD_SIZE_8BIT,
                         p, sizeof(p), 10U) != HAL_OK) return -1;
    if (!(p[0] & 15U)) return 0;
    if ((p[0] & 15U) != 1U) return 2;
    event = p[1] >> 6;
    if (event == 1U) return 0;
    x = ((p[1] & 15U) << 8) | p[2];
    *y = ((p[3] & 15U) << 8) | p[4];
    return (event > 2U || (p[3] >> 4) == 15U || x >= 240U || *y >= 320U) ? 2 : 1;
}
static void make_line(Line *p, const char *text, unsigned ink, unsigned paper)
{
#ifdef A3_UI_LEGACY
    size_t n = strlen(text);
    if (n > 20U) n = 20U;
    memcpy(p->text, text, n);
    memset(p->text + n, ' ', 20U - n);
    p->text[20] = 0;
#else
    size_t n = zh_fit(text, LCD_WIDTH);
    memset(p->text, 0, sizeof(p->text));
    memcpy(p->text, text, n);
#endif
    p->ink = (uint16_t)ink;
    p->paper = (uint16_t)paper;
}

static void set_line(unsigned r, const Line *p)
{
    /* Line has padding after text. Comparing it can repaint unchanged rows
     * forever, starving keys and JPEG slices behind the dirty mask. */
    const Line *old = &ui.lines[r];
    if (old->ink != p->ink || old->paper != p->paper ||
        memcmp(old->text, p->text, sizeof(p->text))) {
        ui.lines[r] = *p;
        ui.dirty |= (uint16_t)(1U << r);
    }
}

static void line(unsigned r, const char *text, unsigned ink, unsigned paper)
{
    Line p;
    make_line(&p, text, ink, paper);
    set_line(r, &p);
}

static void paint(void)
{
    unsigned r;
    for (r = 0; r < 12U; ++r) {
        if (ui.dirty & (1U << r)) {
            const Line *p = &ui.lines[r];
            uint16_t y = (uint16_t)(26U * r);
            LCD_FillRect(0, y, 240, 5, p->paper);
#ifdef A3_UI_LEGACY
            LCD_Text(0, (uint16_t)(y + 5U), p->text, p->ink, p->paper, 2);
#else
            zh_draw((uint16_t)(y + 5U), p->text, p->ink, p->paper);
#endif
            LCD_FillRect(0, (uint16_t)(y + 21U), 240, (uint16_t)(r == 11U ? 13U : 5U), p->paper);
            ui.dirty &= (uint16_t)~(1U << r);
            return;
        }
    }
}

static void title(const char *name)
{
    char label[UI_LEN(32)];
#ifdef A3_UI_LEGACY
    snprintf(label, sizeof(label), " %-14.14s BACK", name);
#else
    zh_title(label, name);
#endif
    line(0, label, PAPER, HEADER);
}

static void button(unsigned i, const char *label, const char *value)
{
    char text[UI_LEN(32)];
    unsigned bg = i == ui.focus ? GREEN : (i & 1U) ? SOFT : PAPER;
    ui.available |= (uint8_t)(1U << i);
    snprintf(text, sizeof(text), " %s", label);
    line(1U + i * 2U, text, i == ui.focus ? PAPER : NAVY, bg);
    snprintf(text, sizeof(text), "  %s", value);
    line(2U + i * 2U, text, i == ui.focus ? PAPER : MUTED, bg);
}

static void hint(const char *msg, int error, uint32_t now)
{
    snprintf(ui.hint, sizeof(ui.hint), UI_TEXT("%.20s", "%s"), msg);
    ui.toast_fail = (uint8_t)(error != 0);
    ui.hint_since = now;
}

static void date_line(uint32_t t)
{
    char stamp[20];
    StationTime_Format(t, stamp);
    line(1, t ? stamp : UI_TEXT("TIME UNSET", "时间未校准"), t ? GREEN : UNSET, PAPER);
}

/* The two single-line buttons at the bottom stay outside the thumbnail. */
static void small_button(unsigned r, unsigned i, const char *text)
{
    ui.available |= (uint8_t)(1U << i);
    line(r, text, ui.focus == i ? PAPER : NAVY, ui.focus == i ? GREEN : SOFT);
}

static void history(void)
{
    const StationRecord *r = &ui.row;
    char t[UI_LEN(46)];
    int temp = r->temp_x10;
    title(ui.before ? UI_TEXT("TF BY TIME", "按时间查看记录") : UI_TEXT("TF HISTORY", "历史记录"));
    if (ui.pending || !ui.found) {
        line(1, !ui.mounted ? UI_TEXT("NO RECORD / NO TF", "无存储卡记录") : ui.pending ? UI_TEXT("READING TF", "正在读卡") :
             ui.read_error[0] ? UI_TEXT("TF READ ERROR", "存储卡读取失败") : ui.before ? UI_TEXT("NO DATED MATCH", "无匹配记录") : UI_TEXT("NO RECORD", "暂无记录"),
             !ui.mounted || ui.read_error[0] ? ALERT : NAVY, PAPER);
        line(2, !ui.mounted ? UI_TEXT("INSERT CARD", "请插入存储卡") : ui.read_error, ALERT, PAPER);
        line(3, ui.before ? UI_TEXT("EXCLUDES TIME UNSET", "不含未校时记录") : "", MUTED, PAPER);
        line(4, "", NAVY, PAPER);
    } else {
        if (!r->utc) {
            snprintf(t, sizeof(t), UI_TEXT("UNSET %lu MS", "未校时 %lu毫秒"), UL(r->uptime_ms));
            line(1, t, UNSET, PAPER);
        } else date_line(r->utc);
        snprintf(t, sizeof(t), "%08lX/%lu", UL(r->boot), UL(r->seq));
        line(2, t, MUTED, PAPER);
        if (r->error) {
            snprintf(t, sizeof(t), UI_TEXT("PROBE ERROR %u", "探针错误%u"), (unsigned)r->error);
            line(3, t, ALERT, PAPER);
            line(4, UI_TEXT("NO VALID READING", "暂无有效读数"), ALERT, PAPER);
        } else {
            if (temp < 0) temp = -temp;
            snprintf(t, sizeof(t), UI_TEXT("T %s%d.%d W %u.%u%%", "温度%s%d.%d度 含水率%u.%u%%"), r->temp_x10 < 0 ? "-" : "",
                     temp / 10, temp % 10, r->water_x10 / 10U, r->water_x10 % 10U);
            line(3, t, NAVY, PAPER);
            snprintf(t, sizeof(t), UI_TEXT("EC %u PH %u.%u", "电导率%u 酸碱度%u.%u"), (unsigned)r->ec, r->ph_x10 / 10U, r->ph_x10 % 10U);
            line(4, t, NAVY, PAPER);
        }
    }
#ifdef A3_UI_LEGACY
    snprintf(t, sizeof(t), "%u %s", steps[ui.jump], ui.jump ? "RECORDS" : "RECORD");
#else
    snprintf(t, sizeof(t), "%u条", steps[ui.jump]);
#endif
    button(2, UI_TEXT("JUMP BY", "跳转步长"), t);
    snprintf(t, sizeof(t), UI_TEXT("BACK %lu", "距最新%lu条"), UL(ui.pending || !ui.found ? ui.target : ui.back));
    button(3, UI_TEXT("OLDER", "更早记录"), t);
    small_button(9, 4, UI_TEXT(" NEWER / REFRESH", " 更新记录或刷新"));
    small_button(10, 5, UI_TEXT(" FIND RECORD / TIME", " 按条数或时间查找"));
}

static void find_page(void)
{
    char date[20];
    title(UI_TEXT("FIND HISTORY", "查找历史"));
    button(0, UI_TEXT("BY RECORD", "按条数查找"), UI_TEXT("0 IS LATEST", "0为最新记录"));
    button(1, UI_TEXT("BY DATE AND TIME", "按日期时间查找"), UI_TEXT("AT OR BEFORE UTC+8", "截止至北京时间"));
    button(2, UI_TEXT("LATEST", "回到最新"), UI_TEXT("CLEAR TIME FILTER", "清除时间筛选"));
    line(7, ui.before ? UI_TEXT("TIME LIMIT UTC+8", "截止北京时间") : UI_TEXT("ALL RECORDS", "全部记录"), MUTED, SOFT);
    StationTime_Format(ui.before, date);
    line(8, ui.before ? date : UI_TEXT("INCLUDES TIME UNSET", "包含未校时记录"), NAVY, SOFT);
    line(9, UI_TEXT("TIME SEARCH SKIPS", "按时间查找时跳过"), MUTED, PAPER);
    line(10, UI_TEXT("UNSET RECORDS", "未校时记录"), MUTED, PAPER);
}

static void album(void)
{
    unsigned i;
    char t[UI_LEN(40)];
    title(UI_TEXT("TF PHOTOS", "存储卡相册"));
    if (ui.found) {
        date_line(ui.photo.utc);
        snprintf(t, sizeof(t), UI_TEXT("%08lX SHOT %lu", "%08lX 第%lu张"), UL(ui.photo.group), UL(ui.photo.slot + 1U));
        line(2, t, NAVY, PAPER);
        snprintf(t, sizeof(t), UI_TEXT("%lu B  %s", "%lu字节 %s"), UL(ui.photo.bytes),
                 ui.thumb < 0 ? UI_TEXT("BAD JPEG", "照片损坏") : ui.thumb > 0 ? UI_TEXT("CRC OK", "校验通过") : UI_TEXT("READING", "读取中"));
        line(8, t, ui.thumb < 0 ? ALERT : GREEN, PAPER);
    } else {
        line(1, ui.pending ? UI_TEXT("READING TF", "正在读卡") : UI_TEXT("NO PHOTO", "暂无照片"), ALERT, PAPER);
        line(2, "", NAVY, PAPER);
        line(8, "", NAVY, PAPER);
    }
    for (i = 3; i <= 7; ++i) line(i, "", PAPER, NAVY);
    small_button(9, 3, UI_TEXT(" OLDER PHOTO", " 更早照片"));
    small_button(10, 4, UI_TEXT(" NEWER / REFRESH", " 更新记录或刷新"));
}

static void coord(unsigned r, const char *label, int32_t e6)
{
    char t[36];
    uint32_t n = e6 < 0 ? 0U - (uint32_t)e6 : (uint32_t)e6;
    snprintf(t, sizeof(t), "%s %s%lu.%06lu", label, e6 < 0 ? "-" : "", UL(n / 1000000U), UL(n % 1000000U));
    line(r, t, NAVY, PAPER);
}

static void location(void)
{
    int32_t lat, lon;
#ifndef A3_UI_LEGACY
    char dynamic[A3_ZH_BYTES];
#endif
    title(UI_TEXT("GNSS", "卫星定位"));
    line(1, UI_TEXT("STATUS", "定位状态"), MUTED, PAPER);
    line(2, zh_gps(A3GPS_State()), GREEN, PAPER);
    line(3, UI_TEXT("LAST FIX THIS BOOT", "本次开机最近定位"), MUTED, SOFT);
    if (A3GPS_Fix(&lat, &lon)) {
        coord(4, UI_TEXT("LAT", "纬度"), lat);
        coord(5, UI_TEXT("LON", "经度"), lon);
    } else {
        line(4, UI_TEXT("NO FIX YET", "暂无定位"), NAVY, PAPER);
        line(5, "", NAVY, PAPER);
    }
    line(6, A3GPS_OffAlarm() ? UI_TEXT("GNSS OFF FAILED", "关闭定位失败") : "", ALERT, PAPER);
    set_line(7, &ui.home[10]);
    line(8, zh_sync(A3_Sync(), dynamic), MUTED, SOFT);
    button(4, UI_TEXT("LOCATE NOW", "立即定位"), UI_TEXT("KEEP LAST ON FAIL", "失败则保留上次位置"));
}

static void readable(char *text, unsigned item, unsigned value)
{
    snprintf(text, 32, "%u %s", value, units[item]);
}

static void clock_value(char *t)
{
    unsigned *v = ui.values;
    snprintf(t, 40, "%04u-%02u-%02u %02u:%02u:%02u", v[0], v[1], v[2], v[3], v[4], v[5]);
}

static void metric(unsigned r, const char *name, uint32_t value, int fault)
{
    char t[UI_LEN(32)];
    snprintf(t, sizeof(t), UI_TEXT("%-10s%10lu", "%s %lu"), name, UL(value));
    line(r, t, fault && value ? ALERT : NAVY, r & 1U ? PAPER : SOFT);
}

static void health(void)
{
    const A3Stats *s = A3Station_Stats();
    char t[UI_LEN(24)];
    title(UI_TEXT("DEVICE HEALTH", "设备运行状态"));
    snprintf(t, sizeof(t), UI_TEXT("BOOT        %08lX", "启动编号 %08lX"), UL(s->boot));
    line(1, t, GREEN, PAPER);
    metric(2, UI_TEXT("LATE MS", "采样延迟"), s->late_ms, 0);
    metric(3, UI_TEXT("MISSED", "漏采次数"), s->missed, 1);
    metric(4, UI_TEXT("LOST", "丢弃条数"), s->lost, 1);
    metric(5, UI_TEXT("SAVE MS", "保存耗时"), s->save_ms, 0);
    metric(6, UI_TEXT("MOUNT MS", "挂载耗时"), s->mount_ms, 0);
    metric(7, UI_TEXT("UI MS", "界面耗时"), s->ui_ms, 0);
    metric(8, UI_TEXT("AIR GAP MS", "通信服务间隔"), s->air_gap_ms, 0);
    metric(9, UI_TEXT("RX OVF", "接收溢出"), s->overflow, 1);
    metric(10, UI_TEXT("UART ERR", "串口错误"), s->uart_errors, 1);
    line(11, UI_TEXT("MAX MS   K1 BACK", "最大耗时用毫秒 1返回"), PAPER, NAVY);
}

static void render(uint32_t now)
{
    unsigned i;
    char t[UI_LEN(48)];
#ifndef A3_UI_LEGACY
    char dynamic[A3_ZH_BYTES];
#endif
    const A3Config *c = A3_Config();
    ui.available = 0;
    switch (ui.page) {
    case HOME:
        line(0, UI_TEXT(" A3 SOIL K1 OFF MENU", " 水土监测 1息屏 菜单"), PAPER, HEADER);
        for (i = 1; i < 12; ++i) set_line(i, &ui.home[i]);
        return;
    case MENU:
        title(UI_TEXT("STATION", "监测站菜单"));
        button(0, UI_TEXT("TF HISTORY", "历史记录"), UI_TEXT("RECORD OR TIME", "按条数或时间"));
        button(1, UI_TEXT("CAMERA", "相机"), zh_camera(A3_Shutter()));
        button(2, UI_TEXT("LOCATION", "定位"), zh_gps(A3GPS_State()));
        button(3, UI_TEXT("POWER AND SYNC", "电源与同步"), zh_sync(A3_Sync(), dynamic));
        button(4, UI_TEXT("SETTINGS", "设置"), UI_TEXT("TIME AND SCHEDULE", "时间与采传设置"));
        break;
    case HEALTH: health(); return;
    case DATA_LOG: history(); break;
    case FIND: find_page(); break;
    case RECORD_EDIT:
        title(UI_TEXT("FIND RECORD", "查找记录"));
        snprintf(t, sizeof(t), UI_TEXT("BACK %u", "距最新%u条"), ui.values[0]);
        line(1, t, GREEN, PAPER);
        line(2, UI_TEXT("0 IS LATEST", "0为最新记录"), MUTED, PAPER);
        snprintf(t, sizeof(t), "%u", steps[ui.step]);
        button(1, UI_TEXT("CHANGE STEP", "切换步长"), t);
        button(2, UI_TEXT("MINUS", "减小"), t);
        button(3, UI_TEXT("PLUS", "增大"), t);
        button(4, UI_TEXT("FIND RECORD", "查找记录"), UI_TEXT("ALL TIMES", "不限时间"));
        break;
    case ALBUM: album(); break;
    case POSITION: location(); break;
    case PHOTO:
        title(UI_TEXT("CAMERA", "相机"));
        line(1, zh_camera(A3Cam_State()), NAVY, PAPER);
        line(2, zh_camera(A3_Shutter()), GREEN, PAPER);
        button(1, UI_TEXT("TAKE ONE", "拍一张"), UI_TEXT("1280 X 960", "1280×960"));
        button(2, UI_TEXT("TAKE FOUR", "拍四张"), UI_TEXT("SAME VIEW FOR NOW", "暂用同一视角"));
        button(3, UI_TEXT("TF PHOTOS", "存储卡相册"), UI_TEXT("VIEW ORIGINALS /8", "原图八分之一预览"));
        button(4, UI_TEXT("DAILY TIMES", "定时拍照"), UI_TEXT("UP TO 4 GROUPS", "最多4组"));
        break;
    case POWER:
        title(UI_TEXT("POWER AND SYNC", "电源与同步"));
        line(1, UI_TEXT("BATTERY", "电池电量"), MUTED, PAPER);
        line(2, zh_battery(A3_Battery()), NAVY, PAPER);
        line(3, UI_TEXT("BOARD INPUT", "主板输入"), MUTED, SOFT);
        line(4, zh_power(A3_Power(), dynamic), NAVY, SOFT);
        button(2, UI_TEXT("DEVICE HEALTH", "设备运行状态"), zh_sync(A3_Sync(), dynamic));
        set_line(7, &ui.home[10]);
        set_line(8, &ui.home[11]);
        button(4, UI_TEXT("UPLOAD NOW", "立即上传"), UI_TEXT("SEAL TF BATCH", "将卡内记录打包"));
        break;
    case SETTINGS:
        title(UI_TEXT("SETTINGS", "设置"));
        readable(t, SAMPLE, c->sample_s);
        button(0, names[SAMPLE], t);
        readable(t, SEND_MIN, c->upload_min);
        button(1, names[SEND_MIN], t);
        snprintf(t, sizeof(t), UI_TEXT("%u GROUPS", "%u组"), (unsigned)c->count);
        button(2, UI_TEXT("DAILY TIMES", "定时拍照"), t);
        button(3, UI_TEXT("DISPLAY", "屏幕设置"), UI_TEXT("LIGHT AND TIMEOUT", "亮度与息屏时间"));
        button(4, UI_TEXT("SET CLOCK", "设置时钟"), UI_TEXT("BEIJING UTC+8", "北京时间"));
        break;
    case PANEL:
        title(UI_TEXT("DISPLAY", "屏幕设置"));
        readable(t, LIGHT, c->brightness);
        button(0, names[LIGHT], t);
        readable(t, DARK_S, c->dark_s);
        button(1, names[DARK_S], t);
        line(5, UI_TEXT("FIRST PRESS WAKES", "首次按键仅唤醒"), MUTED, PAPER);
        line(6, UI_TEXT("WITHOUT AN ACTION", "不触发操作"), MUTED, PAPER);
        for (i = 7; i <= 10; ++i) line(i, "", NAVY, PAPER);
        break;
    case ALARMS:
        title(UI_TEXT("DAILY TIMES", "定时拍照"));
        for (i = 0; i < 4U; ++i) {
            snprintf(t, sizeof(t), "%02u:%02u", c->minute[i] / 60U, c->minute[i] % 60U);
            if (i < c->count) button(i, t, UI_TEXT("EDIT OR REMOVE", "编辑或移除"));
            else if (i == c->count) button(i, UI_TEXT("ADD TIME", "新增时段"), UI_TEXT("FOUR SHOTS", "拍四张照片"));
            else {
                line(1U+i*2U, "", NAVY, PAPER);
                line(2U+i*2U, "", NAVY, PAPER);
            }
        }
        line(9, UI_TEXT("BEIJING UTC+8", "北京时间"), NAVY, SOFT);
        line(10, StationTime_Utc() ? UI_TEXT("CLOCK SET", "时钟已设置") : UI_TEXT("SET CLOCK FIRST", "请先设置时钟"),
             StationTime_Utc() ? GREEN : ALERT, SOFT);
        break;
    case NUMBER:
        title(names[ui.item]);
        readable(t, ui.item, ui.values[0]);
        line(1, t, GREEN, PAPER);
        snprintf(t, sizeof(t), UI_TEXT("RANGE %u - %u", "范围 %u - %u"), low[ui.item], high[ui.item]);
        line(2, t, NAVY, PAPER);
        readable(t, ui.item, increments[ui.step]);
        button(1, UI_TEXT("CHANGE STEP", "切换步长"), t);
        button(2, UI_TEXT("MINUS", "减小"), t);
        button(3, UI_TEXT("PLUS", "增大"), t);
        button(4, UI_TEXT("SAVE", "保存"), UI_TEXT("APPLY TO STATION", "应用到监测站"));
        break;
    case LIMIT_EDIT: case CLOCK_EDIT:
        title(ui.page == LIMIT_EDIT ? UI_TEXT("AT OR BEFORE", "截止时间") : UI_TEXT("SET CLOCK", "设置时钟"));
        clock_value(t);
        if (ui.page == LIMIT_EDIT) button(0, t, UI_TEXT("END OF DAY UTC+8", "北京时间当日末"));
        else {
            line(1, t, NAVY, PAPER);
            line(2, UI_TEXT("BEIJING UTC+8", "北京时间"), MUTED, PAPER);
        }
        button(1, UI_TEXT("NEXT FIELD", "切换字段"), parts[ui.field]);
        button(2, UI_TEXT("MINUS", "减小"), parts[ui.field]);
        button(3, UI_TEXT("PLUS", "增大"), parts[ui.field]);
        if (ui.page == LIMIT_EDIT) button(4, UI_TEXT("FIND BY TIME", "按时间查找"), UI_TEXT("NO CLOCK CHANGE", "不修改时钟"));
        else button(4, UI_TEXT("SET CLOCK", "设置时钟"), UI_TEXT("START AT THIS TIME", "从此刻开始计时"));
        break;
    case ALARM_EDIT:
        title(UI_TEXT("DAILY TIME", "拍照时段"));
        snprintf(t, sizeof(t), "%02u:%02u  %s", ui.values[3], ui.values[4], ui.enabled ? UI_TEXT("ENABLED", "已启用") : UI_TEXT("REMOVE", "移除"));
        button(0, t, UI_TEXT("ENABLE OR REMOVE", "启用或移除"));
        button(1, UI_TEXT("NEXT FIELD", "切换字段"), parts[ui.field]);
        button(2, UI_TEXT("MINUS", "减小"), parts[ui.field]);
        button(3, UI_TEXT("PLUS", "增大"), parts[ui.field]);
        button(4, UI_TEXT("SAVE", "保存"), UI_TEXT("APPLY TO STATION", "应用到监测站"));
        break;
    }
    if (ui.hint[0] && now - ui.hint_since >= 2500U) ui.hint[0] = 0;
    if (ui.hint[0]) line(11, ui.hint, PAPER, ui.toast_fail ? ALERT : GREEN);
    else if (ui.page == DATA_LOG && ui.pending) line(11, UI_TEXT("K1 CANCEL  K2 NEXT", "1取消 2下一项"), PAPER, NAVY);
    else if (ui.page == DATA_LOG && ui.found && ui.read_error[0])
        line(11, ui.read_error, PAPER, ALERT);
    else line(11, UI_TEXT("1 BACK  2 NEXT  3 OK", "1返回 2下一项 3确认"), PAPER, NAVY);
}

static uint32_t add_index(uint32_t n, uint32_t by)
{
    return n > 0xffffffffU - by ? 0xffffffffU : n + by;
}

static void request_record(uint32_t target)
{
    ui.target = target;
    ui.read_error[0] = 0;
    ui.pending = ui.mounted;
    /* Start only captures a cursor. Step is the sole I/O operation. */
    if (ui.pending) A3History_Start(target, ui.before);
}

static void open_page(Page page)
{
    Page prev = ui.page;
    if (prev == DATA_LOG && ui.pending) A3History_Cancel();
    if (prev == HOME || prev == MENU) ui.parent = prev;
    ui.page = page;
    ui.focus = page == PHOTO || page == NUMBER || page == CLOCK_EDIT ||
               page == RECORD_EDIT || page == LIMIT_EDIT ? 1U :
               page == ALBUM || page == DATA_LOG ? 3U :
               page == POWER ? 2U : page == POSITION ? 4U : 0U;
    ui.hint[0] = 0;
    ui.step = ui.preview = 0;
    ui.pending = 0;
    ui.blocked = ui.redraw = 1U;
    if (page == ALBUM || (page == DATA_LOG && (prev == HOME || prev == MENU))) {
        ui.back = ui.target = ui.before = ui.jump = 0;
        ui.thumb = ui.found = 0;
        if (page == ALBUM) ui.pending = ui.mounted;
        else request_record(0);
    }
    /* Repaint any thumbnail pixels not represented by the text cache. */
    if (prev == ALBUM || page == ALBUM) ui.dirty |= 0xf8U;
}

static void find_records(uint32_t back, uint32_t before)
{
    open_page(DATA_LOG);
    ui.before = before;
    ui.back = ui.jump = 0;
    ui.found = 0;
    request_record(back);
}

static void go_back(void)
{
    switch (ui.page) {
    case MENU: open_page(HOME); break;
    case HEALTH: open_page(POWER); break;
    case FIND:
        open_page(DATA_LOG);
        if (!ui.found) request_record(ui.target);
        break;
    case RECORD_EDIT: case LIMIT_EDIT: open_page(FIND); break;
    case ALBUM: open_page(PHOTO); break;
    case PANEL: case CLOCK_EDIT: open_page(SETTINGS); break;
    case ALARMS: open_page(ui.index ? PHOTO : SETTINGS); break;
    case ALARM_EDIT: open_page(ALARMS); break;
    case NUMBER: open_page(ui.item >= LIGHT ? PANEL : SETTINGS); break;
    default: open_page(ui.parent); break;
    }
}

static unsigned current(unsigned item)
{
    const A3Config *c = &ui.draft;
    if (item == SAMPLE) return c->sample_s;
    if (item == SEND_MIN) return c->upload_min;
    if (item == LIGHT) return c->brightness;
    return c->dark_s;
}

static void edit_number(Field item)
{
    open_page(NUMBER);
    ui.item = item;
    ui.draft = *A3_Config();
    ui.values[0] = current(item);
    if (item == LIGHT) { ui.step = 2; ui.preview = 1; }
}

static void edit_date(Page page)
{
    char date[20];
    unsigned i, k = 0;
    uint32_t utc = StationTime_Utc();
    if (page == LIMIT_EDIT) {
        if (ui.before) utc = ui.before;
        else if (!utc && ui.found) utc = ui.row.utc;
    }
    open_page(page);
    StationTime_Format(utc, date);
    if (date[0] == '-') memcpy(date, "2026-01-01 00:00:00", 20);
    for (i = 0; i < 6U; ++i) {
        unsigned n = i ? 2U : 4U;
        ui.values[i] = 0;
        while (n--) ui.values[i] = ui.values[i] * 10U + (unsigned)(date[k++] - '0');
        ++k;
    }
    ui.field = 0;
}

static void change_field(int positive)
{
    static const unsigned minval[6] = {2001,1,1,0,0,0};
    static const unsigned maxval[6] = {2099,12,31,23,59,59};
    unsigned idx = ui.field, v = ui.values[idx];
    if (positive) v = v >= maxval[idx] ? minval[idx] : v + 1U;
    else v = v <= minval[idx] ? maxval[idx] : v - 1U;
    ui.values[idx] = v;
}

static int alarm(A3Config *out)
{
    unsigned i, n = 0, t = ui.values[3] * 60U + ui.values[4];
    for (i = 0; i < ui.draft.count; ++i) {
        if (i != ui.values[0]) out->minute[n++] = ui.draft.minute[i];
    }
    if (ui.enabled) {
        if (n >= 4U) return 0;
        for (i = n; i && out->minute[i-1U] > t; --i) out->minute[i] = out->minute[i-1U];
        if (i && out->minute[i-1U] == t) return 0;
        out->minute[i] = (uint16_t)t;
        n++;
    }
    out->count = (uint8_t)n;
    while (n < 4U) out->minute[n++] = 0;
    return 1;
}

static void save(uint32_t now, int can_io)
{
    A3Config c = ui.draft;
    if (ui.page == CLOCK_EDIT || ui.page == LIMIT_EDIT) {
        char digits[40];
        uint32_t before;
        unsigned *v = ui.values;
        snprintf(digits, sizeof(digits), "%04u%02u%02u%02u%02u%02u", v[0], v[1], v[2], v[3], v[4], v[5]);
        if (ui.page == LIMIT_EDIT) {
            if (!ui.mounted) hint(UI_TEXT("NO TF", "无存储卡"), 1, now);
            else if (A3History_Parse(digits, &before) != 1 || !before) hint(UI_TEXT("INVALID DATE", "日期无效"), 1, now);
            else find_records(0, before);
            return;
        }
        if (!StationTime_SetLocal(digits)) { hint(UI_TEXT("INVALID DATE", "日期无效"), 1, now); return; }
        go_back();
        hint(UI_TEXT("TIME SET", "时间已设置"), 0, now);
        return;
    }
    /* Keep the draft on failure, but restore actual panel brightness. */
    ui.preview = 0;
    if (!ui.mounted) { hint(UI_TEXT("NO TF", "无存储卡"), 1, now); return; }
    if (!can_io) { hint(UI_TEXT("BUSY TRY AGAIN", "系统忙 请重试"), 1, now); return; }
    if (c.version != A3_Config()->version) { hint(UI_TEXT("CHANGED REOPEN", "设置已变 请重开"), 1, now); return; }
    if (ui.page == ALARM_EDIT) {
        if (!alarm(&c)) { hint(UI_TEXT("DUPLICATE TIME", "拍照时段重复"), 1, now); return; }
    } else if (ui.item == SAMPLE) c.sample_s = (uint16_t)ui.values[0];
    else if (ui.item == SEND_MIN) c.upload_min = (uint16_t)ui.values[0];
    else if (ui.item == LIGHT) c.brightness = (uint8_t)ui.values[0];
    else c.dark_s = (uint16_t)ui.values[0];
    if (A3_Apply(&c) != 1) { hint(UI_TEXT("SAVE FAILED", "保存失败"), 1, now); return; }
    go_back();
    hint(UI_TEXT("SETTINGS SAVED", "设置已保存"), 0, now);
}

static void browse(unsigned i, uint32_t now)
{
    uint32_t by, pos;
    if (i == 5U) { open_page(FIND); return; }
    if (i == 2U) { ui.jump = (ui.jump + 1U) % STEP_COUNT; return; }
    if (!ui.mounted) { hint(UI_TEXT("NO TF", "无存储卡"), 1, now); return; }
    if (ui.pending) { hint(UI_TEXT("READ IN PROGRESS", "正在读取"), 0, now); return; }
    by = ui.page == DATA_LOG ? steps[ui.jump] : 1U;
    pos = ui.found ? ui.back : 0;
    if (i == 3U && ui.found) pos = add_index(pos, by);
    else pos = pos > by ? pos - by : 0;
    if (ui.page == DATA_LOG) request_record(pos);
    else { ui.target = pos; ui.pending = 1; }
}

static void activate(unsigned i, uint32_t now, int can_io)
{
    static const Page pages[] = {DATA_LOG, PHOTO, POSITION, POWER, SETTINGS};
    unsigned by, value;
    int ok;
    if (!(ui.available & (1U << i))) return;
    ui.focus = (uint8_t)i;
    ui.hint[0] = 0;
    switch (ui.page) {
    case MENU: open_page(pages[i]); break;
    case DATA_LOG: case ALBUM: browse(i, now); break;
    case FIND:
        if (i == 0U) {
            open_page(RECORD_EDIT);
            ui.values[0] = 0;
        } else if (i == 1U) edit_date(LIMIT_EDIT);
        else find_records(0, 0);
        break;
    case RECORD_EDIT:
        by = steps[ui.step];
        value = ui.values[0];
        if (i == 1U) ui.step = (ui.step + 1U) % STEP_COUNT;
        else if (i == 2U) ui.values[0] = value > by ? value - by : 0;
        else if (i == 3U) ui.values[0] = add_index(value, by);
        else if (!ui.mounted) hint(UI_TEXT("NO TF", "无存储卡"), 1, now);
        else find_records(value, 0);
        break;
    case PHOTO:
        if (i == 4U) { ui.index = 1; open_page(ALARMS); }
        else if (i == 3U) open_page(ALBUM);
        else {
            ok = can_io && ui.mounted && A3_Shoot(i == 1U ? 1U : 4U) == 1;
            hint(ok ? UI_TEXT("PHOTO REQUESTED", "已请求拍照") : !ui.mounted ? UI_TEXT("NO TF", "无存储卡") : UI_TEXT("CAM BUSY / ERROR", "相机忙或异常"), !ok, now);
        }
        break;
    case POSITION:
        ok = can_io && A3_Locate() == 1;
        hint(ok ? UI_TEXT("GNSS REQUESTED", "已请求定位") : UI_TEXT("GNSS BUSY / ERROR", "定位忙或异常"), !ok, now);
        break;
    case POWER:
        if (i == 2U) { open_page(HEALTH); break; }
        ok = ui.mounted && can_io && A3_Upload() == 1;
        hint(ok ? UI_TEXT("SEAL REQUESTED", "已请求打包") : !ui.mounted ? UI_TEXT("NO TF", "无存储卡") :
             !can_io ? UI_TEXT("BUSY TRY AGAIN", "系统忙 请重试") : UI_TEXT("REQUEST REJECTED", "请求被拒绝"), !ok, now);
        break;
    case SETTINGS:
        if (i < 2U) edit_number(i ? SEND_MIN : SAMPLE);
        else if (i == 2U) { ui.index = 0; open_page(ALARMS); }
        else if (i == 3U) open_page(PANEL);
        else edit_date(CLOCK_EDIT);
        break;
    case PANEL: edit_number(i ? DARK_S : LIGHT); break;
    case ALARMS:
        ui.draft = *A3_Config();
        if (i > ui.draft.count || i >= 4U) break;
        value = i == ui.draft.count ? 480U : ui.draft.minute[i];
        open_page(ALARM_EDIT);
        ui.values[0] = i;
        ui.values[3] = value / 60U;
        ui.values[4] = value % 60U;
        ui.enabled = 1;
        ui.field = 3;
        break;
    case NUMBER:
        by = increments[ui.step];
        value = ui.values[0];
        if (i == 1U) ui.step = (ui.step + 1U) % (ui.item == LIGHT || ui.item == SEND_MIN ? 3U : 5U);
        else if (i == 2U) ui.values[0] = value >= by + low[ui.item] ? value - by : low[ui.item];
        else if (i == 3U) ui.values[0] = value + by > high[ui.item] ? high[ui.item] : value + by;
        else if (i == 4U) save(now, can_io);
        if ((i == 2U || i == 3U) && ui.item == LIGHT) ui.preview = 1;
        if ((i == 2U || i == 3U) && ui.values[0] == value)
            hint(i == 2U ? UI_TEXT("AT MINIMUM", "已达最小值") : UI_TEXT("AT MAXIMUM", "已达最大值"), 0, now);
        break;
    case CLOCK_EDIT: case LIMIT_EDIT: case ALARM_EDIT:
        if (i == 0U && ui.page == LIMIT_EDIT) {
            ui.values[3] = 23; ui.values[4] = ui.values[5] = 59;
        } else if (i == 0U) ui.enabled = !ui.enabled;
        else if (i == 1U) ui.field = ui.page != ALARM_EDIT ? (ui.field + 1U) % 6U : 7U - ui.field;
        else if (i == 4U) save(now, can_io);
        else change_field(i == 3U);
        break;
    default: break;
    }
}

static void read_history(uint32_t now)
{
    if (ui.page == ALBUM) {
        A3Photo photo;
        if (A3Cam_Busy()) return;
        ui.pending = 0;
        if (!A3Cam_History(ui.target, &photo)) {
            hint(UI_TEXT("NO PHOTO / TF ERR", "无照片或卡异常"), 1, now);
        } else {
            ui.photo = photo;
            ui.thumb = 0;
            ui.dirty |= 0xf8U;
            A3Thumb_Start(&ui.photo);
            ui.found = 1;
            ui.back = ui.target;
        }
    } else {
        StationRecord row;
        int result = A3History_Step(&row);
        if (!result) return;
        ui.pending = 0;
        ui.hint[0] = 0;
        if (result == 1) {
            ui.row = row;
            ui.found = 1;
            ui.back = ui.target;
        } else {
            const char *err = StationLog_Error();
            if (!strcmp(err, "NO_DATA")) {
                if (ui.found) hint(UI_TEXT("END OF HISTORY", "已到历史边界"), 0, now);
            } else {
#ifdef A3_UI_LEGACY
                snprintf(ui.read_error, sizeof(ui.read_error), "TF %.17s", err);
#else
                snprintf(ui.read_error, sizeof(ui.read_error), "%s", zh_card(err));
#endif
                hint(UI_TEXT("TF READ ERROR", "存储卡读取失败"), 1, now);
            }
        }
    }
    ui.redraw = 1;
}

/* Process K3 on release. An 800 ms hold goes back without firing OK. */
static int key_event(Key *key, int raw, uint32_t now)
{
    if (raw != key->raw) { key->raw = (uint8_t)raw; key->changed = now; }
    if (key->raw != key->stable && now - key->changed >= 30U) {
        key->stable = key->raw;
        if (raw) { key->down = now; key->consumed = 0; return 1; }
        if (!key->consumed) return key->changed - key->down >= 800U ? 3 : 2;
    }
    if (key->stable && key->raw && !key->consumed && now - key->down >= 800U) {
        key->consumed = 1;
        return 3;
    }
    return 0;
}

static int controls(uint32_t now, int can_io)
{
    int k1 = key_event(&ui.k1, raw_key(1), now);
    int k2 = key_event(&ui.k2, raw_key(2), now);
    int k3 = key_event(&ui.k3, raw_key(3), now);
    unsigned y = 0, i;
    int press = 0;
    if (now - ui.touch_due < 0x80000000U) {
        int touched = touch_read(&y);
        ui.touch_due = now + (touched < 0 ? 1000U : 28U);
        press = touched == 1 && !ui.touch;
        ui.touch = (uint8_t)(touched != 0);
    }
    if (!press && !k1 && !k2 && !k3) return 0;
    ui.idle = now;
    /* K1/K2 only act on press. Do not wake on their release or hold. */
    if (k1 == 1) ui.k1.consumed = 1;
    if (k2 == 1) ui.k2.consumed = 1;
    if (press || k1 || k2) ui.k3.consumed = 1;
    if (ui.asleep || ui.blocked) {
        ui.k3.consumed = 1;
        ui.asleep = 0;
        return 1;
    }
    if (ui.page == HOME) {
        if (k1 == 1) ui.asleep = 1;
        else if (press && y >= 26U) open_page(y < 78U ? SETTINGS : y < 260U ? DATA_LOG : POWER);
        else if (press || k2 == 1 || k3 == 2) open_page(MENU);
    } else if (k1 == 1 || (press && y < 26U) || k3 == 3) go_back();
    else if (press && y < 286U) {
        i = (y - 26U) / 52U;
        if (ui.page == ALBUM) {
            if (y < 234U) return 0;
            i = y < 260U ? 3U : 4U;
        } else if (ui.page == DATA_LOG && y >= 260U) i = 5U;
        activate(i, now, can_io);
    } else if (k2 == 1) {
        for (i = 0; i < 6U; ++i) {
            ui.focus = (uint8_t)((ui.focus + 1U) % 6U);
            if (ui.available & (1U << ui.focus)) break;
        }
    } else if (k3 == 2) activate(ui.focus, now, can_io);
    return 1;
}

void A3Ui_Init(void)
{
    unsigned i;
    memset(&ui, 0, sizeof(ui));
    hardware_init();
    for (i = 0; i < 12; ++i) make_line(&ui.home[i], "", NAVY, PAPER);
    ui.dirty = 0xfffU;
    ui.blocked = ui.redraw = 1U;
    ui.level = 255U;
}

static int history_page(void)
{
    return ui.page == DATA_LOG || ui.page == FIND || ui.page == RECORD_EDIT || ui.page == LIMIT_EDIT;
}

void A3Ui_Line(unsigned row, const char *text, int alert)
{
    unsigned ink = alert ? ALERT : row == 3U || row == 7U ? GREEN : NAVY;
    if (!row || row >= 12U || !text) return;
    if (row == 7U && (!strncmp(text, "TF SAVED ", 9) || !strncmp(text, "TF READY ", 9))) {
        uint32_t n = 0U;
        unsigned i;
        for (i = 9; text[i] >= '0' && text[i] <= '9'; ++i)
            n = n * 10U + (uint32_t)(text[i] - '0');
        /* Start freezes the physical end, not the rank relative to later
         * appends. A total count is NOT a count of time-filtered rows. */
        if (ui.have_saved && history_page() && !ui.before && n > ui.saved) {
            if (ui.found) ui.back = add_index(ui.back, n - ui.saved);
            if (ui.pending) ui.target = add_index(ui.target, n - ui.saved);
            ui.redraw = 1;
        }
        ui.saved = n;
        ui.have_saved = 1;
    }
    if (row == 1U && !strncmp(text, "----------", 10)) text = "TIME UNSET";
    if (row <= 2U && strstr(text, "UNSET")) ink = UNSET;
#ifdef A3_UI_LEGACY
    make_line(&ui.home[row], text, ink, row == 5U || row == 6U || row >= 10U ? SOFT : PAPER);
#else
    {
        char translated[A3_ZH_BYTES];
        make_line(&ui.home[row], zh_home(row, text, translated), ink,
                  row == 5U || row == 6U || row >= 10U ? SOFT : PAPER);
    }
#endif
    if (ui.page == HOME) set_line(row, &ui.home[row]);
}

void A3Ui_Poll(uint32_t now, int mounted, int can_io)
{
    unsigned level;
    int update;
    if (!ui.started) { ui.started = 1; ui.idle = now; ui.touch_due = now; }
    if (mounted != ui.mounted) {
        ui.mounted = mounted;
        if (!mounted) ui.have_saved = 0;
        if (ui.page == ALBUM || history_page()) {
            if (ui.page == DATA_LOG && ui.pending) A3History_Cancel();
            ui.pending = ui.found = ui.thumb = 0;
            ui.target = ui.back = 0;
            ui.read_error[0] = ui.hint[0] = 0;
            if (ui.page == ALBUM) { ui.dirty |= 0xf8U; ui.pending = mounted; }
            else if (mounted && ui.page == DATA_LOG) request_record(0);
            if (!mounted) hint(UI_TEXT("NO TF", "无存储卡"), 1, now);
            ui.redraw = 1;
        }
    }
    update = controls(now, can_io);
    if (!ui.asleep && now - ui.idle >= (uint32_t)A3_Config()->dark_s * 1000U) {
        open_page(HOME);
        ui.asleep = 1;
    }
    if (ui.preview && ui.draft.version != A3_Config()->version) {
        ui.preview = 0;
        hint(UI_TEXT("CHANGED REOPEN", "设置已变 请重开"), 1, now);
        ui.redraw = 1;
    }
    level = ui.asleep ? 0U : ui.preview ? ui.values[0] : A3_Config()->brightness;
    if (ui.level != level) { brightness(level); ui.level = (uint8_t)level; }
    if (ui.asleep) return;
    if (ui.pending && mounted && can_io) read_history(now);
    if (update || ui.redraw || now - ui.refreshed >= 500U) {
        render(now);
        ui.redraw = 0;
        ui.refreshed = now;
    }
    if (ui.dirty) paint();
    else {
        ui.blocked = 0;
        if (ui.page == ALBUM && ui.found && !ui.pending && !ui.thumb && mounted && can_io && !A3Cam_Busy()) {
            ui.thumb = A3Thumb_Step();
            if (ui.thumb) {
                if (ui.thumb < 0) ui.dirty |= 0xf8U;
                ui.redraw = 1;
            }
        }
    }
}

#ifndef A3_UI_ZH_H
#define A3_UI_ZH_H

#include "screen_lcd.h"
#include "a3_ui_font.h"
#include <stdio.h>
#include <string.h>

#define A3_ZH_BYTES 80U

/* Keep the station's status strings unchanged for the serial console and tests. */
typedef struct { const char *code, *label; } A3UiLabel;

static const char *panel_label(const A3UiLabel *labels, unsigned quantity,
                               const char *code, const char *fallback)
{
    unsigned i;
    for (i = 0; i < quantity; ++i)
        if (!strcmp(code, labels[i].code)) return labels[i].label;
    return fallback;
}

#define PANEL_LABEL(table, code, fallback) \
    panel_label(table, sizeof(table) / sizeof((table)[0]), code, fallback)

static int panel_prefix(const char **s, const char *prefix)
{
    size_t len = strlen(prefix);
    if (strncmp(*s, prefix, len)) return 0;
    *s += len;
    return 1;
}

static int panel_digit(char c) { return c >= '0' && c <= '9'; }

static int panel_number(const char **s, const char *prefix, char out[12], int decimal)
{
    const char *start, *p;
    if (!panel_prefix(s, prefix)) return 0;
    start = p = *s;
    if (decimal && *p == '-') ++p;
    if (!panel_digit(*p)) return 0;
    while (panel_digit(*p)) ++p;
    if (decimal) {
        if (*p != '.' || !panel_digit(p[1])) return 0;
        p += 2;
    }
    if (p - start >= 12) return 0;
    memcpy(out, start, (size_t)(p - start));
    out[p - start] = 0;
    *s = p;
    return 1;
}

static int panel_date(const char *text)
{
    unsigned i;
    if (strlen(text) != 19U) return 0;
    for (i = 0; i < 19U; ++i) {
        if (i == 4U || i == 7U) { if (text[i] != '-') return 0; }
        else if (i == 10U) { if (text[i] != ' ') return 0; }
        else if (i == 13U || i == 16U) { if (text[i] != ':') return 0; }
        else if (!panel_digit(text[i])) return 0;
    }
    return 1;
}

static const char *panel_network(const char *text, char out[A3_ZH_BYTES])
{
    static const A3UiLabel stages[] = {
        {"UART ERR", "串口异常"}, {"ONLINE", "已联网"},
        {"NO SIM", "无通信卡"}, {"SIM LOCK", "通信卡锁定"},
        {"BOOT", "正在启动"}, {"CONNECT", "正在连接"},
        {"SUB WAIT", "等待订阅"}, {"BACKOFF", "等待重试"},
        {"WAIT RDY", "模块未就绪"}, {"NO CAP", "协商无响应"},
        {"CAP?", "正在协商"}, {"QUERY", "正在查询"},
        {"SEND", "正在上传"}, {"S1 READY", "可以上传"}
    };
    const char *sep, *label;
    char phase[16], quantity[12], open[12];
    (void)panel_prefix(&text, "NET ");
    if (*text == 'Q' && panel_number(&text, "Q", quantity, 0) && !strcmp(text, " OPEN +")) {
        snprintf(out, A3_ZH_BYTES, "待传%s批 未打包积压", quantity);
        return out;
    }
    sep = strstr(text, " Q");
    if (!sep) sep = strstr(text, " NO TF");
    if (!sep || (size_t)(sep - text) >= sizeof(phase)) return "网络状态异常";
    memcpy(phase, text, (size_t)(sep - text));
    phase[sep - text] = 0;
    label = PANEL_LABEL(stages, phase, "状态未知");
    if (!strcmp(sep, " NO TF")) snprintf(out, A3_ZH_BYTES, "%s 卡离线", label);
    else if (panel_number(&sep, " Q", quantity, 0)) {
        if (panel_number(&sep, " O", open, 0) && !*sep)
            snprintf(out, A3_ZH_BYTES, "%s 待%s 未包%s", label, quantity, open);
        else if (!*sep) snprintf(out, A3_ZH_BYTES, "%s 待传%s批", label, quantity);
        else return "网络状态异常";
    } else return "网络状态异常";
    return out;
}

static const char *zh_card(const char *text)
{
    static const A3UiLabel errors[] = {
        {"OPEN_HISTORY", "无法打开历史记录"}, {"READ_HISTORY", "读历史记录失败"},
        {"CLOSE_HISTORY", "无法关闭历史记录"}, {"NOT_READY", "存储卡未就绪"},
        {"WRITE_SYNC", "写入同步失败"}, {"SHORT_WRITE", "写入不完整"},
        {"VERIFY", "写入校验失败"}, {"OPEN_WRITE", "无法打开写入文件"},
        {"NAME_LIMIT", "文件编号已用尽"}, {"READ_DIR", "读取目录失败"},
        {"NO_DATA", "暂无记录"}
    };
    return PANEL_LABEL(errors, text, "存储卡异常");
}

static const char *zh_home(unsigned row, const char *text, char out[A3_ZH_BYTES])
{
    static const A3UiLabel probe[] = {
        {"WAIT", "等待探针采样"}, {"OK", "探针正常"}, {"TIMEOUT", "探针超时"},
        {"CRC", "探针校验失败"}, {"LENGTH", "探针数据长度异常"},
        {"HEADER", "探针报文头异常"}, {"UART", "探针串口异常"},
        {"FRAME_GAP", "探针报文中断"}, {"TX_TIMEOUT", "探针发送超时"},
        {"EXCEPTION", "探针返回异常"}
    };
    char a[12], b[12], c[12];
    const char *label;
    int low;
    if (row && !*text) return "";
    switch (row) {
    case 0: return "水土监测站";
    case 1: return panel_date(text) ? text : "时间未校准";
    case 2:
        (void)panel_prefix(&text, "TIME ");
        label = "未校时";
        if (panel_prefix(&text, "RTC ")) label = "硬件钟";
        else if (panel_prefix(&text, "SOFT ")) label = "软件钟";
        else if (!panel_prefix(&text, "UNSET ")) return "时钟状态未知";
        if (!panel_number(&text, "", a, 0)) return label;
        if (panel_number(&text, "s / ", b, 0) && !strcmp(text, "m"))
            snprintf(out, A3_ZH_BYTES, "%s 采%s秒 传%s分", label, a, b);
        else if (!strcmp(text, " S")) snprintf(out, A3_ZH_BYTES, "%s 采%s秒", label, a);
        else return label;
        return out;
    case 3:
        if (panel_prefix(&text, "RS485 ")) return PANEL_LABEL(probe, text, "探针状态未知");
        return "探针状态未知";
    case 4:
        if (!panel_number(&text, "SEQ ", a, 0) || *text) return "采样序号未知";
        snprintf(out, A3_ZH_BYTES, "采样序号%s", a);
        return out;
    case 5:
        if (!panel_number(&text, "T ", a, 1) || !panel_number(&text, " W ", b, 1) || (*text && strcmp(text, "%")))
            return "暂无有效读数";
        snprintf(out, A3_ZH_BYTES, "温度%s度 含水率%s%%", a, b);
        return out;
    case 6:
        if (!panel_number(&text, "EC ", a, 0) || !panel_number(&text, " PH ", b, 1) || *text)
            return "暂无有效读数";
        snprintf(out, A3_ZH_BYTES, "电导率%s 酸碱度%s", a, b);
        return out;
    case 7:
        if (panel_prefix(&text, "TF READY ")) return "存储卡就绪";
        if (panel_number(&text, "TF SAVED ", a, 0) && !*text) {
            snprintf(out, A3_ZH_BYTES, "存储卡已存%s条", a);
            return out;
        }
        if (panel_prefix(&text, "TF SD ")) return "存储卡通信异常";
        if (panel_prefix(&text, "TF MOUNT ")) return "存储卡挂载失败";
        if (panel_prefix(&text, "TF ")) return zh_card(text);
        return "存储卡离线";
    case 8:
        if (!panel_number(&text, "RAM ", a, 0) || !(panel_number(&text, "  LOST ", b, 0) || panel_number(&text, " LOST ", b, 0)) || *text)
            return "缓存状态未知";
        snprintf(out, A3_ZH_BYTES, "缓存%s条 丢弃%s条", a, b);
        return out;
    case 9:
        if (!strcmp(text, "PREV NONE")) return "暂无历史记录";
        if (panel_number(&text, "PREV ", a, 0)) {
            label = !strcmp(text, " OK") ? "正常" : "异常";
            snprintf(out, A3_ZH_BYTES, "上次记录%s %s", a, label);
            return out;
        }
        if (panel_number(&text, "MISS ", a, 0) && panel_number(&text, " SKIP ", b, 0) && !*text) {
            snprintf(out, A3_ZH_BYTES, "漏采%s 跳过%s", a, b);
            return out;
        }
        return "历史记录状态未知";
    case 10: return panel_network(text, out);
    case 11:
        if (!strcmp(text, "QUEUE FULL")) return "待传队列已满";
        if (!strcmp(text, "ACK --")) return "暂无上传回执";
        if (panel_number(&text, "TX ", a, 0)) {
            if (!panel_number(&text, "/", b, 0) || *text) return "上传状态未知";
            snprintf(out, A3_ZH_BYTES, "正在发送%s/%s", a, b);
            return out;
        }
        low = panel_prefix(&text, "LOW ");
        if ((low || panel_prefix(&text, "ACK ")) && panel_number(&text, "", a, 0) &&
            panel_number(&text, "/", b, 0)) {
            label = low ? "质量偏低" : "已确认";
            if (panel_number(&text, " V", c, 0) && !*text)
                snprintf(out, A3_ZH_BYTES, "%s%s/%s 有效%s", label, a, b, c);
            else if (!*text) snprintf(out, A3_ZH_BYTES, "%s%s/%s", label, a, b);
            else return "上传状态未知";
            return out;
        }
        return "上传状态未知";
    default: return "";
    }
}

/* Only permit the bundled Chinese glyphs, digits and punctuation on the LCD. */
static const A3UiGlyph *zh_glyph(const char **text)
{
    const unsigned char *p = (const unsigned char *)*text;
    unsigned code = *p++;
    unsigned lo = 0, hi = sizeof(a3_ui_font) / sizeof(a3_ui_font[0]);
    if (code >= 0xE0U && code <= 0xEFU) {
        if ((p[0] & 0xC0U) != 0x80U || (p[1] & 0xC0U) != 0x80U) return NULL;
        code = ((code & 15U) << 12) | ((p[0] & 63U) << 6) | (p[1] & 63U);
        if (code < 0x800U) return NULL;
        p += 2;
    } else if (code == 0xC3U && *p == 0x97U) {
        code = 0xD7U;
        ++p;
    } else if (code >= 0x80U) return NULL;
    *text = (const char *)p;
    while (lo < hi) {
        unsigned mid = lo + (hi - lo) / 2U;
        if (a3_ui_font[mid].code < code) lo = mid + 1U;
        else if (a3_ui_font[mid].code > code) hi = mid;
        else return &a3_ui_font[mid];
    }
    return NULL;
}

static size_t zh_fit(const char *text, unsigned limit)
{
    const char *p = text, *end = text;
    unsigned width = 0;
    while (*p) {
        const A3UiGlyph *glyph = zh_glyph(&p);
        if (!glyph || width + glyph->width > limit || (size_t)(p - text) >= A3_ZH_BYTES) break;
        width += glyph->width;
        end = p;
    }
    return (size_t)(end - text);
}

static void zh_title(char out[A3_ZH_BYTES], const char *text)
{
    const char *p = text;
    unsigned width = 8U;
    size_t n = 1U;
    out[0] = ' ';
    while (*p) {
        const char *start = p;
        const A3UiGlyph *glyph = zh_glyph(&p);
        if (!glyph || width + glyph->width > 172U) break;
        memcpy(out + n, start, (size_t)(p - start));
        n += (size_t)(p - start);
        width += glyph->width;
    }
    while (width < 180U) { out[n++] = ' '; width += 8U; }
    strcpy(out + n, "返回");
}

static void zh_draw(uint16_t y, const char *text, uint16_t fg, uint16_t bg)
{
    unsigned x = 0;
    LCD_FillRect(0, y, LCD_WIDTH, 16, bg);
    while (*text) {
        const A3UiGlyph *glyph = zh_glyph(&text);
        unsigned row;
        if (!glyph || x + glyph->width > LCD_WIDTH) break;
        for (row = 0; row < 16U; ++row) {
            unsigned i = 0, start;
            uint16_t bits = glyph->bits[row];
            while (i < glyph->width) {
                if (!(bits & (0x8000U >> i))) { ++i; continue; }
                start = i++;
                while (i < glyph->width && (bits & (0x8000U >> i))) ++i;
                LCD_FillRect((uint16_t)(x + start), (uint16_t)(y + row), (uint16_t)(i - start), 1, fg);
            }
        }
        x += glyph->width;
    }
}

static const char *zh_gps(const char *code)
{
    static const A3UiLabel labels[] = {
        {"NO UART", "串口不可用"}, {"IDLE", "待定位"}, {"SAMPLING", "定位采样中"},
        {"SEARCH", "正在搜星"}, {"OFF WARN", "关闭定位失败"}, {"FIX", "定位成功"},
        {"TIMEOUT", "定位超时"}, {"NO FIX", "未获取定位"}, {"AIR ERR", "通信模块异常"}
    };
    return PANEL_LABEL(labels, code, "定位状态未知");
}

static const char *zh_camera(const char *code)
{
    static const A3UiLabel labels[] = {
        {"OFF", "相机待机"}, {"NO TF", "无存储卡"}, {"STATE ERROR", "存储状态异常"},
        {"RETRY PHOTO", "等待重拍"}, {"RESET", "正在复位"}, {"CHECK", "正在检查"},
        {"VERIFY", "正在验证"}, {"WAKE", "正在唤醒"}, {"RETRY QS", "调整画质重试"},
        {"SAVE", "正在保存照片"}, {"AE/AWB", "调整曝光与白平衡"}, {"FRAME", "正在采集图像"},
        {"CRC", "正在校验"}, {"SAVED", "照片已保存"}, {"REUSED", "已保留原照片"},
        {"NO OV5640", "未检测到相机"}, {"MANY FAIL", "相机多次启动失败"},
        {"TOO LARGE", "照片过大"}, {"JPEG ERR", "照片编码异常"},
        {"CRC ERR", "照片校验失败"}, {"SLEEP ERR", "相机休眠失败"},
        {"DMA BUSY", "图像传输忙"}, {"DMA ERR", "图像传输失败"},
        {"LENGTH", "照片长度异常"}, {"CFG ERR", "相机配置异常"},
        {"PLL ERR", "相机时钟异常"}, {"SCCB ERR", "相机通信异常"},
        {"ID FULL", "照片编号已用尽"}, {"KEY ERR", "照片编号异常"}
    };
    if (!strncmp(code, "TF ", 3)) return "照片存储异常";
    return PANEL_LABEL(labels, code, "相机异常");
}

static const char *zh_sync(const char *code, char out[A3_ZH_BYTES])
{
    char version[12];
    if (!strcmp(code, "NO TF")) return "无存储卡";
    if (!panel_number(&code, "LOCAL V", version, 0) || *code) return "同步状态异常";
    snprintf(out, A3_ZH_BYTES, "本地版本%s", version);
    return out;
}

static const char *zh_battery(const char *code)
{
    if (!strcmp(code, "SOC UNKNOWN")) return "电量未知";
    return "电量状态未知";
}

static const char *zh_power(const char *code, char out[A3_ZH_BYTES])
{
    char whole[12], frac[12], amp[12];
    const char *start;
    if (!panel_number(&code, "", whole, 0) || !panel_number(&code, ".", frac, 0) || strlen(frac) != 3U ||
        !panel_prefix(&code, " V  ")) return "功率监测不可用";
    start = code;
    if (*code == '-') ++code;
    if (!panel_number(&code, "", amp, 0) || strcmp(code, " mA")) return "功率监测不可用";
    snprintf(out, A3_ZH_BYTES, "%s.%s伏 %s%s毫安", whole, frac, *start == '-' ? "-" : "", amp);
    return out;
}

#endif

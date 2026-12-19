#ifndef A2_PANEL_H
#define A2_PANEL_H

#include "screen_lcd.h"
#include "a2_panel_font.h"
#include <stdio.h>
#include <string.h>

#define A2_ROWS 12U
#define A2_ROW_HEIGHT 26U
#define A2_PANEL_BG 0xEF7DU
#define A2_PANEL_HEADER 0x112AU
#define A2_PANEL_INK 0x192AU
#define A2_PANEL_ACCENT 0x04D2U
#define A2_PANEL_ALERT 0xA905U
#define A2_LINE_BYTES 80U

/* Keep the station's status strings unchanged for the serial console and tests. */
typedef struct { const char *code, *label; } A2PanelLabel;

static const char *panel_label(const A2PanelLabel *labels, unsigned count,
                               const char *code, const char *fallback)
{
    unsigned i;
    for (i = 0; i < count; ++i)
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

static const char *panel_network(const char *text, char out[A2_LINE_BYTES])
{
    static const A2PanelLabel stages[] = {
        {"UART ERR", "串口异常"}, {"ONLINE", "已联网"},
        {"NO SIM", "无通信卡"}, {"SIM LOCK", "通信卡锁定"},
        {"BOOT", "正在启动"}, {"CONNECT", "正在连接"},
        {"SUB WAIT", "等待订阅"}, {"BACKOFF", "等待重试"},
        {"WAIT RDY", "模块未就绪"}, {"NO CAP", "协商无响应"},
        {"CAP?", "正在协商"}, {"QUERY", "正在查询"},
        {"SEND", "正在上传"}, {"S1 READY", "可以上传"}
    };
    const char *sep;
    const char *label;
    char phase[16], count[12];
    if (!panel_prefix(&text, "NET ")) return "网络状态异常";
    sep = strstr(text, " Q");
    if (!sep) sep = strstr(text, " NO TF");
    if (!sep || (size_t)(sep - text) >= sizeof(phase)) return "网络状态异常";
    memcpy(phase, text, (size_t)(sep - text));
    phase[sep - text] = 0;
    label = PANEL_LABEL(stages, phase, "状态未知");
    if (!strcmp(sep, " NO TF")) snprintf(out, A2_LINE_BYTES, "%s 卡离线", label);
    else if (panel_number(&sep, " Q", count, 0) && !*sep)
        snprintf(out, A2_LINE_BYTES, "%s 待传%s批", label, count);
    else return "网络状态异常";
    return out;
}

static const char *panel_text(unsigned row, const char *text, char out[A2_LINE_BYTES])
{
    static const A2PanelLabel probe[] = {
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
    case 1: return panel_date(text) ? text : "北京时间未校准";
    case 2:
        label = "时钟未校准";
        if (!strcmp(text, "TIME RTC   30 S")) label = "硬件时钟";
        else if (!strcmp(text, "TIME SOFT   30 S")) label = "软件时钟";
        snprintf(out, A2_LINE_BYTES, "%s 每30秒采样", label);
        return out;
    case 3:
        if (panel_prefix(&text, "RS485 ")) return PANEL_LABEL(probe, text, "探针状态未知");
        return "探针状态未知";
    case 4:
        if (!panel_number(&text, "SEQ ", a, 0) || *text) return "采样序号未知";
        snprintf(out, A2_LINE_BYTES, "采样序号%s", a);
        return out;
    case 5:
        if (!panel_number(&text, "T ", a, 1) || !panel_number(&text, " W ", b, 1) || *text)
            return "暂无有效读数";
        snprintf(out, A2_LINE_BYTES, "温度%s度 含水率%s%%", a, b);
        return out;
    case 6:
        if (!panel_number(&text, "EC ", a, 0) || !panel_number(&text, " PH ", b, 1) || *text)
            return "暂无有效读数";
        snprintf(out, A2_LINE_BYTES, "电导率%s 酸碱度%s", a, b);
        return out;
    case 7:
        if (!strcmp(text, "TF READY 0")) return "存储卡就绪";
        if (panel_number(&text, "TF SAVED ", a, 0) && !*text) {
            snprintf(out, A2_LINE_BYTES, "存储卡已存%s条", a);
            return out;
        }
        if (panel_prefix(&text, "TF SD ")) return "存储卡通信异常";
        if (panel_prefix(&text, "TF MOUNT ")) return "存储卡挂载失败";
        return "存储卡离线";
    case 8:
        if (!panel_number(&text, "RAM ", a, 0) || !panel_number(&text, "  LOST ", b, 0) || *text)
            return "缓存状态未知";
        snprintf(out, A2_LINE_BYTES, "缓存%s条 丢弃%s条", a, b);
        return out;
    case 9:
        if (!strcmp(text, "PREV NONE")) return "暂无历史记录";
        if (panel_number(&text, "PREV ", a, 0)) {
            label = !strcmp(text, " OK") ? "正常" : "异常";
            snprintf(out, A2_LINE_BYTES, "上次记录%s %s", a, label);
            return out;
        }
        if (panel_number(&text, "MISS ", a, 0) && panel_number(&text, " SKIP ", b, 0) && !*text) {
            snprintf(out, A2_LINE_BYTES, "漏采%s 跳过%s", a, b);
            return out;
        }
        return "历史记录状态未知";
    case 10: return panel_network(text, out);
    case 11:
        if (!strcmp(text, "QUEUE FULL")) return "待传队列已满";
        if (!strcmp(text, "ACK --")) return "暂无上传回执";
        if (panel_number(&text, "TX ", a, 0)) {
            if (!panel_number(&text, "/", b, 0) || *text) return "上传状态未知";
            snprintf(out, A2_LINE_BYTES, "正在发送%s/%s", a, b);
            return out;
        }
        low = panel_prefix(&text, "LOW ");
        if ((low || panel_prefix(&text, "ACK ")) && panel_number(&text, "", a, 0) &&
            panel_number(&text, "/", b, 0) && panel_number(&text, " V", c, 0) && !*text) {
            snprintf(out, A2_LINE_BYTES, "%s%s/%s 有效%s", low ? "质量偏低" : "已确认", a, b, c);
            return out;
        }
        return "上传状态未知";
    default: return "";
    }
}

/* Only permit the bundled Chinese glyphs, digits and punctuation on the LCD. */
static const A2PanelGlyph *panel_glyph(const char **text)
{
    const unsigned char *p = (const unsigned char *)*text;
    unsigned code = *p++;
    unsigned lo = 0, hi = sizeof(a2_panel_font) / sizeof(a2_panel_font[0]);
    if (code >= 0xE0U && code <= 0xEFU) {
        if ((p[0] & 0xC0U) != 0x80U || (p[1] & 0xC0U) != 0x80U) return NULL;
        code = ((code & 15U) << 12) | ((p[0] & 63U) << 6) | (p[1] & 63U);
        if (code < 0x800U) return NULL;
        p += 2;
    } else if (code >= 0x80U) return NULL;
    *text = (const char *)p;
    while (lo < hi) {
        unsigned mid = lo + (hi - lo) / 2U;
        if (a2_panel_font[mid].code < code) lo = mid + 1U;
        else if (a2_panel_font[mid].code > code) hi = mid;
        else return &a2_panel_font[mid];
    }
    return NULL;
}

static int panel_width(const char *text)
{
    int width = 0;
    while (*text) {
        const A2PanelGlyph *glyph = panel_glyph(&text);
        if (!glyph) return -1;
        width += glyph->width;
    }
    return width;
}

static void panel_draw(unsigned row, const char *text, int alert)
{
    static char last[A2_ROWS][A2_LINE_BYTES];
    static uint8_t seen[A2_ROWS], last_alert[A2_ROWS];
    char localized[A2_LINE_BYTES];
    unsigned x = 6U, top;
    uint16_t bg, fg;
    int width;
    if (row >= A2_ROWS) return;
    text = panel_text(row, text, localized);
    width = panel_width(text);
    if (width < 0 || width > (int)(LCD_WIDTH - 2U * x)) text = "显示内容异常";
    if (seen[row] && last_alert[row] == (alert != 0) && !strcmp(last[row], text)) return;
    strcpy(last[row], text);
    seen[row] = 1U;
    last_alert[row] = (alert != 0);
    top = row * A2_ROW_HEIGHT;
    bg = row == 0U ? A2_PANEL_HEADER : (row >= 10U || row == 1U || row == 2U ? A2_PANEL_BG : LCD_WHITE);
    fg = row == 0U ? LCD_WHITE : (alert ? A2_PANEL_ALERT : A2_PANEL_INK);
    LCD_FillRect(0U, (uint16_t)top, LCD_WIDTH, A2_ROW_HEIGHT, bg);
    if (row == 0U) {
        x = (LCD_WIDTH - (unsigned)panel_width(text)) / 2U;
        LCD_FillRect(0U, A2_ROW_HEIGHT - 2U, LCD_WIDTH, 2U, A2_PANEL_ACCENT);
    } else if (alert || row == 3U || row == 7U || row == 10U) {
        LCD_FillRect(0U, (uint16_t)(top + 5U), 3U, 16U, alert ? A2_PANEL_ALERT : A2_PANEL_ACCENT);
    }
    while (*text) {
        const A2PanelGlyph *glyph = panel_glyph(&text);
        unsigned y;
        for (y = 0; y < 16U; ++y) {
            unsigned i = 0, start;
            uint16_t bits = glyph->bits[y];
            while (i < glyph->width) {
                if (!(bits & (0x8000U >> i))) { ++i; continue; }
                start = i++;
                while (i < glyph->width && (bits & (0x8000U >> i))) ++i;
                LCD_FillRect((uint16_t)(x + start), (uint16_t)(top + 5U + y), (uint16_t)(i - start), 1U, fg);
            }
        }
        x += glyph->width;
    }
}

#endif

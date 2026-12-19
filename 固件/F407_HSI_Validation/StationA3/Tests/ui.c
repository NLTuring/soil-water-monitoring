/* Run the actual UI, FT6336 decoder, button debouncer, calendar and JPEG
 * decoder with fake peripherals. No COM port, physical card or cloud. */
#define A3_UI_TEST
#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <wchar.h>
#include "time_fake.h"
#include "tf_logic.h"

static struct { unsigned PSC, ARR, CCR1, CCMR1, CCER, CR1, EGR; } pwm;
typedef struct { unsigned Pin, Pull, Mode, Alternate, Speed; } GPIO_InitTypeDef;
static unsigned key1, key2, key3, hi2c2, g_i2c2_init_status, touchY, count;
static uint32_t tick = 0xfffffc00U;
#define TIM4 (&pwm)
#define TIM_CR1_ARPE 1
#define TIM_CR1_CEN 2
#define TIM_CCMR1_OC1M_1 1
#define TIM_CCMR1_OC1M_2 2
#define TIM_CCMR1_OC1PE 4
#define TIM_CCER_CC1E 1
#define TIM_CCER_CC1P 2
#define TIM_EGR_UG 1
#define __HAL_RCC_GPIOD_CLK_ENABLE()
#define __HAL_RCC_GPIOE_CLK_ENABLE()
#define __HAL_RCC_TIM4_CLK_ENABLE()
#define GPIO_MODE_INPUT 0
#define GPIO_MODE_AF_PP 1
#define GPIO_NOPULL 0
#define GPIO_SPEED_FREQ_LOW 0
#define GPIO_AF2_TIM4 2
#define GPIO_PIN_10 (1U << 10)
#define GPIO_PIN_11 (1U << 11)
#define GPIO_PIN_12 (1U << 12)
#define GPIOD 4
#define GPIOE 5
#define HAL_OK 0
#define I2C_MEMADD_SIZE_8BIT 1
static void HAL_GPIO_Init(int port, const GPIO_InitTypeDef *g)
{
    if (port == GPIOE) assert(g->Pin==(GPIO_PIN_10|GPIO_PIN_11) && g->Mode==GPIO_MODE_INPUT);
    else assert(port==GPIOD && (g->Pin==GPIO_PIN_11 || (g->Pin==GPIO_PIN_12 && g->Alternate==2)));
}
static int HAL_GPIO_ReadPin(int port, int pin)
{
    if (pin == GPIO_PIN_10) { assert(port==GPIOE); return (int)key1; }
    assert(pin == GPIO_PIN_11);
    return (int)(port == GPIOD ? key3 : key2);
}
static int HAL_I2C_Mem_Read(unsigned *bus, int addr, int reg, int regSize, uint8_t *p, int n, int timeout)
{
    assert(bus == &hi2c2 && addr == 112 && reg == 2 && regSize == 1 && n == 5 && timeout == 10);
    p[0] = (uint8_t)count; p[1] = 0; p[2] = 100; p[3] = (uint8_t)(touchY >> 8); p[4] = (uint8_t)touchY;
    return 0;
}

#include "../Src/a3_ui.c"

TimeRcc time_rcc;
TimePwr time_pwr;
TimeRtc time_rtc;
uint32_t HAL_GetTick(void) { return tick; }

static A3Config cfg = {1, 30, 20, 120, 80, 2, {480,960,0,0}};
static int mounted = 1, can_io = 1, fail_read;
static uint8_t jpg[110592];
static A3Photo image;
static unsigned pixels, checked_gray, shots, locates, seals, pageReads, paints, applies;
static int apply_result = 1, accept_upload = 1;
static char rows[12][21];
static uint16_t inks[12], papers[12];
const A3Stats *A3Station_Stats(void)
{
    static const A3Stats sample = {0x1234abcd,7,0,0,28,116,23,51,2,0};
    return &sample;
}
const A3Config *A3_Config(void) { return &cfg; }
int A3_Apply(const A3Config *c)
{
    unsigned i;
    assert(c->version == cfg.version && can_io && mounted);
    applies++;
    if (apply_result != 1) return apply_result;
    for (i=1;i<c->count;i++) assert(c->minute[i-1U] < c->minute[i]);
    cfg = *c;
    cfg.version++;
    return 1;
}
int A3_Shoot(unsigned n) { assert(mounted && can_io); shots += n; return 1; }
int A3_Locate(void) { locates++; return 1; }
int A3_Upload(void) { assert(mounted && can_io); seals++; return accept_upload; }
const char *A3_Shutter(void) { return "FRAME 1"; }
const char *A3_Sync(void) { return "SYNC"; }
const char *A3_Power(void) { return "12.0 V"; }
const char *A3_Battery(void) { return "UNKNOWN"; }
const char *A3GPS_State(void) { return "OFF"; }
int A3GPS_OffAlarm(void) { return 0; }
int A3GPS_Fix(int32_t *lat, int32_t *lon) { *lat=-101000; *lon=120120120; return 1; }
const char *A3Cam_State(void) { return "READY"; }
int A3Cam_Busy(void) { return 0; }
int A3Cam_History(unsigned back, A3Photo *p)
{
    if (back) return 0;
    *p=image;
    return 1;
}
int A3Cam_Read(const A3Photo *p,uint32_t offset,void *buf,unsigned n)
{
    assert(can_io && mounted && n && n <= 1024U);
    assert(offset+n<=p->bytes && offset+n<=sizeof(jpg));
    if (fail_read) return 0;
    memcpy(buf,jpg+offset,n);
    return 1;
}
/* One physical row per Step. Extending the card must not move a live cursor. */
static StationRecord card[128];
static uint32_t total, cursor, skip, cutoff;
static int active, stalled, storage_error;
static unsigned starts, cancels, parses;
static char parsed[15];
static const char *log_error;
static void seed_card(void)
{
    uint32_t i;
    total = 100;
    for (i=0; i<128; ++i) {
        card[i].boot=0x3456abc0U;
        card[i].seq=i+1U;
        card[i].uptime_ms=30000U*i;
        card[i].temp_x10=-131;
        card[i].ph_x10=91;
        card[i].error=(uint16_t)(i==89U);
    }
}
void A3History_Start(uint32_t back, uint32_t before)
{
    assert(mounted && total<=128);
    starts++;
    cursor=total;
    skip=back;
    cutoff=before;
    active=1;
}
int A3History_Step(StationRecord *row)
{
    assert(can_io && mounted && active && ui.page==DATA_LOG && !ui.asleep);
    pageReads++;
    if (stalled) return 0;
    if (!cursor || storage_error) {
        active=0;
        log_error=storage_error ? "READ_HISTORY" : "NO_DATA";
        return -1;
    }
    --cursor;
    if (cutoff && (!card[cursor].utc || card[cursor].utc>cutoff)) return 0;
    if (skip) { --skip; return 0; }
    *row=card[cursor];
    active=0;
    return 1;
}
void A3History_Cancel(void) { assert(active); active=0; cancels++; }
const char *StationLog_Error(void) { return log_error; }
int A3History_Parse(const char *digits, uint32_t *utc)
{
    /* Invert the real calendar formatter without touching StationTime_SetLocal. */
    uint32_t lo=978278400U, hi=4102416000U;
    char text[20];
    unsigned i;
    assert(strlen(digits)==14U && ui.page==LIMIT_EDIT);
    memcpy(parsed,digits,sizeof(parsed));
    parses++;
    while (lo<hi) {
        uint32_t mid=lo+(hi-lo)/2U;
        unsigned n=0;
        int cmp;
        StationTime_Format(mid,text);
        for (i=0; i<19; ++i) if (text[i]>='0' && text[i]<='9') text[n++]=text[i];
        text[n]=0;
        cmp=strcmp(text,digits);
        if (!cmp) { *utc=mid; return 1; }
        if (cmp<0) lo=mid+1U;
        else hi=mid;
    }
    return 0;
}
void LCD_Text(uint16_t x,uint16_t py,const char *s,uint16_t fg,uint16_t bg,uint8_t scale)
{
    assert(!x && strlen(s)==20 && py % 26U == 5U && py/26U < 12U && fg!=bg && scale==2);
    assert(strspn(s," ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789:.,-_=+/%()[]")==20U);
    paints++;
    inks[py/26U]=fg;
    papers[py/26U]=bg;
    memcpy(rows[py/26U],s,21);
}
void LCD_FillRect(uint16_t x,uint16_t py,uint16_t w,uint16_t h,uint16_t c)
{
    (void)c;
    assert(x+w<=240&&py+h<=320);
}
void LCD_Pixel(uint16_t x,uint16_t py,uint16_t c)
{
    assert(x>=40 && x<200 && py>=83 && py<203);
    if (checked_gray) assert(c==0x8410);
    pixels++;
}
static void advance(unsigned ms)
{
    while (ms--) {
        unsigned reads=pageReads, lines=paints, px=pixels;
        A3Ui_Poll(++tick,mounted,can_io);
        assert(pageReads-reads<=1U && paints-lines<=1U && (paints==lines || pixels==px));
    }
}
static void tap(unsigned py)
{
    touchY=py;count=1;advance(65);count=0;advance(45);
}
static void pick(unsigned i) { tap(42U + 52U*i); }
static void back(void) { tap(10); }
static void press(unsigned *k,unsigned duration)
{
    *k=1;advance(duration);*k=0;advance(75);
}
static void check(void)
{
    char stamp[20];
    StationTime_Init();
    A3Ui_Init();
    A3Ui_Line(7,"TF SAVED 9",0);
    A3Ui_Line(10,"NET NO CAP Q2",1);
    A3Ui_Line(11,"ACK --",0);
    advance(80);
    assert(ui.page==HOME && pwm.CCR1==800 && pwm.PSC==71 && pwm.CCER==3);
    assert(strstr(rows[10],"NET NO CAP Q2"));
    count=2;advance(60);count=0;advance(40);
    tap(320); assert(ui.page==HOME);
    press(&key2,55); assert(ui.page==MENU);
    can_io=0;
    press(&key3,55); assert(ui.page==DATA_LOG && ui.pending && !pageReads);
    can_io=1;advance(80);assert(ui.row.seq==100 && strstr(rows[3],"-13.1"));
    pick(2);pick(3);assert(ui.row.error && strstr(rows[3],"PROBE ERROR"));
    A3Ui_Line(7,"TF SAVED 10",0);
    assert(ui.back==11U);
    pick(4);assert(ui.back==1U);
    mounted=0;advance(60);assert(!ui.found && strstr(rows[1],"NO RECORD"));
    mounted=1;
    press(&key3,910); assert(ui.page==MENU);
    pick(1);assert(ui.page==PHOTO);
    pick(1);pick(2);assert(shots==5);
    pick(3);advance(2200);assert(ui.page==ALBUM&&ui.thumb==1&&pixels==19200);
    back();back();pick(2);pick(4);assert(locates==1&&strstr(rows[4],"-0.101000"));
    back();pick(3);assert(strstr(rows[2],"UNKNOWN"));pick(4);assert(seals==1);
    back();pick(4);assert(ui.page==SETTINGS);
    pick(0);pick(3);pick(4);assert(cfg.sample_s==31);
    pick(1);pick(2);cfg.version++;pick(4);assert(cfg.upload_min==20&&strstr(rows[11],"REOPEN"));
    back();pick(1);pick(2);pick(4);assert(cfg.upload_min==19);
    pick(2);pick(2);pick(4);assert(cfg.count==2&&strstr(rows[11],"DUPLICATE"));
    pick(1);pick(3);pick(4);assert(cfg.count==3&&cfg.minute[1]==481);
    pick(0);pick(0);pick(4);assert(cfg.count==2&&cfg.minute[0]==481);
    back();pick(4);assert(ui.page==CLOCK_EDIT);
    pick(1);pick(3);pick(4);
    StationTime_Format(StationTime_Utc(),stamp);
    assert(!strcmp(stamp,"2026-02-01 00:00:00"));
    pick(3);pick(0);pick(2);assert(pwm.CCR1==700);
    back();assert(pwm.CCR1==800);
    pick(0);pick(2);pick(4);assert(cfg.brightness==70);
    pick(1);pick(3);pick(4);assert(cfg.dark_s==121);
    advance(120000);assert(!ui.asleep);
    advance(1200);assert(ui.asleep&&pwm.CCR1==0);
    press(&key3,55);assert(!ui.asleep&&pwm.CCR1==700&&ui.page==HOME);
    tick+=121000;advance(60);assert(ui.asleep);
    tap(120);assert(!ui.asleep&&ui.page==HOME);
    g_i2c2_init_status=1;
    press(&key2,55);press(&key2,55);press(&key3,55);
    assert(ui.page==PHOTO&&shots==5);
    press(&key3,905);assert(ui.page==MENU&&shots==5);
}
static void home_and_keys(void)
{
    static const char *const values[]={"IGNORED", "2026-02-01 00:00:00", "TIME SOFT 31 S",
        "RS485 OK", "SEQ 100", "T -13.1 W 0.0", "EC 0 PH 9.1", "TF SAVED 10",
        "RAM 0 LOST 0", "PREV 4 OK", "NET NO CAP Q2", "ACK 37/40"};
    unsigned i, drawn;
    g_i2c2_init_status=0;
    tick=0xffffffffU; /* very first Poll is at zero */
    A3Ui_Init();
    for (i=0; i<12; ++i) A3Ui_Line(i,values[i],i==10);
    advance(80);
    assert(strstr(rows[0],"MENU") && !ui.blocked && !ui.idle);
    for (i=1; i<12; ++i) assert(!strncmp(rows[i],values[i],strlen(values[i])));
    drawn=paints;
    for (i=1; i<12; ++i) A3Ui_Line(i,values[i],i==10);
    advance(2000);
    assert(paints==drawn && !ui.dirty && ui.idle==0U);
    A3Ui_Line(1,"---------- --:--:--",1);
    A3Ui_Line(2,"TIME UNSET 31 S",1);
    A3Ui_Line(7,"TF READ_HISTORY",1);
    advance(20);
    assert(inks[1]==UNSET && strstr(rows[1],"UNSET") && inks[2]==UNSET);
    assert(inks[7]==ALERT && inks[10]==ALERT && strstr(rows[11],"ACK 37/40"));
    tap(300); assert(ui.page==POWER && inks[7]==ALERT && strstr(rows[8],"ACK 37/40"));
    press(&key1,60); assert(ui.page==HOME && !ui.asleep);
    tap(35); assert(ui.page==SETTINGS);
    press(&key1,20); assert(ui.page==SETTINGS); /* debounce */
    press(&key1,950); assert(ui.page==HOME && !ui.asleep);
    for (i=0; i<3U; ++i) {
        press(&key1,900); assert(ui.asleep && !pwm.CCR1);
        press(i==0 ? &key1 : i==1 ? &key2 : &key3, i==2 ? 900 : 60);
        assert(!ui.asleep && ui.page==HOME && pwm.CCR1==cfg.brightness*10U);
    }
    press(&key1,55);
    touchY=110; count=1; advance(1200); assert(!ui.asleep && ui.page==HOME);
    count=0; advance(50);
    count=2; advance(60); count=1; advance(65); assert(ui.page==HOME);
    count=0; advance(60);
    tap(10); assert(ui.page==MENU);
    press(&key3,50); assert(ui.page==DATA_LOG);
    press(&key2,50); press(&key2,50); press(&key3,50);
    assert(ui.page==FIND); /* sixth history action reachable without touch */
    press(&key1,55); press(&key1,55); assert(ui.page==MENU);
    press(&key1,55); assert(ui.page==HOME);
}

static void check_history(void)
{
    uint32_t clock=StationTime_Utc();
    unsigned reads=pageReads, aborts=cancels, scans=starts;
    assert(clock && !active);
    card[99].utc=clock+30U;
    card[98].utc=clock;
    card[97].utc=0;
    card[97].error=7;
    card[96].utc=clock-30U;
    card[95].utc=clock-60U;
    card[100].utc=clock+60U;
    A3Ui_Line(7,"TF SAVED 10",0);
    can_io=0;
    tap(100);
    assert(ui.page==DATA_LOG && ui.pending && starts==scans+1U && active && reads==pageReads);
    assert(strstr(rows[1],"READING TF") && strstr(rows[10],"FIND RECORD / TIME"));
    stalled=1; can_io=1; advance(7); assert(pageReads==reads+7U);
    total++; A3Ui_Line(7,"TF SAVED 11",0); advance(2);
    can_io=0; reads=pageReads; advance(800); assert(pageReads==reads && starts==scans+1U);
    stalled=0; can_io=1; advance(20);
    assert(!ui.pending && ui.row.seq==100U && ui.back==1U);
    pick(4); assert(!ui.back && ui.row.seq==101U);
    tap(270); pick(0); assert(ui.page==RECORD_EDIT);
    pick(3); pick(3); pick(3); pick(4);
    assert(!ui.before && ui.back==3U && ui.row.seq==98U);
    assert(strstr(rows[1],"UNSET") && inks[1]==UNSET && strstr(rows[3],"PROBE ERROR 7"));
    assert(strstr(rows[4],"NO VALID READING") && inks[3]==ALERT);
    pick(3); assert(ui.back==4U && ui.row.seq==97U && strstr(rows[3],"-13.1"));
    tap(270); pick(0); pick(1); pick(3); pick(4);
    assert(ui.back==10U && ui.row.seq==91U && !cutoff);
    tap(270); pick(1); assert(ui.page==LIMIT_EDIT);
    assert(strstr(rows[1],"2026-02-01 00:00:00"));
    pick(1); pick(1); pick(2); /* Feb 31 */
    scans=starts; pick(4);
    assert(ui.page==LIMIT_EDIT && !strcmp(parsed,"20260231000000") && strstr(rows[11],"INVALID DATE"));
    assert(starts==scans && clock==StationTime_Utc());
    pick(3); pick(4);
    assert(!strcmp(parsed,"20260201000000") && cutoff==clock && ui.row.seq==99U && !ui.back);
    assert(strstr(rows[0],"TF BY TIME") && strstr(rows[1],"2026-02-01 00:00:00"));
    card[total++].utc=clock+90U; A3Ui_Line(7,"TF SAVED 12",0);
    assert(ui.back==0U); /* unfiltered appends do not count toward this limit */
    pick(3); assert(ui.back==1U && ui.row.seq==97U && cutoff==clock);
    pick(4); assert(ui.back==0U && ui.row.seq==99U && cutoff==clock);
    tap(270); assert(strstr(rows[8],"2026-02-01 00:00:00"));
    pick(1); pick(0); pick(4);
    assert(!strcmp(parsed,"20260201235959") && cutoff==clock+86399U && ui.row.seq==102U);
    tap(270); pick(1); pick(2); pick(4); advance(130); /* no match in 2025 */
    assert(!ui.found && strstr(rows[1],"NO DATED MATCH") && strstr(rows[3],"UNSET"));
    assert(StationTime_Utc()==clock && parses==4U);
    tap(270); pick(2); assert(!ui.before && !cutoff && ui.row.seq==102U);
    pick(2); pick(2); pick(3); advance(150); /* back 100 */
    assert(ui.back==100U && ui.row.seq==2U);
    pick(3); advance(150);
    assert(ui.found && ui.row.seq==2U && ui.back==100U && strstr(rows[11],"END OF HISTORY"));
    storage_error=1; pick(4);
    assert(ui.row.seq==2U && ui.back==100U && strstr(rows[11],"TF READ ERROR") && papers[11]==ALERT);
    storage_error=0; pick(4); assert(!ui.back && ui.row.seq==102U);
    stalled=1; pick(3); assert(active);
    back(); assert(!active && cancels==++aborts && ui.page==HOME);
    tap(110); assert(active);
    mounted=0; advance(40); assert(!active && !ui.found && cancels==++aborts && strstr(rows[1],"NO TF"));
    storage_error=1; stalled=0; mounted=1; advance(40);
    assert(!ui.found && strstr(rows[1],"TF READ ERROR") && strstr(rows[2],"READ_HISTORY"));
    storage_error=0; pick(4); assert(ui.found && ui.row.seq==102U);
    stalled=1; pick(3); assert(active);
    tick+=cfg.dark_s*1000U; advance(60);
    assert(ui.asleep && !active && cancels==++aborts && !pwm.CCR1);
    stalled=0; press(&key2,60); assert(!ui.asleep && ui.page==HOME);
}

static void check_feedback(void)
{
    unsigned calls=applies, uploads=seals;
    uint32_t version=cfg.version;
    unsigned light=cfg.brightness;
    tap(280); assert(ui.page==POWER && ui.focus==2U);
    press(&key3,60); assert(ui.page==HEALTH && strstr(rows[1],"1234ABCD"));
    assert(inks[9]==ALERT && inks[10]!=ALERT && strstr(rows[8],"51"));
    press(&key1,60); assert(ui.page==POWER && uploads==seals);
    pick(2); assert(ui.page==HEALTH); back(); assert(ui.page==POWER && uploads==seals);
    can_io=0; pick(4); assert(uploads==seals && strstr(rows[11],"BUSY"));
    mounted=0; can_io=1; pick(4); assert(uploads==seals && strstr(rows[11],"NO TF"));
    mounted=1; accept_upload=0; pick(4);
    assert(seals==uploads+1U && strstr(rows[11],"REJECTED") && papers[11]==ALERT);
    accept_upload=1; pick(4);
    assert(seals==uploads+2U && strstr(rows[11],"SEAL REQUESTED") && papers[11]==GREEN);
    back(); tap(30); pick(3); pick(0); pick(2); assert(pwm.CCR1==(light-10U)*10U);
    can_io=0; pick(4);
    assert(applies==calls && ui.page==NUMBER && strstr(rows[11],"BUSY") && pwm.CCR1==light*10U);
    can_io=1; mounted=0; pick(4);
    assert(applies==calls && strstr(rows[11],"NO TF"));
    mounted=1;
    for (apply_result=-1; apply_result<=2; ++apply_result) {
        if (apply_result==1) continue;
        pick(4);
        assert(strstr(rows[11],"SAVE FAILED") && ui.page==NUMBER && version==cfg.version);
        assert(cfg.brightness==light && pwm.CCR1==light*10U);
    }
    apply_result=1; pick(4);
    assert(applies==calls+4U && ui.page==PANEL && cfg.version==version+1U);
    assert(cfg.brightness==light-10U && pwm.CCR1==cfg.brightness*10U && strstr(rows[11],"SETTINGS SAVED"));
    advance(3200); assert(!ui.hint[0]);
    pick(0); pick(3); assert(pwm.CCR1==light*10U);
    cfg.brightness=55; cfg.version++; advance(30);
    assert(pwm.CCR1==550 && strstr(rows[11],"REOPEN"));
    pick(4); assert(applies==calls+4U && cfg.brightness==55);
    back(); back(); back(); assert(ui.page==HOME);
}

static void flat_image(void)
{
    /* Synthetic 1280x960 4:2:2. Each MCU has four DC=0, EOB-only blocks. */
    static const uint8_t frame[]={
       255,192,0,17,8,3,192,5,0,3,1,33,0,2,17,0,3,17,0,
       255,218,0,12,3,1,0,2,0,3,0,0,63,0
    };
    unsigned k=0,i;
    memset(jpg,0,sizeof(jpg));
    jpg[k++]=255;jpg[k++]=216;
    jpg[k++]=255;jpg[k++]=219;jpg[k++]=0;jpg[k++]=67;jpg[k++]=0;
    memset(jpg+k,1,64);k+=64;
    for (i=0;i<2;i++) {
        jpg[k++]=255;jpg[k++]=196;jpg[k++]=0;jpg[k++]=20;
        jpg[k++]=(uint8_t)(i*16);jpg[k++]=1;k+=16;
    }
    memcpy(jpg+k,frame,sizeof(frame));k+=(unsigned)sizeof(frame);
    k+=9600;
    jpg[k++]=255;jpg[k++]=217;
    image.bytes=k;image.crc=~TF_Crc32Update(~0U,jpg,k);
    checked_gray=1;
}
static int decode(void)
{
    int result;
    unsigned safety=0;
    pixels=0;
    A3Thumb_Start(&image);
    do { result=A3Thumb_Step(); assert(++safety<3000); } while(!result);
    return result;
}
int wmain(int argc,wchar_t **argv)
{
    int i;
    flat_image();
    seed_card();
    check();
    printf("PASS FT6336, K2/K3, PWM, sleep/wake, time, settings, conflict, TF, GPS, camera, U, tick wrap\n");
    printf("PASS 1280x960 baseline 4:2:2 160x120 gray RGB565 checks\n");
    home_and_keys();
    printf("PASS 11 live rows, stable paint, tick zero, shortcuts, K1/K2/K3 and touch wake consumption\n");
    check_history();
    printf("PASS stepped TF history, record and Beijing time, filtered paging, append, cancellation, I/O errors\n");
    check_feedback();
    printf("PASS I/O guard, seal acceptance, apply rejection, brightness rollback, save retry and conflict\n");
    image.crc++;
    assert(decode()==-1);
    image.crc--;
    fail_read=1;assert(decode()==-1);fail_read=0;
    image.bytes--;assert(decode()==-1);
    jpg[8]=255;assert(decode()==-1);
    checked_gray=0;
    for(i=1;i<argc;i++){
        FILE *f=NULL;
        assert(!_wfopen_s(&f,argv[i],L"rb") && f);
        image.bytes=(uint32_t)fread(jpg,1,sizeof(jpg),f);
        assert(!ferror(f)&&feof(f));fclose(f);
        image.crc=~TF_Crc32Update(~0U,jpg,image.bytes);
        assert(decode()==1&&pixels==4800);
    }
    printf("PASS bad CRC, short EOI, read and header errors; %d archived 640x480 photos; state %u bytes\n",argc-1,(unsigned)sizeof(ui));
    return 0;
}

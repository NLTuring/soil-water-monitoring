/* C53184555 screen validation, isolated from R8 cloud firmware.
 * FPC1 -> FPC2 via C20615844. HSI/PLL 144 MHz, SPI1 4.5 MHz.
 * BL uses a PNP high-side switch: LOW=ON. Keys are HIGH=pressed.
 * UART1 PB6/PB7 stays available. Do not connect a camera during this test.
 */
#include "main.h"
#include "screen_lcd.h"
#include "screen_devices.h"
#include "screen_logic.h"
#include "screen_trail.h"
#include "i2c.h"
#include <stdio.h>
#include <string.h>

UART_HandleTypeDef huart1;
volatile uint32_t g_fatal_stage, g_uart_errors, g_uart_drops;
volatile uint32_t g_backlight_percent = 0U;
volatile uint32_t g_screen_mode, g_touch_targets, g_touch_out_of_range;
static volatile uint8_t rx_fifo[128];
static volatile uint32_t rx_write, rx_read;
static ScreenKey keys[3];
static ScreenTouchSample touch;
static ScreenLightSample light;
static uint8_t touch_valid, light_valid, touch_was_down;
static ScreenTrail trail;
typedef struct {
  ScreenLightSample sample;
  uint32_t seq, sample_ms;
  uint8_t valid, ever_good;
} LightView;
static LightView displayed_light;
static uint32_t light_seq, light_success_ms;
static uint32_t touch_fail_streak, light_fail_streak;
static uint32_t recovery_due_ms, auto_recovery_attempts;
static uint8_t light_ever_good;
static uint32_t touch_ms, light_ms, ui_ms, key_ms, log_ms, touch_log_ms;
static uint32_t frame_counter, sequence_step, sequence_due;
static char line[384];
enum { MODE_DASH = 0, MODE_BL, MODE_COLOR, MODE_TOUCH, MODE_SOLID };
#define BLACK 0x0000U
#define WHITE 0xFFFFU
#define GREEN 0x07E0U
#define RED   0xF800U
#define BLUE  0x001FU
#define CYAN  0x07FFU
#define GRAY  0x8410U

void Error_Handler(void)
{
  __disable_irq();
  while (1) {}
}
static void Clock_Init(void)
{
  RCC_OscInitTypeDef osc = {0};
  RCC_ClkInitTypeDef clk = {0};
  __HAL_RCC_PWR_CLK_ENABLE();
  __HAL_PWR_VOLTAGESCALING_CONFIG(PWR_REGULATOR_VOLTAGE_SCALE1);
  osc.OscillatorType = RCC_OSCILLATORTYPE_HSI;
  osc.HSIState = RCC_HSI_ON;
  osc.HSICalibrationValue = RCC_HSICALIBRATION_DEFAULT;
  osc.PLL.PLLState = RCC_PLL_ON; osc.PLL.PLLSource = RCC_PLLSOURCE_HSI;
  osc.PLL.PLLM = 10U; osc.PLL.PLLN = 180U;
  osc.PLL.PLLP = RCC_PLLP_DIV2; osc.PLL.PLLQ = 8U;
  if (HAL_RCC_OscConfig(&osc) != HAL_OK) { g_fatal_stage = 1U; Error_Handler(); }
  clk.ClockType = RCC_CLOCKTYPE_SYSCLK | RCC_CLOCKTYPE_HCLK |
                  RCC_CLOCKTYPE_PCLK1 | RCC_CLOCKTYPE_PCLK2;
  clk.SYSCLKSource = RCC_SYSCLKSOURCE_PLLCLK;
  clk.AHBCLKDivider = RCC_SYSCLK_DIV1;
  clk.APB1CLKDivider = RCC_HCLK_DIV4;
  clk.APB2CLKDivider = RCC_HCLK_DIV2;
  if (HAL_RCC_ClockConfig(&clk, FLASH_LATENCY_4) != HAL_OK) {
    g_fatal_stage = 2U; Error_Handler();
  }
}
static void GPIO_Init(void)
{
  GPIO_InitTypeDef g = {0};
  __HAL_RCC_GPIOB_CLK_ENABLE(); __HAL_RCC_GPIOD_CLK_ENABLE();
  __HAL_RCC_GPIOE_CLK_ENABLE();
  HAL_GPIO_WritePin(GPIOD, GPIO_PIN_12, GPIO_PIN_SET); /* PNP off. */
  g.Pin = GPIO_PIN_12; g.Mode = GPIO_MODE_OUTPUT_PP;
  g.Pull = GPIO_NOPULL; g.Speed = GPIO_SPEED_FREQ_LOW;
  HAL_GPIO_Init(GPIOD, &g);
  HAL_GPIO_WritePin(GPIOE, GPIO_PIN_2, GPIO_PIN_RESET);
  g.Pin = GPIO_PIN_2; HAL_GPIO_Init(GPIOE, &g);
  HAL_GPIO_WritePin(GPIOB, GPIO_PIN_0, GPIO_PIN_RESET);
  g.Pin = GPIO_PIN_0; HAL_GPIO_Init(GPIOB, &g);
  g.Mode = GPIO_MODE_INPUT; g.Pull = GPIO_NOPULL;
  g.Pin = GPIO_PIN_10 | GPIO_PIN_11; HAL_GPIO_Init(GPIOE, &g);
  g.Pin = GPIO_PIN_11; HAL_GPIO_Init(GPIOD, &g);
  g.Pin = GPIO_PIN_3; HAL_GPIO_Init(GPIOE, &g); /* FT INT, polled for diagnostics. */
}
static void UART_Init(void)
{
  GPIO_InitTypeDef g = {0};
  __HAL_RCC_USART1_CLK_ENABLE();
  g.Pin = GPIO_PIN_6 | GPIO_PIN_7; g.Mode = GPIO_MODE_AF_PP;
  g.Pull = GPIO_PULLUP; g.Speed = GPIO_SPEED_FREQ_VERY_HIGH;
  g.Alternate = GPIO_AF7_USART1; HAL_GPIO_Init(GPIOB, &g);
  huart1.Instance = USART1; huart1.Init.BaudRate = 115200U;
  huart1.Init.WordLength = UART_WORDLENGTH_8B;
  huart1.Init.StopBits = UART_STOPBITS_1; huart1.Init.Parity = UART_PARITY_NONE;
  huart1.Init.Mode = UART_MODE_TX_RX; huart1.Init.HwFlowCtl = UART_HWCONTROL_NONE;
  huart1.Init.OverSampling = UART_OVERSAMPLING_16;
  if (HAL_UART_Init(&huart1) != HAL_OK) { g_fatal_stage = 3U; Error_Handler(); }
  HAL_NVIC_SetPriority(USART1_IRQn, 5U, 0U); HAL_NVIC_EnableIRQ(USART1_IRQn);
  __HAL_UART_ENABLE_IT(&huart1, UART_IT_RXNE);
}
void Screen_UART_IRQHandler(void)
{
  uint32_t sr = USART1->SR;
  if (sr & (USART_SR_RXNE | USART_SR_ORE | USART_SR_FE | USART_SR_NE | USART_SR_PE)) {
    uint8_t ch = (uint8_t)USART1->DR; /* SR then DR clears receive errors. */
    if (sr & (USART_SR_ORE | USART_SR_FE | USART_SR_NE | USART_SR_PE)) g_uart_errors++;
    if (sr & USART_SR_RXNE) {
      uint32_t next = (rx_write + 1U) & 127U;
      if (next != rx_read) { rx_fifo[rx_write] = ch; rx_write = next; }
      else g_uart_drops++;
    }
  }
}
void Screen_Log(const char *s)
{
  if (HAL_UART_Transmit(&huart1, (uint8_t *)s, (uint16_t)strlen(s), 200U) != HAL_OK)
    g_uart_errors++;
}
static void Backlight_Init(void)
{
  GPIO_InitTypeDef g = {0};
  __HAL_RCC_TIM4_CLK_ENABLE();
  TIM4->PSC = 71U; TIM4->ARR = 999U; TIM4->CCR1 = 0U;
  TIM4->CCMR1 = TIM_CCMR1_OC1M_1 | TIM_CCMR1_OC1M_2 | TIM_CCMR1_OC1PE;
  TIM4->CCER = TIM_CCER_CC1E | TIM_CCER_CC1P; /* Inverted: active low. */
  TIM4->CR1 = TIM_CR1_ARPE; TIM4->EGR = TIM_EGR_UG; TIM4->CR1 |= TIM_CR1_CEN;
  g.Pin = GPIO_PIN_12; g.Mode = GPIO_MODE_AF_PP; g.Pull = GPIO_NOPULL;
  g.Speed = GPIO_SPEED_FREQ_LOW; g.Alternate = GPIO_AF2_TIM4;
  HAL_GPIO_Init(GPIOD, &g);
}
static void Backlight_Set(uint32_t percent)
{
  if (percent > 100U) percent = 100U;
  TIM4->CCR1 = percent * 10U; g_backlight_percent = percent;
  snprintf(line, sizeof(line), "[BL] brightness=%lu%% PD12 active LOW, PWM=1kHz\r\n", (unsigned long)percent);
  Screen_Log(line);
}
static void Shared_Reset(void)
{
  HAL_GPIO_WritePin(GPIOE, GPIO_PIN_2, GPIO_PIN_RESET); HAL_Delay(20U);
  HAL_GPIO_WritePin(GPIOE, GPIO_PIN_2, GPIO_PIN_SET); HAL_Delay(200U);
}
static void Help(void)
{
  Screen_Log("\r\n[HELP] a/b=auto BL/colors/pattern, c=colors, g=hold pattern, d=dashboard, t=touch targets\r\n"
             "[HELP] k=key counters, l=light dashboard, s=status, i=I2C recover/scan/reinit, h=help\r\n"
             "[HELP] 0/1/2/3/4=BL 0/25/50/75/100%; R/G/B/W/N=hold red/green/blue/white/black\r\n"
             "[HELP] r=shared LCD+touch reset/reinit; commands are CASE SENSITIVE\r\n"
             "[NOTE] LCD is write-only: visible image must be checked by you; no automatic LCD PASS.\r\n"
             "[NOTE] AP3216C uses 6 explicit register reads. No sensor power saving or smoothing.\r\n"
             "[NOTE] I2C auto recovery: 3 attempts per boot/manual i, >=2s apart; failures remain counted.\r\n");
}
static void Dashboard(void)
{
  g_screen_mode = MODE_DASH; LCD_Fill(BLACK);
  ScreenTrail_Reset(&trail);
  LCD_Text(6, 5, "SCREEN TEST S2", WHITE, BLACK, 2U);
  LCD_Text(6, 29, "240X320  RGB565  SPI1", CYAN, BLACK, 1U);
  LCD_Line(0, 45, 239, 45, GRAY);
  LCD_Text(6, 50, "T: FULL SCREEN TOUCH TEST", WHITE, BLACK, 1U);
  LCD_Text(6, 225, "KEY: SHORT / HOLD 0.8 SEC", CYAN, BLACK, 1U);
  LCD_Text(6, 244, "C=COLORS B=BL D=HOME", GRAY, BLACK, 1U);
  LCD_Text(6, 262, "ALS/IR/PS: RAW, NOT CALIBRATED", GRAY, BLACK, 1U);
  LCD_FillRect(4, 282, 76, 14, RED);
  LCD_FillRect(82, 282, 76, 14, GREEN);
  LCD_FillRect(160, 282, 76, 14, BLUE);
  LCD_Line(0, 0, 239, 0, WHITE); LCD_Line(0, 319, 239, 319, WHITE);
  LCD_Line(0, 0, 0, 319, WHITE); LCD_Line(239, 0, 239, 319, WHITE);
  ui_ms = HAL_GetTick() - 500U;
}
static void Target_Draw(uint16_t x, uint16_t y, uint16_t color)
{
  LCD_Line((int)x-8, y, (int)x+8, y, color);
  LCD_Line(x, (int)y-8, x, (int)y+8, color);
  LCD_Line((int)x-8, (int)y-8, (int)x+8, (int)y-8, color);
  LCD_Line((int)x-8, (int)y+8, (int)x+8, (int)y+8, color);
}
static void Touch_Page(void)
{
  g_screen_mode = MODE_TOUCH; g_touch_targets = 0U; LCD_Fill(BLACK);
  ScreenTrail_Reset(&trail);
  Target_Draw(15U, 15U, WHITE); Target_Draw(224U, 15U, WHITE);
  Target_Draw(120U, 160U, WHITE); Target_Draw(15U, 304U, WHITE);
  Target_Draw(224U, 304U, WHITE);
  LCD_Text(30, 50, "TAP CORNERS + CENTER", WHITE, BLACK, 1U);
  LCD_Text(30, 64, "THEN SLIDE ACROSS SCREEN", CYAN, BLACK, 1U);
  LCD_Text(30, 250, "D=HOME T=CLEAR TRAIL", WHITE, BLACK, 1U);
  ui_ms = HAL_GetTick() - 500U;
}
static void Start_Sequence(uint32_t mode)
{
  g_screen_mode = mode; sequence_step = 0U; sequence_due = HAL_GetTick();
  ScreenTrail_Reset(&trail);
  if (mode == MODE_BL) {
    LCD_Fill(WHITE); LCD_Text(8, 140, "BACKLIGHT TEST", BLACK, WHITE, 2U);
    Screen_Log("[TEST] BACKLIGHT: observe OFF,25,50,75,100,OFF,100%\r\n");
  } else { Backlight_Set(100U); Screen_Log("[TEST] PURE COLORS: RED GREEN BLUE WHITE BLACK\r\n"); }
}
static void Sequence_Poll(uint32_t now)
{
  static const uint8_t levels[] = {0,25,50,75,100,0,100};
  static const uint16_t colors[] = {RED,GREEN,BLUE,WHITE,BLACK};
  static const char *names[] = {"RED","GREEN","BLUE","WHITE","BLACK"};
  if ((int32_t)(now - sequence_due) < 0) return;
  if (g_screen_mode == MODE_BL) {
    if (sequence_step < sizeof(levels)) {
      Backlight_Set(levels[sequence_step++]); sequence_due = HAL_GetTick() + 1000U;
    } else Start_Sequence(MODE_COLOR);
  } else if (g_screen_mode == MODE_COLOR) {
    if (sequence_step < 5U) {
      snprintf(line, sizeof(line), "[COLOR] %s (visual confirmation required)\r\n", names[sequence_step]);
      Screen_Log(line); LCD_Fill(colors[sequence_step++]);
      sequence_due = HAL_GetTick() + 1600U;
    } else {
      LCD_TestPattern(); Screen_Log("[TEST] GEOMETRY: border/corners/text; dashboard next\r\n");
      g_screen_mode = MODE_SOLID; sequence_due = HAL_GetTick() + 2500U;
    }
  }
}
static void Bus_Diagnostic(const char *reason)
{
  I2C2_DiagTypeDef d;
  I2C2_Diagnostic(&d);
  snprintf(line,sizeof(line),"[I2C_DIAG] %s ms=%lu CR1=%08lX SR1=%08lX state=%08lX error=%08lX SCL=%lu SDA=%lu FT_error=%08lX AP_error=%08lX\r\n",
    reason,(unsigned long)HAL_GetTick(),(unsigned long)d.cr1,(unsigned long)d.sr1,
    (unsigned long)d.state,(unsigned long)d.error,(unsigned long)d.scl,(unsigned long)d.sda,
    (unsigned long)g_touch_last_i2c_error,(unsigned long)g_light_last_i2c_error);
  Screen_Log(line);
}
static uint32_t Bus_Recover(const char *reason)
{
  uint32_t result;
  Bus_Diagnostic(reason); /* Capture before reset changes the evidence. */
  touch_valid=0U; light_valid=0U;
  ScreenTrail_Reset(&trail);
  result=I2C2_BusRecover();
  if(result==0U) ScreenDevices_Init();
  else {g_touch_present=0U;g_light_present=0U;}
  touch_fail_streak=0U;light_fail_streak=0U;
  recovery_due_ms=HAL_GetTick()+2000U;
  snprintf(line,sizeof(line),"[I2C_RECOVER] reason=%s result=%lu count=%lu pulses=%lu FT_init=%lu AP_init=%lu auto_used=%lu/3 (data reads must still pass)\r\n",
    reason,(unsigned long)result,(unsigned long)g_i2c2_recovery_count,
    (unsigned long)g_i2c2_recovery_pulses,(unsigned long)g_touch_present,
    (unsigned long)g_light_present,(unsigned long)auto_recovery_attempts);
  Screen_Log(line);Bus_Diagnostic("after_recovery");
  return result;
}
static void Recovery_Poll(uint32_t now)
{
  /* Malformed touch packets have error=0: do not reset a healthy bus for
   * a coordinate/event validation failure. Transport failures are separate. */
  if(auto_recovery_attempts>=3U || (int32_t)(now-recovery_due_ms)<0)return;
  if((touch_fail_streak>=3U && g_touch_last_i2c_error!=0U) ||
     (light_fail_streak>=3U && g_light_last_i2c_error!=0U) ||
     (g_touch_present==0U && g_light_present==0U)) {
    auto_recovery_attempts++;
    (void)Bus_Recover("auto_transport_failure");
    if(auto_recovery_attempts==3U)
      Screen_Log("[I2C_RECOVER] auto budget exhausted; send i for manual recovery and scan.\r\n");
  }
}
static void Status(void)
{
  snprintf(line, sizeof(line), "[STATUS] ms=%lu mode=%lu BL=%lu LCD_tx_ready=%lu SPI_errors=%lu FT_present=%lu AP_present=%lu\r\n",
    (unsigned long)HAL_GetTick(), (unsigned long)g_screen_mode, (unsigned long)g_backlight_percent,
    (unsigned long)g_lcd_ready, (unsigned long)g_lcd_errors,
    (unsigned long)g_touch_present, (unsigned long)g_light_present);
  Screen_Log(line);
  snprintf(line, sizeof(line), "[BUS] SCL=%u SDA=%u TP_INT=%u touch_err=%lu light_err=%lu UART_err=%lu rx_drop=%lu target_mask=%02lX range_err=%lu\r\n",
    (unsigned)HAL_GPIO_ReadPin(GPIOB,GPIO_PIN_10), (unsigned)HAL_GPIO_ReadPin(GPIOB,GPIO_PIN_11),
    (unsigned)HAL_GPIO_ReadPin(GPIOE,GPIO_PIN_3), (unsigned long)g_touch_errors,
    (unsigned long)g_light_errors, (unsigned long)g_uart_errors, (unsigned long)g_uart_drops,
    (unsigned long)g_touch_targets, (unsigned long)g_touch_out_of_range);
  Screen_Log(line);
  Bus_Diagnostic("status");
}
static void Command(uint8_t ch)
{
  uint16_t color;
  if (ch=='\r' || ch=='\n' || ch==' ') return;
  switch (ch) {
  case 'h': case '?': Help(); break;
  case 'a': case 'b': Start_Sequence(MODE_BL); break;
  case 'c': Start_Sequence(MODE_COLOR); break;
  case 'g':
    g_screen_mode = MODE_SOLID; sequence_due = 0U;
    ScreenTrail_Reset(&trail);
    Backlight_Set(100U); LCD_TestPattern(); break;
  case 'd': case 'k': case 'l': Dashboard(); break;
  case 't': Backlight_Set(100U); Touch_Page(); break;
  case 's': Status(); break;
  case 'i':
    auto_recovery_attempts=0U;
    if(Bus_Recover("manual_i")==0U) ScreenDevices_Scan();
    Status();break;
  case 'r':
    Backlight_Set(0U); Shared_Reset(); LCD_Init();
    auto_recovery_attempts=0U;(void)Bus_Recover("manual_shared_reset");
    touch_valid=0U; light_valid=0U; Backlight_Set(100U); Dashboard(); break;
  case '0': case '1': case '2': case '3': case '4':
    g_screen_mode = MODE_SOLID; sequence_due = 0U;
    ScreenTrail_Reset(&trail);
    Backlight_Set((uint32_t)(ch-'0')*25U); break;
  case 'R': case 'G': case 'B': case 'W': case 'N':
    color = (ch=='R')?RED:(ch=='G')?GREEN:(ch=='B')?BLUE:(ch=='W')?WHITE:BLACK;
    ScreenTrail_Reset(&trail);
    g_screen_mode = MODE_SOLID; sequence_due = 0U; Backlight_Set(100U); LCD_Fill(color); break;
  default: Screen_Log("[CMD] unknown; send h\r\n"); break;
  }
}
static void Keys_Poll(uint32_t now)
{
  uint8_t raw[3], event; uint32_t i;
  if ((uint32_t)(now-key_ms)<5U) return; key_ms=now;
  raw[0]=(uint8_t)HAL_GPIO_ReadPin(GPIOE,GPIO_PIN_10);
  raw[1]=(uint8_t)HAL_GPIO_ReadPin(GPIOE,GPIO_PIN_11);
  raw[2]=(uint8_t)HAL_GPIO_ReadPin(GPIOD,GPIO_PIN_11);
  for(i=0U;i<3U;i++) {
    event=ScreenKey_Update(&keys[i],raw[i],now);
    if (event) {
      snprintf(line,sizeof(line),"[KEY%lu] %s%s%s press=%lu release=%lu long=%lu raw=%u\r\n",
        (unsigned long)(i+1U),(event&1U)?"PRESS ":"",(event&2U)?"RELEASE ":"",(event&4U)?"LONG ":"",
        (unsigned long)keys[i].presses,(unsigned long)keys[i].releases,
        (unsigned long)keys[i].long_presses,(unsigned)raw[i]); Screen_Log(line);
    }
  }
}
static void Touch_Poll(uint32_t now)
{
  uint32_t i; uint8_t targets, segments, active=0U;
  ScreenTrailSegment drawn[2];
  if ((uint32_t)(now-touch_ms)<10U) return; touch_ms=now;
  touch_valid = (g_touch_present && ScreenTouch_Read(&touch)==0)?1U:0U;
  if(!touch_valid) {
    if(g_touch_last_i2c_error!=0U) {
      if(touch_fail_streak==0U)Bus_Diagnostic("first_touch_failure");
      if(touch_fail_streak<1000U)touch_fail_streak++;
    } else touch_fail_streak=0U;
    (void)ScreenTrail_Update(&trail,&touch,0U,HAL_GetTick(),drawn);
    return;
  }
  touch_fail_streak=0U;
  segments=ScreenTrail_Update(&trail,&touch,1U,HAL_GetTick(),drawn);
  for(i=0U;i<touch.count && i<2U;i++) {
    if(touch.event[i]==SCREEN_TOUCH_UP)continue;
    active++;
    /* No silent rotation/scaling: raw axes must be verified on this panel. */
    if(touch.x[i]>=240U || touch.y[i]>=320U) {g_touch_out_of_range++;continue;}
    targets=ScreenTouch_Target(touch.x[i],touch.y[i]); g_touch_targets |= targets;
  }
  if(g_screen_mode==MODE_TOUCH)for(i=0U;i<segments;i++) {
    uint16_t color=(drawn[i].id&1U)?0xF81FU:GREEN;
    if(drawn[i].connect) LCD_Line(drawn[i].x0,drawn[i].y0,drawn[i].x1,drawn[i].y1,color);
    LCD_FillRect(drawn[i].x1>1U?drawn[i].x1-1U:0U,drawn[i].y1>1U?drawn[i].y1-1U:0U,3U,3U,color);
  }
  if ((active && (!touch_was_down || (uint32_t)(now-touch_log_ms)>=200U)) ||
       (!active && touch_was_down)) {
    snprintf(line,sizeof(line),"[TOUCH] count=%u active=%u p1=%u,%u p2=%u,%u target_mask=%02lX (all=1F)\r\n",
      (unsigned)touch.count,(unsigned)active,(unsigned)touch.x[0],(unsigned)touch.y[0],
      (unsigned)touch.x[1],(unsigned)touch.y[1],(unsigned long)g_touch_targets);
    Screen_Log(line); touch_log_ms=now;
  }
  touch_was_down=active?1U:0U;
}
static void Light_Poll(uint32_t now)
{
  if((uint32_t)(now-light_ms)<250U)return; light_ms=now;
  light_valid=(g_light_present && ScreenLight_Read(&light)==0)?1U:0U;
  if(light_valid) {
    light_seq++;light_success_ms=HAL_GetTick();light_ever_good=1U;light_fail_streak=0U;
  } else if(g_light_last_i2c_error!=0U) {
    if(light_fail_streak==0U)Bus_Diagnostic("first_light_failure");
    if(light_fail_streak<1000U)light_fail_streak++;
  } else light_fail_streak=0U;
}
static void UI_Poll(uint32_t now)
{
  uint32_t i;
  if ((uint32_t)(now-ui_ms)<500U) return; ui_ms=now; frame_counter++;
  /* UI and serial report this exact snapshot, with sequence and age. This is
   * a foreground copy, never modified by an ISR or a later sensor read. */
  displayed_light.sample=light;displayed_light.seq=light_seq;
  displayed_light.sample_ms=light_success_ms;
  displayed_light.valid=light_valid;displayed_light.ever_good=light_ever_good;
  if(g_screen_mode==MODE_DASH) {
    snprintf(line,sizeof(line),"COUNT %-7lu UPTIME %-6lu",(unsigned long)frame_counter,(unsigned long)(now/1000U));
    LCD_Text(6,68,line,WHITE,BLACK,1U);
    snprintf(line,sizeof(line),"FT:%s AP:%s BL:%3lu%%   ",touch_valid?"OK":"ERR",displayed_light.valid?"OK":"ERR",(unsigned long)g_backlight_percent);
    LCD_Text(6,87,line,CYAN,BLACK,1U);
    if(touch_valid) snprintf(line,sizeof(line),"TOUCH %u X:%3u Y:%3u      ",(unsigned)touch.count,(unsigned)touch.x[0],(unsigned)touch.y[0]);
    else snprintf(line,sizeof(line),"TOUCH READ: NO VALID DATA     ");
    LCD_Text(6,106,line,WHITE,BLACK,1U);
    if(displayed_light.valid) snprintf(line,sizeof(line),"ALS:%5u IR:%4u PS:%4u ",(unsigned)displayed_light.sample.als,(unsigned)displayed_light.sample.ir,(unsigned)displayed_light.sample.ps);
    else snprintf(line,sizeof(line),"ALS/IR/PS: NO VALID DATA       ");
    LCD_Text(6,125,line,WHITE,BLACK,1U);
    snprintf(line,sizeof(line),"S:%-7lu IRBAD:%u PSBAD:%u   ",(unsigned long)displayed_light.seq,
      (unsigned)displayed_light.sample.ir_invalid,(unsigned)displayed_light.sample.ps_invalid);
    LCD_Text(6,144,line,GRAY,BLACK,1U);
    for(i=0U;i<3U;i++) {
      snprintf(line,sizeof(line),"K%lu:%u PRESS:%-4lu LONG:%-4lu ",(unsigned long)(i+1U),(unsigned)keys[i].stable,
        (unsigned long)keys[i].presses,(unsigned long)keys[i].long_presses);
      LCD_Text(6,(uint16_t)(167U+i*18U),line,keys[i].stable?GREEN:WHITE,BLACK,1U);
    }
    snprintf(line,sizeof(line),"TP:%lu AP:%lu REC:%lu          ",(unsigned long)g_touch_errors,(unsigned long)g_light_errors,(unsigned long)g_i2c2_recovery_count);
    LCD_Text(6,302,line,GRAY,BLACK,1U);
  } else if(g_screen_mode==MODE_TOUCH) {
    if(touch_valid)snprintf(line,sizeof(line),"N:%u X:%3u Y:%3u          ",(unsigned)touch.count,(unsigned)touch.x[0],(unsigned)touch.y[0]);
    else snprintf(line,sizeof(line),"TOUCH READ ERROR             ");
    LCD_Text(30,100,line,touch_valid?WHITE:RED,BLACK,1U);
    snprintf(line,sizeof(line),"TARGETS:%02lX / 1F       ",(unsigned long)g_touch_targets);
    LCD_Text(30,116,line,g_touch_targets==31U?GREEN:WHITE,BLACK,1U);
  }
}
static void Periodic_Log(uint32_t now)
{
  const ScreenLightSample *p=&displayed_light.sample;
  if((uint32_t)(now-log_ms)<1000U)return; log_ms=now;
  snprintf(line,sizeof(line),"[LIVE] ms=%lu touch_ok=%u n=%u x=%u y=%u light_ok=%u ALS=%u IR=%u PS=%u IRbad=%u PSbad=%u seq=%lu sample_ms=%lu age_ms=%lu ever_good=%u shown=%u rec=%lu\r\n",
    (unsigned long)now,(unsigned)touch_valid,(unsigned)touch.count,(unsigned)touch.x[0],(unsigned)touch.y[0],
    (unsigned)displayed_light.valid,(unsigned)p->als,(unsigned)p->ir,(unsigned)p->ps,
    (unsigned)p->ir_invalid,(unsigned)p->ps_invalid,(unsigned long)displayed_light.seq,
    (unsigned long)displayed_light.sample_ms,(unsigned long)(now-displayed_light.sample_ms),
    (unsigned)displayed_light.ever_good,(unsigned)(g_screen_mode==MODE_DASH),
    (unsigned long)g_i2c2_recovery_count); Screen_Log(line);
  snprintf(line,sizeof(line),"[LIGHT_RAW] seq=%lu valid=%u regs_0A_to_0F=%02X %02X %02X %02X %02X %02X near=%u (invalid rows keep last_good_bytes)\r\n",
    (unsigned long)displayed_light.seq,(unsigned)displayed_light.valid,
    (unsigned)p->raw[0],(unsigned)p->raw[1],(unsigned)p->raw[2],
    (unsigned)p->raw[3],(unsigned)p->raw[4],(unsigned)p->raw[5],(unsigned)p->object_near);
  Screen_Log(line);
  HAL_GPIO_TogglePin(GPIOB,GPIO_PIN_0);
}
int main(void)
{
  uint32_t now;
  HAL_Init(); Clock_Init(); GPIO_Init(); UART_Init(); MX_I2C2_Init(); Backlight_Init();
  Screen_Log("\r\n[SCREEN S2] C53184555 ST7789V2 + FT6336 + AP3216C + 3 KEYS\r\n");
  Screen_Log("[WIRING] FPC1->FPC2 18P opposite-contact; 3V3 only; CH340 RX=PB6 TX=PB7 GND; camera disconnected\r\n");
  Shared_Reset(); LCD_Init(); ScreenDevices_Init(); Status(); Help();
  recovery_due_ms=HAL_GetTick()+2000U;
  Start_Sequence(MODE_BL);
  while(1) {
    now=HAL_GetTick();
    while(rx_read!=rx_write) {uint8_t ch=rx_fifo[rx_read];rx_read=(rx_read+1U)&127U;Command(ch);}
    Sequence_Poll(now);
    if(g_screen_mode==MODE_SOLID && sequence_due!=0U && (int32_t)(now-sequence_due)>=0) {sequence_due=0U;Dashboard();}
    now=HAL_GetTick();Keys_Poll(now);Touch_Poll(now);
    Light_Poll(HAL_GetTick());Recovery_Poll(HAL_GetTick());
    UI_Poll(HAL_GetTick());Periodic_Log(HAL_GetTick());
    HAL_Delay(1U);
  }
}

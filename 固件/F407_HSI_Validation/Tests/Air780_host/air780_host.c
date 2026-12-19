#include "hal_host_stub.h"
#include "air780_at_test.h"
#include "usart.h"
#include "usart1_test.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

USART_TypeDef host_uart4, host_usart1, host_usart2;
UART_HandleTypeDef huart4 = { UART4, HAL_UART_STATE_READY, 0U };
volatile uint32_t g_air_uart_init_status = HAL_OK;
static uint32_t tick, tx_count, arm_count, abort_count;
static uint8_t *rx_destination;
static int hold_tx;
static HAL_StatusTypeDef next_tx_result=HAL_OK, next_arm_result=HAL_OK;
static USART1_CommandHandler handler;
static char last_tx[AIR780_ECHO_LINE_SIZE + 2U], logs[262144];
static size_t log_length;
static const char *case_name;

static void check(int value, const char *expr, unsigned int line)
{
  if (!value)
  {
    fprintf(stderr,"FAIL %s:%u %s tick=%lu tx=%lu stage=%lu pass=%lu\n%s\n",
      case_name,line,expr,(unsigned long)tick,(unsigned long)tx_count,
      (unsigned long)g_air_stage,(unsigned long)g_air_test_pass,logs);
    exit(1);
  }
}
#define CHECK(x) check((x)!=0,#x,__LINE__)
uint32_t HAL_GetTick(void) { return tick; }
uint32_t HAL_UART_GetError(UART_HandleTypeDef *uart) { return uart->ErrorCode; }
HAL_StatusTypeDef HAL_UART_Receive_IT(UART_HandleTypeDef *uart,uint8_t *data,uint16_t size)
{
  HAL_StatusTypeDef result=next_arm_result;
  CHECK(uart==&huart4 && size==1U && uart->RxState==HAL_UART_STATE_READY);
  next_arm_result=HAL_OK;
  arm_count++;
  if (result==HAL_OK)
  {
    rx_destination=data;
    uart->RxState=HAL_UART_STATE_BUSY_RX;
    uart->ErrorCode=HAL_UART_ERROR_NONE;
  }
  return result;
}
HAL_StatusTypeDef HAL_UART_Transmit_IT(UART_HandleTypeDef *uart,uint8_t *data,uint16_t size)
{
  HAL_StatusTypeDef result=next_tx_result;
  CHECK(uart==&huart4 && size>2U && size<sizeof(last_tx));
  CHECK(uart->RxState==HAL_UART_STATE_BUSY_RX);
  next_tx_result=HAL_OK;
  if (result==HAL_OK)
  {
    memcpy(last_tx,data,size); last_tx[size]='\0'; tx_count++;
    if (!hold_tx) Air780_AT_TxCpltCallback(uart);
  }
  return result;
}
HAL_StatusTypeDef HAL_UART_AbortTransmit(UART_HandleTypeDef *uart)
{
  CHECK(uart==&huart4); abort_count++; hold_tx=0; return HAL_OK;
}
HAL_StatusTypeDef USART1_Log(const char *text)
{
  size_t size=strlen(text);
  CHECK(log_length+size+1U<sizeof(logs));
  memcpy(logs+log_length,text,size+1U); log_length+=size; return HAL_OK;
}
void USART1_Test_SetCommandHandler(USART1_CommandHandler value) { handler=value; }
static void inject_byte(uint8_t byte)
{
  CHECK(rx_destination!=NULL && huart4.RxState==HAL_UART_STATE_BUSY_RX);
  *rx_destination=byte; huart4.RxState=HAL_UART_STATE_READY;
  Air780_AT_RxCpltCallback(&huart4);
}
static void inject(const char *text)
{
  while (*text) inject_byte((uint8_t)*text++);
}
static void poll(void) { Air780_AT_Poll(tick); }
static void reply(const char *text) { inject(text); poll(); }
static void advance(uint32_t delta) { tick+=delta; poll(); }
static void expect_tx(const char *text) { CHECK(strcmp(last_tx,text)==0); }
static void boot(void)
{
  Air780_AT_Init(); CHECK(handler==Air780_AT_CommandHandler);
  advance(4999U); CHECK(tx_count==0U);
  advance(1U); CHECK(tx_count==1U); expect_tx("AT\r\n");
}
static void step_ok(const char *expected)
{
  reply("\r\nOK\r\n"); advance(100U); expect_tx(expected);
}
static void to_identity(void)
{
  boot(); step_ok("ATE0\r\n"); step_ok("AT+CFUN=4\r\n");
  reply("+CGEV: ME DETACH\r\nOK\r\n");
  advance(100U); expect_tx("ATI\r\n"); CHECK(g_air_radio_off==1U);
}
static void to_sim(void)
{
  to_identity(); reply("AirM2M_780EG_V1182_LTE_AT\r\nOK\r\n");
  advance(100U); expect_tx("AT+CGMR\r\n");
  reply("+CGMR: \"AirM2M_780EG_V1182_LTE_AT\"\r\nOK\r\n");
  advance(100U); expect_tx("AT+CPIN?\r\n"); CHECK(g_air_identity_ok==1U);
}
static const char *payload = "AT+R7ECHO=\"S=1,T=-123,H=456,EC=789,PH=70,CRC=ABCD\"";
static Air780_EchoResult echo_test_result;
static void ready_echo(void)
{
  to_sim(); reply("+CME ERROR: 10\r\n");
  CHECK(g_air_test_pass == 1U);
}
static void start_echo(void)
{
  ready_echo();
  CHECK(Air780_AT_SubmitEcho(payload, 123U) == HAL_OK);
  CHECK(Air780_AT_TakeEchoResult(&echo_test_result) == 0U);
  advance(100U); expect_tx("ATE1\r\n");
  reply("OK\r\n"); advance(100U);
  CHECK(strncmp(last_tx, payload, strlen(payload)) == 0);
}
static void echo_rx(void)
{
  inject(payload); reply("\r\n");
}
static void restore_echo(void)
{
  CHECK(Air780_AT_TakeEchoResult(&echo_test_result) == 0U);
  advance(100U); expect_tx("ATE0\r\n");
  reply("ATE0\r\nOK\r\n");
}
static void take_echo(uint32_t success)
{
  CHECK(Air780_AT_TakeEchoResult(NULL) == 0U);
  CHECK(Air780_AT_TakeEchoResult(&echo_test_result) == 1U);
  CHECK(echo_test_result.token == 123U && echo_test_result.success == success);
  CHECK(Air780_AT_TakeEchoResult(&echo_test_result) == 0U);
}
static void scenario(void)
{
  uint32_t i,n;
  if (strcmp(case_name,"full_no_sim")==0)
  {
    to_sim(); reply("+CME ERROR: 10\r\n");
    CHECK(g_air_test_pass==1U && g_air_sim_state==2U);
    CHECK(g_air_error_count==0U && g_air_ok_count==5U);
    CHECK(strstr(logs,"[AIR][PASS]")!=NULL);
    CHECK(strstr(g_air_firmware,"V1182_LTE_AT")!=NULL);
    CHECK(strstr(logs,"CFUN=1")==NULL);
    n=tx_count; advance(9999U); CHECK(tx_count==n);
    advance(1U); CHECK(tx_count==n+1U); expect_tx("AT\r\n");
    reply("OK\r\n"); CHECK(g_air_test_pass==1U);
  }
  else if (strcmp(case_name,"full_sim_ready")==0)
  {
    to_sim(); reply("+CPIN: READY\r\nOK\r\n");
    CHECK(g_air_test_pass==1U && g_air_sim_state==1U);
  }
  else if (strcmp(case_name,"sim_pin_not_submitted")==0)
  {
    to_sim(); reply("+CPIN: SIM PIN\r\nOK\r\n");
    CHECK(g_air_test_pass==1U && g_air_sim_state==4U);
    CHECK(tx_count==6U);
  }
  else if (strcmp(case_name,"sim_other_error_separate")==0)
  {
    to_sim(); reply("+CME ERROR: 13\r\n");
    CHECK(g_air_test_pass==1U && g_air_sim_state==3U && g_air_last_cme==13U);
  }
  else if (strcmp(case_name,"split_response")==0)
  {
    boot(); reply("\r"); reply("\nO"); CHECK(g_air_ok_count==0U);
    advance(1U); reply("K"); CHECK(g_air_ok_count==0U);
    reply("\r"); CHECK(g_air_ok_count==1U); reply("\n");
    advance(99U); CHECK(tx_count==1U); advance(1U); expect_tx("ATE0\r\n");
  }
  else if (strcmp(case_name,"echo_and_noise_not_ok")==0)
  {
    boot(); reply("AT\r\nBROKEN_OK\r\n+URC: OK\r\nNOTOK\r\n");
    CHECK(g_air_ok_count==0U && tx_count==1U);
    reply("OK\r\n"); CHECK(g_air_ok_count==1U);
  }
  else if (strcmp(case_name,"missing_ati_payload")==0)
  {
    to_identity(); reply("OK\r\n");
    CHECK(g_air_test_pass==0U && g_air_stage==3U);
    CHECK(strstr(logs,"missing identity payload")!=NULL);
  }
  else if (strcmp(case_name,"missing_cgmr_payload")==0)
  {
    to_identity(); reply("AirM2M_780EG_V1182_LTE_AT\r\nOK\r\n");
    advance(100U); reply("+CGMR:\r\nOK\r\n");
    CHECK(g_air_stage==3U && g_air_identity_ok==0U);
  }
  else if (strcmp(case_name,"timeout_retry_limit")==0)
  {
    boot();
    for (i=0U;i<12U;i++)
    {
      advance(2000U); CHECK(g_air_timeout_count==i+1U);
      if (i<11U) advance(1000U);
    }
    CHECK(tx_count==12U && g_air_stage==3U);
    advance(60000U); CHECK(tx_count==12U);
    CHECK(handler('a')==1U); advance(100U); CHECK(tx_count==13U);
  }
  else if (strcmp(case_name,"late_reply_rejected")==0)
  {
    boot(); tick+=2000U; reply("OK\r\n");
    CHECK(g_air_timeout_count==1U && g_air_ok_count==0U);
    advance(1000U); CHECK(tx_count==2U);
    reply("OK\r\n"); CHECK(g_air_ok_count==1U);
  }
  else if (strcmp(case_name,"stale_ok_between_commands")==0)
  {
    boot(); reply("OK\r\nOK\r\n"); CHECK(g_air_ok_count==1U);
    advance(100U); expect_tx("ATE0\r\n");
    CHECK(g_air_ok_count==1U); reply("OK\r\n"); CHECK(g_air_ok_count==2U);
  }
  else if (strcmp(case_name,"ring_overflow")==0)
  {
    boot(); for (i=0U;i<2200U;i++) inject_byte('X');
    inject("\r\nOK\r\n"); poll();
    CHECK(g_air_rx_overflow>0U && g_air_ok_count==0U && g_air_error_count==1U);
  }
  else if (strcmp(case_name,"line_overflow")==0)
  {
    boot(); for(i=0U;i<220U;i++) inject_byte('X'); reply("OK\r\nOK\r\n");
    CHECK(g_air_line_overflow==1U && g_air_ok_count==0U);
  }
  else if (strcmp(case_name,"uart_error_rejected")==0)
  {
    boot(); inject("OK\r\n"); huart4.ErrorCode=HAL_UART_ERROR_ORE;
    huart4.RxState=HAL_UART_STATE_READY; Air780_AT_ErrorCallback(&huart4); poll();
    CHECK(g_air_uart_error_count==1U && g_air_ok_count==0U);
    CHECK(g_air_last_uart_error==HAL_UART_ERROR_ORE);
  }
  else if (strcmp(case_name,"error_rearm_deferred")==0)
  {
    boot(); n=arm_count; huart4.ErrorCode=HAL_UART_ERROR_FE;
    *rx_destination='K'; huart4.RxState=HAL_UART_STATE_READY;
    Air780_AT_RxCpltCallback(&huart4);
    CHECK(arm_count==n && huart4.ErrorCode==HAL_UART_ERROR_FE);
    Air780_AT_ErrorCallback(&huart4);
    CHECK(arm_count==n+1U && g_air_last_uart_error==HAL_UART_ERROR_FE);
    poll(); CHECK(g_air_ok_count==0U && g_air_error_count==1U);
  }
  else if (strcmp(case_name,"tx_error")==0)
  {
    next_tx_result=HAL_ERROR; Air780_AT_Init(); advance(5000U);
    CHECK(g_air_tx_fail_count==1U && g_air_command_count==0U);
    advance(1000U); CHECK(tx_count==1U);
  }
  else if (strcmp(case_name,"tx_completion_watchdog")==0)
  {
    hold_tx=1; boot(); advance(500U);
    CHECK(abort_count==1U && g_air_tx_fail_count==1U);
    advance(1000U); CHECK(tx_count==2U);
    reply("OK\r\n"); CHECK(g_air_ok_count==1U);
  }
  else if (strcmp(case_name,"rearm_failure")==0)
  {
    boot(); huart4.RxState=HAL_UART_STATE_READY; next_arm_result=HAL_ERROR; poll();
    CHECK(g_air_rx_rearm_fail==1U && g_air_error_count==1U);
  }
  else if (strcmp(case_name,"rdy_restarts_handshake")==0)
  {
    to_sim(); reply("+CME ERROR: 10\r\n"); CHECK(g_air_test_pass==1U);
    n=tx_count; reply("RDY\r\nOK\r\n");
    CHECK(g_air_restart_count==1U && g_air_test_pass==0U);
    CHECK(g_air_identity_ok==0U && g_air_radio_off==0U);
    advance(4999U); CHECK(tx_count==n); advance(1U); CHECK(tx_count==n+1U);
  }
  else if (strcmp(case_name,"tick_wrap")==0)
  {
    tick=0xfffff000U; boot(); step_ok("ATE0\r\n"); CHECK(g_air_ok_count==1U);
  }
  else if (strcmp(case_name,"poll_tick_before_irq")==0)
  {
    boot(); tick++; inject("OK\r\n"); Air780_AT_Poll(tick-1U);
    CHECK(g_air_ok_count==1U && g_air_timeout_count==0U);
  }
  else if (strcmp(case_name,"uart_init_failure")==0)
  {
    g_air_uart_init_status=HAL_ERROR; Air780_AT_Init(); advance(5000U);
    CHECK(g_air_stage==3U && tx_count==0U && arm_count==0U);
  }
  else if (strcmp(case_name,"other_uart_callbacks_ignored")==0)
  {
    UART_HandleTypeDef other={USART1,HAL_UART_STATE_READY,HAL_UART_ERROR_ORE};
    Air780_AT_Init(); n=arm_count;
    Air780_AT_RxCpltCallback(&other); Air780_AT_TxCpltCallback(&other);
    Air780_AT_ErrorCallback(&other);
    CHECK(g_air_rx_count==0U && g_air_uart_error_count==0U && arm_count==n);
  }
  else if (strcmp(case_name,"manual_controls")==0)
  {
    to_sim(); reply("+CME ERROR: 10\r\n");
    CHECK(handler('h')==1U && handler('s')==1U && handler('z')==0U);
    CHECK(handler('v')==1U); advance(100U); expect_tx("ATI\r\n");
    CHECK(handler('t')==1U); CHECK(strstr(logs,"BUSY")!=NULL);
    reply("AirM2M_780EG_V1182_LTE_AT\r\nOK\r\n");
    advance(100U); expect_tx("AT+CGMR\r\n");
    reply("+CGMR: \"AirM2M_780EG_V1182_LTE_AT\"\r\nOK\r\n");
    CHECK(g_air_identity_ok==1U); CHECK(handler('c')==1U);
    advance(100U); expect_tx("AT+CPIN?\r\n");
  }
  else if (strcmp(case_name,"echo_exact_roundtrip")==0)
  {
    start_echo(); echo_rx(); reply("ERROR\r\n"); restore_echo(); take_echo(1U);
    CHECK(strcmp(echo_test_result.received,payload)==0);
    CHECK(g_air_test_pass==1U && g_air_error_count==0U && g_air_ok_count==7U);
    CHECK(g_air_command_count==9U);
  }
  else if (strcmp(case_name,"echo_fragmented_roundtrip")==0)
  {
    start_echo();
    for (i=0U; payload[i]; i++) { inject_byte((uint8_t)payload[i]); poll(); tick++; }
    reply("\r"); reply("\nERR"); reply("OR\r"); reply("\n");
    restore_echo(); take_echo(1U); CHECK(strcmp(echo_test_result.received,payload)==0);
  }
  else if (strcmp(case_name,"echo_numeric_cme_terminal")==0)
  {
    start_echo(); echo_rx(); reply("+CME ERROR: 811\r\n"); restore_echo(); take_echo(1U);
    CHECK(g_air_error_count==0U);
  }
  else if (strcmp(case_name,"echo_text_cme_terminal")==0)
  {
    start_echo(); echo_rx(); reply("+CME ERROR: Unrecognized Command\r\n");
    restore_echo(); take_echo(1U); CHECK(g_air_error_count==0U);
  }
  else if (strcmp(case_name,"echo_missing_data")==0)
  {
    start_echo(); reply("ERROR\r\n"); take_echo(0U);
    CHECK(echo_test_result.received[0]=='\0'); CHECK(g_air_test_pass==0U);
  }
  else if (strcmp(case_name,"echo_mutated_data")==0)
  {
    char bad[AIR780_ECHO_LINE_SIZE];
    start_echo(); snprintf(bad,sizeof(bad),"%s",payload); bad[17]='X';
    inject(bad); reply("\r\nERROR\r\n"); take_echo(0U);
    CHECK(strcmp(echo_test_result.received,bad)==0);
    CHECK(strstr(logs,"payload echo mismatch")!=NULL);
  }
  else if (strcmp(case_name,"echo_old_sequence_rejected")==0)
  {
    start_echo(); reply("AT+R7ECHO=\"S=0,T=-123,H=456,EC=789,PH=70,CRC=ABCD\"\r\nERROR\r\n");
    take_echo(0U); CHECK(g_air_test_pass==0U);
  }
  else if (strcmp(case_name,"echo_ok_only_rejected")==0)
  {
    start_echo(); reply("OK\r\n"); take_echo(0U);
    CHECK(echo_test_result.received[0]=='\0');
  }
  else if (strcmp(case_name,"echo_echo_plus_ok_rejected")==0)
  {
    start_echo(); echo_rx(); reply("OK\r\n"); take_echo(0U);
  }
  else if (strcmp(case_name,"echo_without_terminal_times_out")==0)
  {
    start_echo(); echo_rx(); advance(2000U); take_echo(0U);
    CHECK(g_air_timeout_count==1U);
  }
  else if (strcmp(case_name,"echo_nonterminal_error_ignored")==0)
  {
    start_echo(); echo_rx(); reply("URC_ERROR\r\n");
    CHECK(Air780_AT_TakeEchoResult(&echo_test_result)==0U);
    advance(2000U); take_echo(0U);
  }
  else if (strcmp(case_name,"echo_empty_cme_rejected")==0)
  {
    start_echo(); echo_rx(); reply("+CME ERROR:   \r\n"); take_echo(0U);
  }
  else if (strcmp(case_name,"echo_malformed_cme_rejected")==0)
  {
    start_echo(); echo_rx(); reply("+CME ERROR: 811junk\r\n"); take_echo(0U);
  }
  else if (strcmp(case_name,"echo_late_reply_rejected")==0)
  {
    start_echo(); tick+=2000U; echo_rx(); reply("ERROR\r\n"); take_echo(0U);
    CHECK(g_air_timeout_count==1U);
  }
  else if (strcmp(case_name,"echo_ring_overflow_rejected")==0)
  {
    start_echo(); for(i=0U;i<2200U;i++)inject_byte('X');
    inject("\r\n"); inject(payload); inject("\r\nERROR\r\n"); poll(); take_echo(0U);
    CHECK(g_air_rx_overflow>0U);
  }
  else if (strcmp(case_name,"echo_uart_fault_rejected")==0)
  {
    start_echo(); inject(payload); inject("\r\nERROR\r\n");
    huart4.ErrorCode=HAL_UART_ERROR_ORE;huart4.RxState=HAL_UART_STATE_READY;
    Air780_AT_ErrorCallback(&huart4);poll();take_echo(0U);
  }
  else if (strcmp(case_name,"echo_line_overflow_rejected")==0)
  {
    start_echo();for(i=0U;i<220U;i++)inject_byte('X');reply("\r\nERROR\r\n");
    take_echo(0U);CHECK(g_air_line_overflow==1U);
  }
  else if (strcmp(case_name,"echo_rearm_gap_fault_rejected")==0)
  {
    ready_echo();CHECK(Air780_AT_SubmitEcho(payload,123U)==HAL_OK);
    huart4.RxState=HAL_UART_STATE_READY;next_arm_result=HAL_ERROR;poll();take_echo(0U);
  }
  else if (strcmp(case_name,"echo_tx_error_rejected")==0)
  {
    ready_echo();CHECK(Air780_AT_SubmitEcho(payload,123U)==HAL_OK);
    next_tx_result=HAL_ERROR;advance(100U);take_echo(0U);CHECK(g_air_tx_fail_count==1U);
  }
  else if (strcmp(case_name,"echo_tx_watchdog_rejected")==0)
  {
    ready_echo();CHECK(Air780_AT_SubmitEcho(payload,123U)==HAL_OK);
    hold_tx=1;advance(100U);advance(500U);take_echo(0U);CHECK(abort_count==1U);
  }
  else if (strcmp(case_name,"echo_receives_before_tx_complete")==0)
  {
    ready_echo();CHECK(Air780_AT_SubmitEcho(payload,123U)==HAL_OK);
    advance(100U);reply("OK\r\n");hold_tx=1;advance(100U);
    echo_rx();reply("ERROR\r\n");advance(100U);
    CHECK(Air780_AT_TakeEchoResult(&echo_test_result)==0U);
    Air780_AT_TxCpltCallback(&huart4);hold_tx=0;poll();expect_tx("ATE0\r\n");
    reply("OK\r\n");take_echo(1U);
  }
  else if (strcmp(case_name,"echo_restore_ack_before_tx_complete")==0)
  {
    start_echo();echo_rx();reply("ERROR\r\n");hold_tx=1;advance(100U);
    reply("OK\r\n");CHECK(Air780_AT_TakeEchoResult(&echo_test_result)==0U);
    Air780_AT_TxCpltCallback(&huart4);hold_tx=0;poll();take_echo(1U);
  }
  else if (strcmp(case_name,"echo_restore_tx_watchdog_rejected")==0)
  {
    start_echo();echo_rx();reply("ERROR\r\n");hold_tx=1;advance(100U);
    reply("OK\r\n");advance(500U);take_echo(0U);CHECK(abort_count==1U);
  }
  else if (strcmp(case_name,"echo_restore_failure_rejected")==0)
  {
    start_echo();echo_rx();reply("ERROR\r\n");advance(100U);reply("ERROR\r\n");
    take_echo(0U);CHECK(g_air_test_pass==0U);
  }
  else if (strcmp(case_name,"echo_rdy_failure_preserved")==0)
  {
    start_echo();reply("RDY\r\n");CHECK(g_air_restart_count==1U);
    CHECK(g_air_test_pass==0U);take_echo(0U);advance(5000U);expect_tx("AT\r\n");
  }
  else if (strcmp(case_name,"echo_manual_busy_and_mailbox")==0)
  {
    start_echo();CHECK(handler('a')==1U);CHECK(strstr(logs,"BUSY")!=NULL);
    CHECK(Air780_AT_SubmitEcho(payload,9U)==HAL_BUSY);
    echo_rx();reply("ERROR\r\n");restore_echo();
    CHECK(Air780_AT_SubmitEcho(payload,9U)==HAL_BUSY);
    CHECK(handler('a')==1U);take_echo(1U);
    CHECK(Air780_AT_SubmitEcho(payload,9U)==HAL_BUSY);
  }
  else if (strcmp(case_name,"echo_input_guards")==0)
  {
    char bad[AIR780_ECHO_LINE_SIZE+1U];
    ready_echo();CHECK(Air780_AT_SubmitEcho(NULL,1U)==HAL_ERROR);
    CHECK(Air780_AT_SubmitEcho("AT+CFUN=1",1U)==HAL_ERROR);
    CHECK(Air780_AT_SubmitEcho("AT+R7ECHO=\"hi\r\n\"",1U)==HAL_ERROR);
    CHECK(Air780_AT_SubmitEcho("AT+R7ECHO=\"x\"y\"",1U)==HAL_ERROR);
    CHECK(Air780_AT_SubmitEcho("AT+R7ECHO=\"x\\y\"",1U)==HAL_ERROR);
    memset(bad,'X',sizeof(bad));memcpy(bad,"AT+R7ECHO=\"",11U);
    bad[AIR780_ECHO_LINE_SIZE-1U]='\"';bad[AIR780_ECHO_LINE_SIZE]='\0';
    CHECK(Air780_AT_SubmitEcho(bad,1U)==HAL_ERROR);
    bad[AIR780_ECHO_LINE_SIZE-2U]='\"';bad[AIR780_ECHO_LINE_SIZE-1U]='\0';
    CHECK(Air780_AT_SubmitEcho(bad,123U)==HAL_OK);
  }
  else if (strcmp(case_name,"echo_maximum_line_roundtrip")==0)
  {
    char maximum[AIR780_ECHO_LINE_SIZE];
    ready_echo();memset(maximum,'X',sizeof(maximum));memcpy(maximum,"AT+R7ECHO=\"",11U);
    maximum[sizeof(maximum)-2U]='\"';maximum[sizeof(maximum)-1U]='\0';
    CHECK(Air780_AT_SubmitEcho(maximum,123U)==HAL_OK);advance(100U);reply("OK\r\n");advance(100U);
    CHECK(strlen(last_tx)==AIR780_ECHO_LINE_SIZE+1U);
    inject(maximum);reply("\r\nERROR\r\n");restore_echo();take_echo(1U);
    CHECK(strcmp(echo_test_result.received,maximum)==0);
  }
  else if (strcmp(case_name,"echo_not_ready_busy")==0)
  {
    Air780_AT_Init();CHECK(Air780_AT_SubmitEcho(payload,1U)==HAL_BUSY);
  }
  else if (strcmp(case_name,"echo_rdy_during_busy_tx")==0)
  {
    ready_echo();CHECK(Air780_AT_SubmitEcho(payload,123U)==HAL_OK);
    hold_tx=1;advance(100U);reply("RDY\r\n");take_echo(0U);
    CHECK(abort_count==1U && g_air_stage==0U);advance(5000U);expect_tx("AT\r\n");
  }
  else if (strcmp(case_name,"echo_gap_uart_fault_rejected")==0)
  {
    start_echo();echo_rx();reply("ERROR\r\n");
    huart4.ErrorCode=HAL_UART_ERROR_FE;huart4.RxState=HAL_UART_STATE_READY;
    Air780_AT_ErrorCallback(&huart4);poll();take_echo(0U);
  }
  else if (strcmp(case_name,"echo_nontext_rejected")==0)
  {
    start_echo();inject_byte(0U);poll();take_echo(0U);
    CHECK(strstr(logs,"non-text UART data")!=NULL);
  }
  else if (strcmp(case_name,"echo_result_survives_later_restart")==0)
  {
    start_echo();echo_rx();reply("ERROR\r\n");restore_echo();
    reply("RDY\r\n");take_echo(1U);CHECK(g_air_test_pass==0U);
  }
  else if (strcmp(case_name,"echo_repeat_new_token")==0)
  {
    const char *second="AT+R7ECHO=\"S=2,T=123,H=456,EC=789,PH=70,CRC=1234\"";
    start_echo();echo_rx();reply("ERROR\r\n");restore_echo();take_echo(1U);
    CHECK(Air780_AT_SubmitEcho(second,124U)==HAL_OK);advance(100U);
    reply("OK\r\n");advance(100U);inject(second);reply("\r\n+CME ERROR: 4\r\n");
    restore_echo();CHECK(Air780_AT_TakeEchoResult(&echo_test_result)==1U);
    CHECK(echo_test_result.success==1U && echo_test_result.token==124U);
    CHECK(strcmp(echo_test_result.received,second)==0 && g_air_error_count==0U);
  }
  else if (strcmp(case_name,"echo_cme_without_data_rejected")==0)
  {
    start_echo();reply("+CME ERROR: 811\r\n");take_echo(0U);
    CHECK(echo_test_result.received[0]=='\0');
  }
  else CHECK(0);
}
int main(int argc,char **argv)
{
  if(argc!=2) return 2;
  case_name=argv[1]; scenario(); printf("PASS %s\n",case_name); return 0;
}

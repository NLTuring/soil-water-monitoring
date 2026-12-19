/* Three production modules linked together. Probe and modem wires are simulated;
 * no globals are assigned to fabricate a parsed sensor sample or echo result. */
#include "hal_host_stub.h"
#include "rs485_probe_test.h"
#include "air780_at_test.h"
#include "probe_air_chain.h"
#include "usart.h"
#include "usart1_test.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

GPIO_TypeDef host_gpiod;
USART_TypeDef host_usart1,host_usart2,host_uart4;
UART_HandleTypeDef huart1={USART1,HAL_UART_STATE_READY,0U};
UART_HandleTypeDef huart2={USART2,HAL_UART_STATE_READY,0U};
UART_HandleTypeDef huart4={UART4,HAL_UART_STATE_READY,0U};
volatile uint32_t g_rs485_uart_init_status=HAL_OK,g_air_uart_init_status=HAL_OK;
static uint32_t tick,probe_tx,payload_tx,probe_pending,echo_on;
static uint8_t *probe_rx,*air_rx;
static GPIO_PinState de;
static USART1_CommandHandler handler;
static char logs[524288];
static size_t log_length;
static const char *scenario;

static void check(int condition,const char *expression,unsigned line)
{
  if(!condition) {
    fprintf(stderr,"FAIL %s:%u %s tick=%lu probe=%lu payload=%lu\n%s",scenario,line,
      expression,(unsigned long)tick,(unsigned long)probe_tx,(unsigned long)payload_tx,logs);
    exit(1);
  }
}
#define CHECK(x) check((x)!=0,#x,__LINE__)
uint32_t HAL_GetTick(void){return tick;}
void HAL_Delay(uint32_t ms){tick+=ms;}
uint32_t HAL_UART_GetError(UART_HandleTypeDef *uart){return uart->ErrorCode;}
void USART1_Test_SetCommandHandler(USART1_CommandHandler value){handler=value;}
HAL_StatusTypeDef USART1_Log(const char *text)
{
  size_t length=strlen(text);CHECK(log_length+length<sizeof(logs));
  memcpy(logs+log_length,text,length+1U);log_length+=length;return HAL_OK;
}
static void inject(UART_HandleTypeDef *uart,const uint8_t *data,size_t length)
{
  size_t i;
  for(i=0U;i<length;i++) {
    uint8_t *destination=(uart==&huart2)?probe_rx:air_rx;
    CHECK(destination!=NULL && uart->RxState==HAL_UART_STATE_BUSY_RX);
    *destination=data[i];uart->RxState=HAL_UART_STATE_READY;
    if(uart==&huart2)RS485_Probe_RxCpltCallback(uart);
    else Air780_AT_RxCpltCallback(uart);
  }
}
static void air_text(const char *text){inject(&huart4,(const uint8_t *)text,strlen(text));}
static uint16_t crc16(const uint8_t *data,size_t length)
{
  uint16_t crc=0xffffU;size_t i;unsigned bit;
  for(i=0U;i<length;i++) {
    crc=(uint16_t)(crc^data[i]);
    for(bit=0U;bit<8U;bit++)crc=(uint16_t)((crc&1U)?(crc>>1U)^0xa001U:crc>>1U);
  }
  return crc;
}
void HAL_GPIO_WritePin(GPIO_TypeDef *port,uint16_t pin,GPIO_PinState state)
{
  uint8_t frame[13]={1U,3U,8U,2U,0x92U,0xffU,0x9bU,3U,0xe8U,0U,0x38U,0U,0U};
  uint16_t crc,water;
  CHECK(port==GPIOD && pin==GPIO_PIN_4);de=state;
  if(state!=GPIO_PIN_RESET || !probe_pending)return;
  probe_pending=0U;
  if(strcmp(scenario,"absent_probe")==0)return;
  water=(uint16_t)(650U+probe_tx);frame[3]=(uint8_t)(water>>8U);frame[4]=(uint8_t)water;
  crc=crc16(frame,11U);frame[11]=(uint8_t)crc;frame[12]=(uint8_t)(crc>>8U);
  if(strcmp(scenario,"bad_probe_crc")==0)frame[12]^=1U;
  inject(&huart2,frame,sizeof(frame));
}
HAL_StatusTypeDef HAL_UART_Receive_IT(UART_HandleTypeDef *uart,uint8_t *data,uint16_t size)
{
  CHECK(size==1U && uart->RxState==HAL_UART_STATE_READY);
  if(uart==&huart2)probe_rx=data;else{CHECK(uart==&huart4);air_rx=data;}
  uart->RxState=HAL_UART_STATE_BUSY_RX;uart->ErrorCode=0U;return HAL_OK;
}
HAL_StatusTypeDef HAL_UART_Transmit(UART_HandleTypeDef *uart,uint8_t *data,uint16_t size,uint32_t timeout_ms)
{
  static const uint8_t expected[8]={1U,3U,0U,0U,0U,4U,0x44U,9U};
  CHECK(uart==&huart2 && size==8U && de==GPIO_PIN_SET && timeout_ms<=100U);
  CHECK(memcmp(data,expected,8U)==0);probe_tx++;tick+=17U;probe_pending=1U;return HAL_OK;
}
HAL_StatusTypeDef HAL_UART_Transmit_IT(UART_HandleTypeDef *uart,uint8_t *data,uint16_t size)
{
  char line[192];char *field;
  CHECK(uart==&huart4 && size>2U && size<sizeof(line));
  memcpy(line,data,size);line[size]='\0';
  if(strcmp(scenario,"absent_modem")==0){Air780_AT_TxCpltCallback(uart);return HAL_OK;}
  if(strncmp(line,"AT+R7ECHO=",10U)==0) {
    payload_tx++;
    CHECK(echo_on!=0U);
    if(strcmp(scenario,"wire_rdy")==0)air_text("RDY\r\n");
    else {
      if(strcmp(scenario,"end_without_echo")!=0) {
        if(strcmp(scenario,"wire_corruption")==0){field=strstr(line,"W=");CHECK(field!=NULL);field[2]=(field[2]=='9')?'8':'9';}
        air_text(line);
      }
      if(strcmp(scenario,"echo_without_end")!=0) {
        if(strcmp(scenario,"cme_end")==0)air_text("\r\n+CME ERROR: 811\r\n");
        else if(strcmp(scenario,"text_cme_end")==0)air_text("\r\n+CME ERROR: Unrecognized Command\r\n");
        else air_text("\r\nERROR\r\n");
      }
    }
  } else {
    if(echo_on)air_text(line);
    if(strcmp(line,"ATE1\r\n")==0)echo_on=1U;
    if(strcmp(line,"ATE0\r\n")==0)echo_on=0U;
    if(strcmp(line,"ATI\r\n")==0)air_text("AirM2M_780EG_V1182_LTE_AT\r\n");
    else if(strcmp(line,"AT+CGMR\r\n")==0)air_text("+CGMR: \"AirM2M_780EG_V1182_LTE_AT\"\r\n");
    if(strcmp(line,"AT+CPIN?\r\n")==0)air_text("+CME ERROR: 10\r\n");
    else air_text("\r\nOK\r\n");
  }
  /* Even immediate RX is delivered before the completion IRQ. */
  Air780_AT_TxCpltCallback(uart);return HAL_OK;
}
HAL_StatusTypeDef HAL_UART_AbortTransmit(UART_HandleTypeDef *uart)
{CHECK(uart==&huart4);return HAL_OK;}
static size_t occurrences(const char *word)
{
  size_t count=0U;const char *found=logs;
  while((found=strstr(found,word))!=NULL){count++;found+=strlen(word);}return count;
}
int main(int argc,char **argv)
{
  int should_pass;
  CHECK(argc==2);scenario=argv[1];
  RS485_Probe_Init();Air780_AT_Init();ProbeAir_Chain_Init();
  CHECK(handler==Air780_AT_CommandHandler);
  while(tick<30000U){
    RS485_Probe_Poll(tick);Air780_AT_Poll(tick);ProbeAir_Chain_Poll(tick);tick++;
  }
  should_pass=(strcmp(scenario,"complete_chain")==0 || strcmp(scenario,"cme_end")==0 || strcmp(scenario,"text_cme_end")==0);
  if(should_pass){
    CHECK(occurrences("[CHAIN][PASS]")>=10U);
    CHECK(occurrences("[CHAIN][RETURN]")>=10U);
    CHECK(g_rs485_sample_count>=10U && g_rs485_error_count==0U);
    CHECK(g_air_test_pass==1U && echo_on==0U);
    CHECK(strstr(logs,"T=-101")!=NULL && strstr(logs,"E=1000")!=NULL);
  } else {
    CHECK(occurrences("[CHAIN][PASS]")==0U);
    if(strcmp(scenario,"absent_probe")==0 || strcmp(scenario,"bad_probe_crc")==0){
      CHECK(payload_tx==0U && g_air_test_pass==1U && g_rs485_sample_count==0U);
    } else if(strcmp(scenario,"absent_modem")==0){CHECK(payload_tx==0U && g_rs485_sample_count>=10U);}
    else CHECK(payload_tx>0U);
  }
  printf("PASS %s: actual RS485 + Air AT + probe-chain modules, probe=%lu payload=%lu roundtrips=%u\n",scenario,
    (unsigned long)probe_tx,(unsigned long)payload_tx,(unsigned)occurrences("[CHAIN][PASS]"));
  return 0;
}

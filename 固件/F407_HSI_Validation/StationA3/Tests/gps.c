/* No network or external modem. HAL fixture adapted from A2 air_check. */
#ifndef R8_HAL_HOST_STUB_H
#error This fixture requires the Cloud_R8_host HAL.
#endif
#include "app_config.h"
#include "a3_gps.h"
#include "air780_mqtt.h"
#include "gnss_g2.h"
#include "usart.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#define REQUIRE(x) do { if (!(x)) { fprintf(stderr, "GPS fail line %d (%s), net %u op %u tick %u state %s\n", \
    __LINE__, #x, (unsigned)g_net_state, (unsigned)g_net_op, (unsigned)tick, A3GPS_State()); exit(1); } } while (0)

USART_TypeDef host_uart4;
UART_HandleTypeDef huart4;
volatile uint32_t g_air_uart_init_status;
static uint8_t *rx;
static char tx[4096];
static uint32_t tick;
static unsigned power_on, power_off, enable_urc, deny_off, deny_on, no_sim;
HAL_StatusTypeDef USART1_Log(const char *s) { (void)s; return HAL_OK; }
uint32_t HAL_GetTick(void) { return tick; }
uint32_t HAL_UART_GetError(UART_HandleTypeDef *h) { return h->ErrorCode; }
HAL_StatusTypeDef HAL_UART_AbortTransmit(UART_HandleTypeDef *h)
{
    REQUIRE(h == &huart4);
    tx[0] = 0;
    return HAL_OK;
}
HAL_StatusTypeDef HAL_UART_Receive_IT(UART_HandleTypeDef *h,uint8_t *data,uint16_t size)
{
    REQUIRE(h == &huart4 && size == 1U && !rx);
    rx = data;
    h->RxState = HAL_UART_STATE_BUSY_RX;
    return HAL_OK;
}
HAL_StatusTypeDef HAL_UART_Transmit_IT(UART_HandleTypeDef *h,uint8_t *data,uint16_t size)
{
    REQUIRE(h == &huart4 && size && size < sizeof(tx) && !tx[0]);
    memcpy(tx,data,size);
    tx[size] = 0;
#ifdef R2_TLS_UART_TEST
    if (size<27U || memcmp(tx,"-----BEGIN CERTIFICATE-----",27U))
#endif
        tx[strcspn(tx,"\r\n")] = 0;
    return HAL_OK;
}

static void feed(const char *data)
{
    while (*data) {
        REQUIRE(rx);
        *rx = (uint8_t)*data++;
        rx = NULL;
        huart4.RxState = HAL_UART_STATE_READY;
        Air780_Mqtt_RxCpltCallback(&huart4);
    }
}
static void poll(void)
{
    ++tick;
    if (tx[0]) {
        const char *response = "OK\r\n";
        Air780_Mqtt_TxCpltCallback(&huart4);
        if (!strcmp(tx,"ATI")) response = "Air780EG\r\nOK\r\n";
        if (!strcmp(tx,"AT+CGMR")) response = "+CGMR: Air780EG_V1182_AT\r\nOK\r\n";
        if (!strcmp(tx,"AT+CFUN?")) response = "+CFUN: 1\r\nOK\r\n";
        if (!strcmp(tx,"AT+CPIN?")) response = no_sim ? "+CME ERROR: 10\r\n" : "+CPIN: READY\r\nOK\r\n";
        if (!strcmp(tx,"AT+CSQ")) response = "+CSQ: 21,99\r\nOK\r\n";
        if (!strcmp(tx,"AT+CEREG?")) response = "+CEREG: 0,1\r\nOK\r\n";
        if (!strcmp(tx,"AT+CGATT?")) response = "+CGATT: 1\r\nOK\r\n";
        if (!strcmp(tx,"AT+MQTTSTATU")) response = "+MQTTSTATU: 1\r\nOK\r\n";
        if (!strncmp(tx,"AT+MIPSTART=",12U)) response = "OK\r\nCONNECT OK\r\n";
        if (!strncmp(tx,"AT+MCONNECT=",12U)) response = "OK\r\nCONNACK OK\r\n";
        if (!strncmp(tx,"AT+MSUB=",8U)) response = "OK\r\nSUBACK\r\n";
        if (!strncmp(tx,"AT+MPUB=",8U)) response = "OK\r\nPUBACK\r\n";
        if (!strcmp(tx,"AT+CGNSPWR=1")) { ++power_on; if (deny_on) response = "ERROR\r\n"; }
        if (!strcmp(tx,"AT+CGNSURC=5")) ++enable_urc;
        if (!strcmp(tx,"AT+CGNSPWR=0")) { ++power_off; if (deny_off) response = "+CME ERROR: 3\r\n"; }
        if (!strcmp(tx,"AT+CGNSPWR?")) response = "+CGNSPWR: 1\r\nOK\r\n";
#ifdef R2_TLS_UART_TEST
        response=tls_response(tx,response);
#endif
        tx[0] = 0;
        feed(response);
    }
    Air780_Mqtt_Poll(tick);
}
static void run(unsigned n) { while (n--) poll(); }
static void observe(unsigned second, int valid)
{
    char s[128];
    snprintf(s,sizeof(s),"+UGNSINF: 1,%u,202612150000%02u.000,1.23,-2.43,10,0,0,3,,0.75,2.0,1.5,,15,8,0,,44,,\r\n",
        valid ? 1U : 0U,second);
    feed(s);
    poll();
}
static void receipt(const char *msg)
{
    char s[160], got[64];
    snprintf(s,sizeof(s),"+MSUB: \"ws/test/" CLOUD_ID_SUFFIX "/ack\",%u byte,%s\r\n",
             (unsigned)strlen(msg),msg);
    feed(s); poll();
    REQUIRE(Air780_Mqtt_TakeLocationAck(got,sizeof(got)));
    REQUIRE(A3GPS_Ack(got));
}
static void drain(unsigned id, unsigned n)
{
    unsigned i;
    for (i=1; i<=n+1U; ++i) {
        char s[64];
        const char *frame=A3GPS_Next(tick);
        REQUIRE(frame && strlen(frame)<=320U);
        if (i<=n)
            snprintf(s,sizeof(s),"sample_saved:" CLOUD_DEVICE_ID ":%08x-1:%u",id,i);
        else
            snprintf(s,sizeof(s),"saved:" CLOUD_DEVICE_ID ":%08x-1",id);
        puts(frame);
        if (id==1U && i==1U) {
            Air780_PublishResult pr;
            char original[321];
            memcpy(original,frame,strlen(frame)+1U);
            receipt(s); /* early forged success before the first send */
            REQUIRE(!strcmp(A3GPS_Next(tick),original));
            REQUIRE(Air780_Mqtt_Publish(frame,9)==HAL_OK);
            A3GPS_Sent(tick);
            run(1000);
            REQUIRE(Air780_Mqtt_TakePublishResult(&pr) && pr.outcome==AIR_RES_OK);
            REQUIRE(!A3GPS_Ack("S1_CAP:" CLOUD_DEVICE_ID ":40:320"));
            receipt("sample_saved:other:00000001-1:1");
            receipt("sample_saved:" CLOUD_DEVICE_ID ":00000001-1:2");
            receipt("saved:" CLOUD_DEVICE_ID ":00000001-1");
            REQUIRE(!A3GPS_Next(tick));
            run(9000);
            REQUIRE(!strcmp(A3GPS_Next(tick),original));
        }
        A3GPS_Sent(tick);
        receipt(s); receipt(s);
    }
}
int main(void)
{
    int32_t lat=0,lon=0;
    unsigned i;
    char golden[321];
    tick=0xffff0000U;
    huart4.Instance=UART4;huart4.RxState=HAL_UART_STATE_READY;
    Air780_Mqtt_Init();
    run(15000);
    REQUIRE(Air780_Mqtt_IsOnline() && !power_on && !A3GPS_Busy());
    REQUIRE(!A3GPS_Task() && !A3GPS_Pending() && !A3GPS_Next(tick) && !A3GPS_Fix(&lat,&lon));
    REQUIRE(A3GPS_Request(0,tick)<0);
    REQUIRE(A3GPS_Request(1,tick)==1);
    REQUIRE(A3GPS_Request(1,tick)==2);
    REQUIRE(A3GPS_Request(2,tick)==0);
    run(500);
    REQUIRE(power_on==1 && enable_urc==1 && A3GPS_Busy());
    for (i=0;i<12U;++i) {
        observe(i,1);
        run(9999);
        if (i==0) {
            REQUIRE(!A3GPS_Next(tick));
            poll();
            REQUIRE(G2_SamplePayload("00000001",1,golden,sizeof(golden)));
            REQUIRE(!strcmp(golden,A3GPS_Next(tick)));
        }
    }
    run(600);
    REQUIRE(A3GPS_Result()==1 && power_off==1 && !A3GPS_Busy() && A3GPS_Pending()==1);
    REQUIRE(A3GPS_Fix(&lat,&lon) && lat==1230000 && lon==-2430000);
    REQUIRE(A3GPS_Request(1,tick)==2);
    /* Keep the previous job unacknowledged until after a new acquisition. */
    REQUIRE(A3GPS_Request(2,tick)==1);
    run(700);
    observe(1,1); /* stale UTC from an earlier task */
    REQUIRE(!strcmp(A3GPS_State(),"SEARCH"));
    observe(12,1);
    run(120600);
    REQUIRE(A3GPS_Result()==-1 && !strcmp(A3GPS_State(),"NO FIX"));
    REQUIRE(A3GPS_Fix(&lat,&lon) && lat==1230000 && lon==-2430000);
    REQUIRE(power_on==2 && power_off==2 && A3GPS_Pending()==2);
    drain(1,12);
    drain(2,12);
    REQUIRE(!A3GPS_Next(tick) && !A3GPS_Pending());

    /* Loss of packet data does not preclude powering GNSS at the next
     * identity check. No valid fix within the deadline produces no_fix. */
    no_sim=1; feed("CLOSED\r\n"); poll();
    REQUIRE(!Air780_Mqtt_IsOnline());
    REQUIRE(A3GPS_Request(3,tick)==1);
    run(20000);
    REQUIRE(!Air780_Mqtt_IsOnline() && power_on==3 && enable_urc==3);
    run(580010);
    REQUIRE(A3GPS_Result()==-1 && !strcmp(A3GPS_State(),"TIMEOUT"));
    no_sim=0;
    run(60000);
    REQUIRE(Air780_Mqtt_IsOnline() && !A3GPS_Busy());
    drain(3,0);
    REQUIRE(A3GPS_Fix(&lat,&lon) && lat==1230000 && lon==-2430000);

    /* Command failures must be bounded and cannot erase the last fix. */
    deny_on=1; deny_off=1;
    REQUIRE(A3GPS_Request(4,tick)==1);
    run(35000);
    REQUIRE(A3GPS_OffAlarm() && A3GPS_Result()==-1 && !A3GPS_Busy());
    REQUIRE(A3GPS_Fix(&lat,&lon) && lat==1230000 && lon==-2430000);
    drain(4,0);
    deny_off=0;
    for (i=5;i<=8;i++) {
        REQUIRE(A3GPS_Request(i,tick)==1);
        run(1000);
    }
    REQUIRE(A3GPS_Pending()==4 && A3GPS_Request(9,tick)==0 && A3GPS_Request(6,tick)==2);
    for (i=5;i<=8;i++) drain(i,0);
    REQUIRE(!A3GPS_Pending() && !A3GPS_Busy() && A3GPS_Task()==8);
    g_air_uart_init_status=HAL_ERROR;
    REQUIRE(A3GPS_Request(9,tick)<0 && !strcmp(A3GPS_State(),"NO UART"));
    return 0;
}

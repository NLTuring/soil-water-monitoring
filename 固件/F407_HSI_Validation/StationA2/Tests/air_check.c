/* Exercise the real MQTT parser, IRQ callbacks and A2 adapter without
 * contacting any service. The forced R8 host HAL selects test identities. */
#ifndef R8_HAL_HOST_STUB_H
#error Build using air_check.cmd and the R8 HAL host stub.
#endif
#include "app_config.h"
#include "a2_air.h"
#include "air780_mqtt.h"
#include "usart.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define REQUIRE(x) do { if (!(x)) { fprintf(stderr, "A2 air failed at line %d, net=%u, op=%u\n", \
    __LINE__, (unsigned)g_net_state, (unsigned)g_net_op); exit(1); } } while (0)
#define ACK "ws/test/" CLOUD_ID_SUFFIX "/ack"
#define CAP "S1_CAP:" CLOUD_DEVICE_ID ":40:320"
#define QUERY "{\"v\":1,\"device_id\":\"" CLOUD_DEVICE_ID "\",\"type\":\"soil_cap\"}"

USART_TypeDef host_uart4;
static uint8_t *rx;
static char tx[1200];
static uint32_t tick;
static unsigned downs, acks, pubs;
void HAL_UART_RxCpltCallback(UART_HandleTypeDef *h);
void HAL_UART_TxCpltCallback(UART_HandleTypeDef *h);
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
        HAL_UART_RxCpltCallback(&huart4);
    }
}

static void message(const char *topic, const char *payload)
{
    char line[240];
    snprintf(line,sizeof(line),"+MSUB: \"%s\",%u byte,%s\r\n",
             topic,(unsigned)strlen(payload),payload);
    feed(line);
}

static void poll(void)
{
    ++tick;
    if (tx[0]) {
        const char *response = "OK\r\n";
        HAL_UART_TxCpltCallback(&huart4);
        REQUIRE(strstr(tx,"CGNS") == NULL);
        if (!strcmp(tx,"ATI")) response = "Air780EG\r\nOK\r\n";
        if (!strcmp(tx,"AT+CGMR")) response = "+CGMR: Air780EG_V1182_AT\r\nOK\r\n";
        if (!strcmp(tx,"AT+CFUN?")) response = "+CFUN: 1\r\nOK\r\n";
        if (!strcmp(tx,"AT+CPIN?")) response = "+CPIN: READY\r\nOK\r\n";
        if (!strcmp(tx,"AT+CSQ")) response = "+CSQ: 21,99\r\nOK\r\n";
        if (!strcmp(tx,"AT+CEREG?")) response = "+CEREG: 0,1\r\nOK\r\n";
        if (!strcmp(tx,"AT+CGATT?")) response = "+CGATT: 1\r\nOK\r\n";
        if (!strncmp(tx,"AT+MIPSTART=",12U)) response = "OK\r\nCONNECT OK\r\n";
        if (!strncmp(tx,"AT+MCONNECT=",12U)) response = "OK\r\nCONNACK OK\r\n";
        if (!strncmp(tx,"AT+MSUB=",8U)) {
            REQUIRE(!A2Air_Session() && !A2Air_Send(QUERY));
            if (!strcmp(tx,"AT+MSUB=\"" CLOUD_TOPIC_DOWN "\",1")) {
                REQUIRE(downs == acks);
                ++downs;
            } else {
                REQUIRE(!strcmp(tx,"AT+MSUB=\"" ACK "\",1") && downs == acks+1U);
                ++acks;
                message(ACK,CAP); /* stale receipt before subscription */
            }
            response = "OK\r\nSUBACK\r\n";
        }
        if (!strncmp(tx,"AT+MPUB=",8U)) {
            REQUIRE(A2Air_Session() == acks && strstr(tx,"soil_cap"));
            ++pubs;
            response = "OK\r\nPUBACK\r\n";
        }
        tx[0] = 0;
        feed(response);
    }
    A2Air_Poll(tick);
}

static void wait_online(unsigned target)
{
    unsigned i;
    char data[64];
    for (i=0;i<30000U && !A2Air_Session();++i) poll();
    REQUIRE(A2Air_Session() == target && acks == target && downs == target);
    REQUIRE(!A2Air_Read(data) && !A2Air_Result());
    REQUIRE(!strcmp(A2Air_State(),"ONLINE"));
}

int main(void)
{
    char data[64];
    unsigned i;
    int result=0;
    tick = 0xFFFFF000U; /* roll through zero during boot */
    REQUIRE(A2Air_Init() && !strcmp(A2Air_Device(), CLOUD_DEVICE_ID));
    wait_online(1U);
    REQUIRE(A2Air_Send("") == -1 && A2Air_Send(QUERY) == 1);
    REQUIRE(A2Air_Send(QUERY) == 0);
    for (i=0;i<1000U && !result;++i) { poll(); result = A2Air_Result(); }
    REQUIRE(result == 1 && pubs == 1U && !A2Air_Read(data)); /* PUBACK != S1 */
    message(CLOUD_TOPIC_DOWN, CAP);
    message("ws/test/another/ack", CAP);
    message(ACK,"0123456789012345678901234567890123456789012345678901234567890123");
    poll();
    REQUIRE(!A2Air_Read(data));
    message(ACK,CAP);
    poll();
    REQUIRE(A2Air_Read(data) == 1 && !strcmp(data,CAP) && !A2Air_Read(data));
    REQUIRE(A2Air_Send(QUERY) == 1);
    message(ACK,CAP);
    feed("CLOSED\r\n");
    poll();
    REQUIRE(!A2Air_Session() && !A2Air_Send(QUERY) && !A2Air_Read(data));
    wait_online(2U);
    REQUIRE(A2Air_Send(QUERY) == 1);
    result = 0;
    for (i=0;i<1000U && !result;++i) { poll(); result = A2Air_Result(); }
    REQUIRE(result == 1 && pubs == 2U);
    puts("A2 Air PASS: two subscriptions per session, UART RX/TX, ACK topic/size, PUBACK separation, stale queue purge, reconnect, tick wrap, no GNSS");
    return 0;
}

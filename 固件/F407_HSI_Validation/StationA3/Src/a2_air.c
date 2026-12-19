/* UART4 is the only Air transport. GNSS and S1 consume the same /ack
 * queue through the application arbiter, never through separate readers. */
#include "a3_link.h"
#include "a3_schedule.h"
#include "a2_air.h"
#include "air780_mqtt.h"
#include "app_config.h"
#include "gnss_g2.h"
#include "usart.h"
#include "usart1_test.h"

#if !CLOUD_G2_ENABLED || APP_AIR_MODE != APP_AIR_MODE_R8_CLOUD
#error Station A3 requires the MQTT driver with the station acknowledgement topic.
#endif
#if AIR780_MQTT_DOWNLINK_MAX != 64U || AIR780_MQTT_PAYLOAD_MAX != 320U
#error Check the A2 wire limits against the Air driver.
#endif

UART_HandleTypeDef huart4;
volatile uint32_t g_air_uart_init_status = HAL_ERROR;
static uint32_t session;

#ifndef R8_HAL_HOST_STUB_H
static HAL_StatusTypeDef init_uart(void)
{
    GPIO_InitTypeDef pins = {0};
    __HAL_RCC_GPIOA_CLK_ENABLE();
    __HAL_RCC_UART4_CLK_ENABLE();
    pins.Pin = GPIO_PIN_0 | GPIO_PIN_1;
    pins.Mode = GPIO_MODE_AF_PP;
    pins.Pull = GPIO_PULLUP;
    pins.Speed = GPIO_SPEED_FREQ_VERY_HIGH;
    pins.Alternate = GPIO_AF8_UART4;
    HAL_GPIO_Init(GPIOA, &pins);
    huart4.Instance = UART4;
    huart4.Init.BaudRate = 115200U;
    huart4.Init.WordLength = UART_WORDLENGTH_8B;
    huart4.Init.StopBits = UART_STOPBITS_1;
    huart4.Init.Parity = UART_PARITY_NONE;
    huart4.Init.Mode = UART_MODE_TX_RX;
    huart4.Init.HwFlowCtl = UART_HWCONTROL_NONE;
    huart4.Init.OverSampling = UART_OVERSAMPLING_16;
    if (HAL_UART_Init(&huart4) != HAL_OK) return HAL_ERROR;
    HAL_NVIC_SetPriority(UART4_IRQn, 5U, 0U);
    HAL_NVIC_EnableIRQ(UART4_IRQn);
    return HAL_OK;
}

void UART4_IRQHandler(void) { HAL_UART_IRQHandler(&huart4); }
#else
static HAL_StatusTypeDef init_uart(void)
{
    huart4.Instance = UART4;
    huart4.RxState = HAL_UART_STATE_READY;
    return HAL_OK;
}
#endif

void HAL_UART_RxCpltCallback(UART_HandleTypeDef *h)
{
    if (h == &huart4) Air780_Mqtt_RxCpltCallback(h);
}
void HAL_UART_TxCpltCallback(UART_HandleTypeDef *h)
{
    if (h == &huart4) Air780_Mqtt_TxCpltCallback(h);
}
void HAL_UART_ErrorCallback(UART_HandleTypeDef *h)
{
    if (h == &huart4) Air780_Mqtt_ErrorCallback(h);
}

/* Do not expose modem identity or AT data on the camera pins or in RAM logs. */
volatile uint32_t g_a3_air_events;
HAL_StatusTypeDef USART1_Log(const char *text)
{
    if (!text) return HAL_ERROR;
    ++g_a3_air_events;
    return HAL_OK;
}

int A3Air_Down(char text[64])
{
    return session && Air780_Mqtt_TakeDownlink(text, AIR780_MQTT_DOWNLINK_MAX);
}

int A2Air_Init(void)
{
    session = 0U;
    g_air_uart_init_status = (uint32_t)init_uart();
    if (g_air_uart_init_status != HAL_OK) return 0;
    Air780_Mqtt_Init();
    return 1;
}

void A2Air_Poll(uint32_t now)
{
    char discard[AIR780_MQTT_DOWNLINK_MAX];
    Air780_PublishResult old;
    uint32_t current;
    if (g_air_uart_init_status != HAL_OK) return;
    Air780_Mqtt_Poll(now);
    current = Air780_Mqtt_IsOnline() ? g_net_sessions : 0U;
    if (current != session || !current) {
        /* No valid S1 reply can precede this session's first request.
         * Do not leak queued capabilities, ACKs or PUBACKs across sessions. */
        while (Air780_Mqtt_TakeDownlink(discard, sizeof(discard))) {}
        while (Air780_Mqtt_TakeLocationAck(discard, sizeof(discard))) {}
        (void)Air780_Mqtt_TakePublishResult(&old);
        session = current;
    }
}

void A3Air_Errors(uint32_t *overflow, uint32_t *uart_errors)
{
    *overflow = g_net_rx_overflow;
    *uart_errors = g_net_uart_errors;
}

uint32_t A2Air_Session(void) { return session; }
const char *A2Air_Device(void) { return CLOUD_DEVICE_ID; }

int A2Air_Send(const char *payload)
{
    HAL_StatusTypeDef status;
    if (!session) return 0;
    status = Air780_Mqtt_Publish(payload, session);
    return status == HAL_OK ? 1 : status == HAL_BUSY ? 0 : -1;
}

int A2Air_Result(void)
{
    Air780_PublishResult result;
    if (!session || !Air780_Mqtt_TakePublishResult(&result)) return 0;
    return result.token == session && result.outcome == AIR_RES_OK ? 1 : -1;
}

int A2Air_Read(char out[64])
{
    return session && Air780_Mqtt_TakeLocationAck(out, AIR780_MQTT_DOWNLINK_MAX);
}

const char *A2Air_State(void)
{
    if (g_air_uart_init_status != HAL_OK) return "UART ERR";
    if (session) return "ONLINE";
    if (g_net_sim_state == 2U) return "NO SIM";
    if (g_net_sim_state == 3U) return "SIM LOCK";
    switch (g_net_state) {
    case 0U: return "BOOT";
    case 1U: return "CONNECT";
    case 2U: return "SUB WAIT";
    case 3U: return "BACKOFF";
    default: return "WAIT RDY";
    }
}

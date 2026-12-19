#include "hal_host_stub.h"
#include "rs485_probe_test.h"
#include "usart.h"
#include "usart1_test.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <limits.h>

GPIO_TypeDef host_gpiod;
USART_TypeDef host_usart1, host_usart2;
UART_HandleTypeDef huart1 = { USART1, HAL_UART_STATE_READY, 0U };
UART_HandleTypeDef huart2 = { USART2, HAL_UART_STATE_READY, 0U };
volatile uint32_t g_rs485_uart_init_status = HAL_OK;

static uint32_t tick_ms, init_tick, tx_return_tick;
static uint32_t transmit_count, receive_arm_count, de_high_count, de_low_count;
static GPIO_PinState de_state;
static uint8_t *receive_destination;
static HAL_StatusTypeDef transmit_result = HAL_OK;
static HAL_StatusTypeDef next_arm_result = HAL_OK;
static uint8_t transmit_data[8];
static uint16_t transmit_size;
static int echo_during_tx, inject_at_receive_switch;
static char logs[32768];
static size_t log_length;
static const char *case_name;
static const uint8_t request[8] = { 1U, 3U, 0U, 0U, 0U, 4U, 0x44U, 9U };
static const uint8_t manual_response[13] = {
    1U, 3U, 8U, 2U, 0x92U, 0xffU, 0x9bU, 3U, 0xe8U, 0U, 0x38U, 0x57U, 0xb6U
};

static void check(int condition, const char *expression, unsigned int line)
{
    if (!condition) {
        fprintf(stderr, "FAIL %s:%u: %s\n", case_name, line, expression);
        fprintf(stderr, "tick=%lu tx=%lu sample=%lu error=%lu valid=%lu status=%lu\n%s\n",
            (unsigned long)tick_ms, (unsigned long)transmit_count,
            (unsigned long)g_rs485_sample_count, (unsigned long)g_rs485_error_count,
            (unsigned long)g_rs485_valid, (unsigned long)g_rs485_last_status, logs);
        exit(1);
    }
}
#define CHECK(expr) check((expr) != 0, #expr, __LINE__)

uint32_t HAL_GetTick(void) { return tick_ms; }
void HAL_Delay(uint32_t delay_ms) { tick_ms += delay_ms; }
uint32_t HAL_UART_GetError(UART_HandleTypeDef *uart) { return uart->ErrorCode; }

static void inject_byte(uint8_t byte)
{
    CHECK(receive_destination != NULL);
    CHECK(huart2.RxState == HAL_UART_STATE_BUSY_RX);
    *receive_destination = byte;
    huart2.RxState = HAL_UART_STATE_READY;
    RS485_Probe_RxCpltCallback(&huart2);
}

void HAL_GPIO_WritePin(GPIO_TypeDef *port, uint16_t pin, GPIO_PinState state)
{
    CHECK(port == GPIOD && pin == GPIO_PIN_4);
    if (state == GPIO_PIN_SET) { ++de_high_count; }
    else { ++de_low_count; }
    de_state = state;
    if (state == GPIO_PIN_RESET && inject_at_receive_switch && transmit_count != 0U) {
        inject_at_receive_switch = 0;
        inject_byte(manual_response[0]);
    }
}

HAL_StatusTypeDef HAL_UART_Receive_IT(UART_HandleTypeDef *uart, uint8_t *data, uint16_t size)
{
    HAL_StatusTypeDef result = next_arm_result;
    CHECK(uart == &huart2 && size == 1U);
    CHECK(uart->RxState == HAL_UART_STATE_READY);
    ++receive_arm_count;
    next_arm_result = HAL_OK;
    if (result == HAL_OK) {
        receive_destination = data;
        uart->RxState = HAL_UART_STATE_BUSY_RX;
        uart->ErrorCode = HAL_UART_ERROR_NONE;
    }
    return result;
}

HAL_StatusTypeDef HAL_UART_Transmit(UART_HandleTypeDef *uart, uint8_t *data,
    uint16_t size, uint32_t timeout_ms)
{
    size_t index;
    CHECK(uart == &huart2 && size == sizeof(request));
    CHECK(timeout_ms > 0U && timeout_ms <= 100U);
    CHECK(de_state == GPIO_PIN_SET);
    CHECK(uart->RxState == HAL_UART_STATE_BUSY_RX);
    CHECK(memcmp(data, request, sizeof(request)) == 0);
    ++transmit_count;
    transmit_size = size;
    memcpy(transmit_data, data, sizeof(transmit_data));
    if (echo_during_tx) {
        for (index = 0U; index < sizeof(request); ++index) { inject_byte(request[index]); }
    }
    tick_ms += (transmit_result == HAL_OK) ? 17U : timeout_ms;
    tx_return_tick = tick_ms;
    return transmit_result;
}

HAL_StatusTypeDef USART1_Log(const char *text)
{
    size_t length = strlen(text);
    CHECK(log_length + length < sizeof(logs));
    memcpy(logs + log_length, text, length + 1U);
    log_length += length;
    return HAL_OK;
}

static uint16_t crc16(const uint8_t *data, size_t length)
{
    uint16_t crc = 0xffffU;
    size_t index;
    unsigned int bit;
    for (index = 0U; index < length; ++index) {
        crc = (uint16_t)(crc ^ data[index]);
        for (bit = 0U; bit < 8U; ++bit) {
            crc = (uint16_t)((crc & 1U) ? (crc >> 1U) ^ 0xa001U : crc >> 1U);
        }
    }
    return crc;
}

static void add_crc(uint8_t *data, size_t payload_length)
{
    uint16_t crc = crc16(data, payload_length);
    data[payload_length] = (uint8_t)crc;
    data[payload_length + 1U] = (uint8_t)(crc >> 8U);
}

static void poll_at(uint32_t tick)
{
    tick_ms = tick;
    RS485_Probe_Poll(tick_ms);
}

static void init_at(uint32_t tick)
{
    tick_ms = tick;
    init_tick = tick;
    RS485_Probe_Init();
}

static void start_request(void)
{
    init_at(100U);
    poll_at(init_tick + 3000U);
    CHECK(transmit_count == 1U);
    CHECK(de_state == GPIO_PIN_RESET);
    CHECK(g_rs485_valid == 0U);
}

static void inject_frame(const uint8_t *data, size_t size)
{
    size_t index;
    for (index = 0U; index < size; ++index) {
        tick_ms += 2U;
        inject_byte(data[index]);
    }
}

static void complete_frame(const uint8_t *data, size_t size)
{
    inject_frame(data, size);
    poll_at(tick_ms + 12U);
}

static void expect_failure(void)
{
    CHECK(g_rs485_valid == 0U);
    CHECK(g_rs485_sample_count == 0U);
    CHECK(g_rs485_error_count == 1U);
    CHECK(strstr(logs, "FAIL") != NULL);
    CHECK(de_state == GPIO_PIN_RESET);
}

static void expect_manual_success(void)
{
    CHECK(g_rs485_valid == 1U);
    CHECK(g_rs485_sample_count == 1U);
    CHECK(g_rs485_error_count == 0U);
    CHECK(g_rs485_water_x10 == 658U);
    CHECK(g_rs485_temperature_x10 == -101);
    CHECK(g_rs485_ec_uScm == 1000U);
    CHECK(g_rs485_ph_x10 == 56U);
    CHECK(strstr(logs, "65.8") != NULL);
    CHECK(strstr(logs, "-10.1") != NULL);
    CHECK(strstr(logs, "5.6") != NULL);
    CHECK(de_state == GPIO_PIN_RESET);
}

int main(int argc, char **argv)
{
    uint8_t frame[160];
    size_t index;
    uint32_t before;
    CHECK(argc == 2);
    case_name = argv[1];
    memcpy(frame, manual_response, sizeof(manual_response));
    if (strcmp(case_name, "startup_and_request") == 0) {
        init_at(100U);
        CHECK(g_rs485_ready == 1U);
        CHECK(de_state == GPIO_PIN_RESET);
        CHECK(receive_arm_count == 1U);
        poll_at(init_tick + 2999U);
        CHECK(transmit_count == 0U);
        poll_at(init_tick + 3000U);
        CHECK(transmit_count == 1U && g_rs485_request_count == 1U);
        CHECK(transmit_size == sizeof(request));
        CHECK(memcmp(transmit_data, request, sizeof(request)) == 0);
        CHECK(de_high_count == 1U && de_low_count >= 2U);
    } else if (strcmp(case_name, "manual_response_crc_and_values") == 0) {
        CHECK(crc16(manual_response, 11U) == 0xb657U);
        CHECK(crc16(request, 6U) == 0x0944U);
        start_request();
        complete_frame(frame, 13U);
        expect_manual_success();
    } else if (strcmp(case_name, "negative_tenth") == 0) {
        frame[5] = 0xffU; frame[6] = 0xffU; add_crc(frame, 11U);
        start_request(); complete_frame(frame, 13U);
        CHECK(g_rs485_valid == 1U && g_rs485_temperature_x10 == -1);
        CHECK(strstr(logs, "-0.1") != NULL);
    } else if (strcmp(case_name, "signed_minimum") == 0) {
        frame[5] = 0x80U; frame[6] = 0U; add_crc(frame, 11U);
        start_request(); complete_frame(frame, 13U);
        CHECK(g_rs485_valid == 1U && g_rs485_temperature_x10 == -32768);
        CHECK(strstr(logs, "-3276.8") != NULL);
    } else if (strcmp(case_name, "zero_values_are_valid") == 0) {
        memset(frame + 3U, 0, 8U); add_crc(frame, 11U);
        start_request(); complete_frame(frame, 13U);
        CHECK(g_rs485_valid == 1U && g_rs485_sample_count == 1U);
        CHECK(g_rs485_water_x10 == 0U && g_rs485_temperature_x10 == 0);
        CHECK(g_rs485_ec_uScm == 0U && g_rs485_ph_x10 == 0U);
    } else if (strcmp(case_name, "bad_crc") == 0) {
        frame[12] ^= 1U;
        start_request(); complete_frame(frame, 13U); expect_failure();
        CHECK(g_rs485_crc_error_count == 1U);
        CHECK(strstr(logs, "CRC") != NULL);
        CHECK(strstr(logs, "02 92 FF 9B") != NULL);
    } else if (strcmp(case_name, "wrong_address") == 0) {
        frame[0] = 2U; add_crc(frame, 11U);
        start_request(); complete_frame(frame, 13U); expect_failure();
        CHECK(strstr(logs, "ADDR") != NULL);
    } else if (strcmp(case_name, "wrong_function") == 0) {
        frame[1] = 4U; add_crc(frame, 11U);
        start_request(); complete_frame(frame, 13U); expect_failure();
        CHECK(strstr(logs, "FUNC") != NULL);
    } else if (strcmp(case_name, "wrong_byte_count") == 0) {
        frame[2] = 6U; add_crc(frame, 11U);
        start_request(); complete_frame(frame, 13U); expect_failure();
        CHECK(strstr(logs, "LEN") != NULL);
    } else if (strcmp(case_name, "truncated_frame") == 0) {
        start_request(); complete_frame(frame, 12U); expect_failure();
        CHECK(strstr(logs, "LEN") != NULL || strstr(logs, "CRC") != NULL);
    } else if (strcmp(case_name, "extra_byte") == 0) {
        frame[11] = 0U; add_crc(frame, 12U);
        start_request(); complete_frame(frame, 14U); expect_failure();
        CHECK(strstr(logs, "LEN") != NULL);
    } else if (strcmp(case_name, "modbus_exception") == 0) {
        frame[0] = 1U; frame[1] = 0x83U; frame[2] = 2U; add_crc(frame, 3U);
        start_request(); complete_frame(frame, 5U); expect_failure();
        CHECK(g_rs485_exception_count == 1U && g_rs485_last_exception == 2U);
        CHECK(strstr(logs, "EXCEPTION") != NULL);
    } else if (strcmp(case_name, "bad_exception_crc") == 0) {
        frame[0] = 1U; frame[1] = 0x83U; frame[2] = 2U; add_crc(frame, 3U);
        frame[4] ^= 1U;
        start_request(); complete_frame(frame, 5U); expect_failure();
        CHECK(g_rs485_exception_count == 0U && g_rs485_crc_error_count == 1U);
    } else if (strcmp(case_name, "timeout_and_retry") == 0) {
        start_request();
        poll_at(tx_return_tick + 499U);
        CHECK(g_rs485_error_count == 0U);
        poll_at(tx_return_tick + 500U); expect_failure();
        CHECK(g_rs485_timeout_count == 1U);
        poll_at(init_tick + 4900U); CHECK(transmit_count == 1U);
        poll_at(init_tick + 5300U); CHECK(transmit_count == 2U);
        complete_frame(frame, 13U);
        CHECK(g_rs485_valid == 1U && g_rs485_sample_count == 1U);
    } else if (strcmp(case_name, "twelve_ms_frame_gap") == 0) {
        start_request(); inject_frame(frame, 13U);
        before = tick_ms;
        poll_at(before + 11U); CHECK(g_rs485_sample_count == 0U);
        poll_at(before + 12U); expect_manual_success();
    } else if (strcmp(case_name, "poll_tick_behind_irq") == 0) {
        start_request(); before = tick_ms;
        tick_ms += 1U; inject_byte(frame[0]);
        RS485_Probe_Poll(before);
        CHECK(g_rs485_error_count == 0U && g_rs485_sample_count == 0U);
        complete_frame(frame + 1U, 12U); expect_manual_success();
    } else if (strcmp(case_name, "late_response_rejected") == 0) {
        start_request(); tick_ms = tx_return_tick + 501U;
        complete_frame(frame, 13U); expect_failure();
        CHECK(g_rs485_timeout_count == 1U);
    } else if (strcmp(case_name, "idle_noise_discarded") == 0) {
        init_at(100U); inject_frame(frame, 13U);
        poll_at(init_tick + 1000U); CHECK(g_rs485_sample_count == 0U);
        poll_at(init_tick + 3000U); CHECK(transmit_count == 1U);
        complete_frame(frame, 13U); expect_manual_success();
    } else if (strcmp(case_name, "local_echo_ignored") == 0) {
        echo_during_tx = 1;
        start_request(); complete_frame(frame, 13U); expect_manual_success();
        CHECK(g_rs485_echo_discard_count == 8U);
    } else if (strcmp(case_name, "immediate_first_byte") == 0) {
        inject_at_receive_switch = 1;
        start_request(); complete_frame(frame + 1U, 12U); expect_manual_success();
    } else if (strcmp(case_name, "tx_timeout_releases_direction") == 0 ||
               strcmp(case_name, "tx_error_releases_direction") == 0) {
        transmit_result = (strcmp(case_name, "tx_timeout_releases_direction") == 0) ? HAL_TIMEOUT : HAL_ERROR;
        start_request(); expect_failure();
        CHECK(transmit_count == 1U && de_state == GPIO_PIN_RESET);
        CHECK(strstr(logs, "UART") != NULL || strstr(logs, "TX") != NULL);
    } else if (strcmp(case_name, "uart_receive_error") == 0) {
        start_request(); before = receive_arm_count;
        huart2.RxState = HAL_UART_STATE_READY;
        huart2.ErrorCode = HAL_UART_ERROR_ORE;
        RS485_Probe_ErrorCallback(&huart2);
        CHECK(receive_arm_count > before);
        RS485_Probe_Poll(tick_ms); expect_failure();
        CHECK(g_rs485_uart_error_count == 1U && g_rs485_last_uart_error == HAL_UART_ERROR_ORE);
    } else if (strcmp(case_name, "rx_callback_defers_hal_error_rearm") == 0) {
        start_request(); before = receive_arm_count;
        huart2.RxState = HAL_UART_STATE_READY;
        huart2.ErrorCode = HAL_UART_ERROR_ORE;
        *receive_destination = frame[0];
        RS485_Probe_RxCpltCallback(&huart2);
        CHECK(receive_arm_count == before);
        RS485_Probe_ErrorCallback(&huart2);
        CHECK(receive_arm_count == before + 1U);
        RS485_Probe_Poll(tick_ms); expect_failure();
    } else if (strcmp(case_name, "receive_rearm_failure") == 0) {
        start_request(); next_arm_result = HAL_BUSY;
        inject_byte(frame[0]);
        CHECK(g_rs485_rx_rearm_fail == 1U);
        RS485_Probe_Poll(tick_ms); expect_failure();
        poll_at(init_tick + 5300U);
        CHECK(transmit_count == 2U);
        CHECK(huart2.RxState == HAL_UART_STATE_BUSY_RX);
        complete_frame(frame, 13U);
        CHECK(g_rs485_valid == 1U && g_rs485_sample_count == 1U);
    } else if (strcmp(case_name, "rx_ring_overflow") == 0) {
        start_request();
        for (index = 0U; index < 150U; ++index) { inject_byte(0x55U); }
        RS485_Probe_Poll(tick_ms); expect_failure();
        CHECK(g_rs485_rx_overflow > 0U);
    } else if (strcmp(case_name, "oversize_frame") == 0) {
        memset(frame, 0x55, 80U);
        start_request(); complete_frame(frame, 80U); expect_failure();
        CHECK(strstr(logs, "overflow") != NULL || strstr(logs, "LEN") != NULL);
    } else if (strcmp(case_name, "failed_sample_keeps_last_values_invalid") == 0) {
        start_request(); complete_frame(frame, 13U); expect_manual_success();
        poll_at(init_tick + 5300U);
        CHECK(transmit_count == 2U && g_rs485_valid == 0U);
        frame[3] = 0U;
        complete_frame(frame, 13U);
        CHECK(g_rs485_sample_count == 1U && g_rs485_valid == 0U);
        CHECK(g_rs485_error_count == 1U && g_rs485_crc_error_count == 1U);
        CHECK(g_rs485_water_x10 == 658U && g_rs485_temperature_x10 == -101);
    } else if (strcmp(case_name, "tick_wrap") == 0) {
        init_at(UINT32_MAX - 2000U);
        poll_at(init_tick + 2999U); CHECK(transmit_count == 0U);
        poll_at(init_tick + 3000U); CHECK(transmit_count == 1U);
        complete_frame(frame, 13U); expect_manual_success();
    } else if (strcmp(case_name, "uart_init_failure") == 0) {
        g_rs485_uart_init_status = HAL_ERROR;
        init_at(100U); poll_at(10000U);
        CHECK(g_rs485_ready == 0U && transmit_count == 0U);
        CHECK(de_state == GPIO_PIN_RESET);
    } else if (strcmp(case_name, "other_uart_callbacks_ignored") == 0) {
        init_at(100U); before = receive_arm_count;
        RS485_Probe_RxCpltCallback(&huart1);
        RS485_Probe_ErrorCallback(&huart1);
        CHECK(receive_arm_count == before && g_rs485_uart_error_count == 0U);
        CHECK(g_rs485_rx_count == 0U);
    } else {
        CHECK(0);
    }
    printf("PASS %s\n", case_name);
    return 0;
}

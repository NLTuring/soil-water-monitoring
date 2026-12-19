/* CN1 supplies the auto-start Air780EG. UART4 belongs to the modem only. */
#include "power_test.h"
#include "stm32f4xx_hal.h"
#include <string.h>

typedef enum { PROBE, KEEP_AWAKE, READ_RF, ENABLE_RF, READ_NET } Command;
static const char *const commands[] = {
    "AT\r\n", "AT+CSCLK=0\r\n", "AT+CFUN?\r\n", "AT+CFUN=1\r\n", "AT+CEREG?\r\n"
};
static Command command;
static AirState state;
static uint32_t due;
static int waiting, response;

/* Buffer incoming bytes while the LCD or I2C bus is busy. Discard damaged
 * lines, especially errors during the modem's power-on messages. */
#define RX_SIZE 512U
#define RX_ERRORS (USART_SR_ORE | USART_SR_FE | USART_SR_NE | USART_SR_PE)
static volatile uint8_t rx[RX_SIZE];
static volatile unsigned head, tail, rx_errors;

void UART4_IRQHandler(void)
{
    uint32_t sr = UART4->SR;
    if (sr & (USART_SR_RXNE | RX_ERRORS)) {
        uint8_t byte = (uint8_t)UART4->DR;
        unsigned next = (head + 1U) % RX_SIZE;
        if ((sr & RX_ERRORS) || next == tail) {
            rx_errors++;
        } else {
            rx[head] = byte;
            head = next;
        }
    }
}

void Air_Init(void)
{
    GPIO_InitTypeDef pin = {0};
    __HAL_RCC_GPIOA_CLK_ENABLE();
    __HAL_RCC_UART4_CLK_ENABLE();
    pin.Pin = GPIO_PIN_0 | GPIO_PIN_1;
    pin.Mode = GPIO_MODE_AF_PP;
    pin.Speed = GPIO_SPEED_FREQ_HIGH;
    pin.Pull = GPIO_PULLUP;
    pin.Alternate = GPIO_AF8_UART4;
    HAL_GPIO_Init(GPIOA, &pin);
    UART4->BRR = (HAL_RCC_GetPCLK1Freq() + 57600U) / 115200U;
    UART4->CR1 = USART_CR1_UE | USART_CR1_TE | USART_CR1_RE | USART_CR1_RXNEIE;
    HAL_NVIC_SetPriority(UART4_IRQn, 4U, 0U);
    HAL_NVIC_EnableIRQ(UART4_IRQn);
    due = HAL_GetTick();
}

static void schedule(Command next, uint32_t delay_ms)
{
    waiting = 0;
    command = next;
    due = HAL_GetTick() + delay_ms;
}

static void retry(AirState reason)
{
    state = reason;
    schedule(PROBE, 1500U);
}

static int single_digit(const char *field)
{
    while (*field == ' ') ++field;
    if (*field < '0' || *field > '9') return -1;
    if (field[1] != '\0' && field[1] != ',') return -1;
    return *field - '0';
}

static void receive_line(const char *line)
{
    if (!strcmp(line, "RDY")) {
        retry(AIR_WAIT);
        return;
    }
    if (!waiting) return;
    if (command == READ_RF && !strncmp(line, "+CFUN:", 6)) {
        response = single_digit(line + 6);
    } else if (command == READ_NET && !strncmp(line, "+CEREG:", 7)) {
        /* A query returns <n>,<stat>. A one-field URC is not a reply. */
        const char *comma = strchr(line + 7, ',');
        if (comma) response = single_digit(comma + 1);
    } else if (!strcmp(line, "ERROR") || !strncmp(line, "+CME ERROR", 10)) {
        if (command == READ_NET) {
            state = AIR_ON;
            schedule(READ_RF, 2000U);
        } else {
            retry(AIR_CHECK);
        }
    } else if (!strcmp(line, "OK")) {
        switch (command) {
        case PROBE:
            state = AIR_CHECK;
            schedule(KEEP_AWAKE, 50U);
            break;
        case KEEP_AWAKE:
        case ENABLE_RF:
            schedule(READ_RF, 200U);
            break;
        case READ_RF:
            if (response == 1) {
                if (state != AIR_LTE) state = AIR_ON;
                schedule(READ_NET, 50U);
            } else if (response == 0 || response == 4) {
                state = AIR_CHECK;
                schedule(ENABLE_RF, 500U);
            } else {
                retry(AIR_CHECK);
            }
            break;
        case READ_NET:
            state = (response == 1 || response == 5) ? AIR_LTE : AIR_ON;
            schedule(READ_RF, 2000U);
            break;
        }
    }
}

AirState Air_Poll(void)
{
    static char line[96];
    static unsigned length, errors_seen;
    static int discard;
    uint32_t now;
    const char *tx;
    if (errors_seen != rx_errors) {
        errors_seen = rx_errors;
        tail = head;
        length = 0;
        discard = 0;
        retry(AIR_WAIT);
    }
    while (tail != head) {
        char ch = (char)rx[tail];
        tail = (tail + 1U) % RX_SIZE;
        if (ch == '\r' || ch == '\n') {
            if (length && !discard) {
                line[length] = '\0';
                receive_line(line);
            }
            length = 0;
            discard = 0;
        } else if (length < sizeof(line) - 1U) {
            line[length++] = ch;
        } else {
            discard = 1;
        }
    }
    now = HAL_GetTick();
    if ((int32_t)(now - due) < 0) return state;
    if (waiting) {
        retry(AIR_WAIT);
        return state;
    }
    response = -1;
    for (tx = commands[command]; *tx; ++tx) {
        while (!(UART4->SR & USART_SR_TXE)) {
            if (HAL_GetTick() - now > 10U) {
                retry(AIR_WAIT);
                return state;
            }
        }
        UART4->DR = (uint8_t)*tx;
    }
    waiting = 1;
    due = now + (command == ENABLE_RF ? 10000U : 1500U);
    return state;
}

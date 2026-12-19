/* U28 on the main board. Same R2 (15 milliohms), CAL and 64-pair
 * averaging as P2. One synchronous I2C2 transaction per poll at most.
 * The shared I2C2 owner (also touch) handles initialisation and recovery. */
#include "a3_power.h"
#ifndef A3_POWER_HOST
#include "i2c.h"
#else
#include "power_hw.h"
#endif
#include <stdio.h>
#include <string.h>

#define INA_ADDRESS (0x40U << 1)
#define INA_CAL 3413U
#define INA_TRIGGER64 0x4723U
#define INA_TIMEOUT 8U

enum A3PowerStep { CHECK_MID, CHECK_DIE, STOP_CONVERSION, SET_CAL, VERIFY_CAL,
                   TRIGGER, READ_READY, READ_MV, READ_MA, CHECK_CAL };
static struct {
    enum A3PowerStep step;
    uint32_t next, started, updated;
    uint16_t mv, raw_bus, raw_current;
    int16_t ma;
    int scheduled;
    char text[21];
} meter;

static int read_word(uint8_t reg, uint16_t *value)
{
    uint8_t b[2];
    if (HAL_I2C_Mem_Read(&hi2c2,INA_ADDRESS,reg,I2C_MEMADD_SIZE_8BIT,
                         b,2U,INA_TIMEOUT)!=HAL_OK) return 0;
    *value=(uint16_t)(((uint16_t)b[0]<<8)|b[1]);
    return 1;
}

static int write_word(uint8_t reg, uint16_t value)
{
    uint8_t b[2];
    b[0]=(uint8_t)(value>>8);
    b[1]=(uint8_t)value;
    return HAL_I2C_Mem_Write(&hi2c2,INA_ADDRESS,reg,I2C_MEMADD_SIZE_8BIT,
                             b,2U,INA_TIMEOUT)==HAL_OK;
}

void A3Power_Init(void)
{
    memset(&meter,0,sizeof(meter));
}

void A3Power_Poll(uint32_t now)
{
    uint16_t v;
    int32_t signed_current;
    if (meter.mv && now-meter.updated>3000U) {
        meter.mv=0;
        meter.ma=0;
    }
    if (meter.scheduled && now-meter.next>=0x80000000U) return;
    meter.scheduled=1;
    meter.next=now;
    if (g_i2c2_init_status!=HAL_OK) goto fail;
    switch (meter.step) {
    case CHECK_MID:
        if (!read_word(0xfe,&v) || v!=0x5449U) goto fail;
        meter.step=CHECK_DIE;
        break;
    case CHECK_DIE:
        if (!read_word(0xff,&v) || (v&0xfff0U)!=0x2260U) goto fail;
        meter.step=STOP_CONVERSION;
        break;
    case STOP_CONVERSION:
        if (!write_word(0,0x4120U)) goto fail;
        meter.step=SET_CAL;
        break;
    case SET_CAL:
        if (!write_word(5,INA_CAL)) goto fail;
        meter.step=VERIFY_CAL;
        break;
    case VERIFY_CAL:
        if (!read_word(5,&v) || v!=INA_CAL) goto fail;
        meter.step=TRIGGER;
        break;
    case TRIGGER:
        if (!write_word(0,INA_TRIGGER64)) goto fail;
        meter.started=now;
        meter.step=READ_READY;
        meter.next=now+150U;
        break;
    case READ_READY:
        if (!read_word(6,&v) || (v&4U) || now-meter.started>3000U) goto fail;
        if (!(v&8U)) {
            if (now-meter.started>350U) goto fail;
            meter.next=now+10U;
            break;
        }
        meter.step=READ_MV;
        break;
    case READ_MV:
        if (!read_word(2,&meter.raw_bus) || !meter.raw_bus || (meter.raw_bus&0x8000U)) goto fail;
        meter.step=READ_MA;
        break;
    case READ_MA:
        if (!read_word(4,&meter.raw_current)) goto fail;
        meter.step=CHECK_CAL;
        break;
    case CHECK_CAL:
        /* Reject a reset in the middle of the read. Publish only the pair. */
        if (!read_word(5,&v) || v!=INA_CAL || now-meter.started>3000U) goto fail;
        signed_current=(int32_t)meter.raw_current;
        if (signed_current>=32768) signed_current-=65536;
        meter.mv=(uint16_t)(((uint32_t)meter.raw_bus*5U+2U)/4U);
        meter.ma=(int16_t)((signed_current+(signed_current<0 ? -5 : 5))/10);
        meter.updated=now;
        snprintf(meter.text,sizeof(meter.text),"%u.%03u V  %d mA",
                 (unsigned)(meter.mv/1000U),(unsigned)(meter.mv%1000U),(int)meter.ma);
        meter.step=TRIGGER;
        meter.next=meter.started+1000U;
        break;
    default:
        goto fail;
    }
    return;
fail:
    meter.mv=0;
    meter.ma=0;
    meter.step=CHECK_MID;
    meter.next=now+10000U;
}

uint16_t A3Power_MV(void) { return meter.mv; }
int16_t A3Power_MA(void) { return meter.ma; }
const char *A3_Power(void) { return meter.mv ? meter.text : "INA226 N/A"; }
const char *A3_Battery(void) { return "SOC UNKNOWN"; }

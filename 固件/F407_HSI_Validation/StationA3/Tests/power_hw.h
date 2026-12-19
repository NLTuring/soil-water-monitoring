#include <assert.h>
#include <stdint.h>
#define HAL_OK 0
#define I2C_MEMADD_SIZE_8BIT 1
static int hi2c2, g_i2c2_init_status, missing;
static unsigned tx_count, triggers;
static uint16_t regmap[256];

static int HAL_I2C_Mem_Read(int *handle,unsigned addr,unsigned reg,unsigned size,
                            uint8_t *b,unsigned n,unsigned timeout)
{
    assert(handle==&hi2c2 && addr==0x80 && size==1 && n==2 && timeout==8);
    ++tx_count;
    if (missing) return 1;
    b[0]=(uint8_t)(regmap[reg]>>8);
    b[1]=(uint8_t)regmap[reg];
    return HAL_OK;
}
static int HAL_I2C_Mem_Write(int *handle,unsigned addr,unsigned reg,unsigned size,
                             uint8_t *b,unsigned n,unsigned timeout)
{
    assert(handle==&hi2c2 && addr==0x80 && size==1 && n==2 && timeout==8);
    ++tx_count;
    if (missing) return 1;
    assert(reg==0 || reg==5);
    regmap[reg]=(uint16_t)((b[0]<<8)|b[1]);
    if (!reg && regmap[reg]==0x4723) triggers++;
    return HAL_OK;
}

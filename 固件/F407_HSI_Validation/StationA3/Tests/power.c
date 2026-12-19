#include <stdio.h>
#define A3_POWER_HOST
#include "../Src/a3_power.c"

static uint32_t t=0xffffff80U;
static void advance(unsigned ms)
{
    while (ms--) {
        unsigned before=tx_count;
        A3Power_Poll(t++);
        assert(tx_count-before<=1);
        assert(strlen(A3_Power())<=20);
        assert(!strcmp(A3_Battery(),"SOC UNKNOWN"));
    }
}
static void unknown(void)
{
    assert(!A3Power_MV() && !A3Power_MA() && !strcmp(A3_Power(),"INA226 N/A"));
}

int main(void)
{
    unsigned before;
    A3Power_Init();
    regmap[0xfe]=0x5449;
    regmap[0xff]=0x2261;
    regmap[6]=8;
    regmap[2]=9600;
    regmap[4]=1195;
    advance(140);
    unknown();
    assert(regmap[5]==3413 && triggers==1);
    advance(30);
    assert(A3Power_MV()==12000 && A3Power_MA()==120);
    assert(!strcmp(A3_Power(),"12.000 V  120 mA"));
    regmap[4]=(uint16_t)-1235;
    advance(1000);
    assert(A3Power_MA()==-124 && triggers==2);
    regmap[6]=12;
    advance(1000);
    unknown();
    missing=1;
    before=tx_count;
    advance(20000);
    assert(tx_count-before==2);
    unknown();
    missing=0;
    regmap[6]=8;
    regmap[0xff]=0x2250;
    before=triggers;
    advance(10000);
    unknown();
    assert(before==triggers);
    regmap[0xff]=0x2260;
    advance(11000);
    assert(A3Power_MV()==12000);
    regmap[5]=0;
    advance(1000);
    unknown();
    regmap[6]=0;
    advance(11500);
    unknown();
    assert(meter.step==CHECK_MID);
    g_i2c2_init_status=1;
    before=tx_count;
    advance(30000);
    assert(before==tx_count);
    g_i2c2_init_status=0;
    regmap[6]=8;
    regmap[4]=0;
    advance(12000);
    assert(A3Power_MV()==12000 && !A3Power_MA());
    t+=3500;
    advance(1);
    unknown();
    puts("PASS INA226 board rail, signed mA, N/A, overload/reset/timeout, one transaction per poll, 10s absent retry, tick wrap, SOC unknown");
    return 0;
}

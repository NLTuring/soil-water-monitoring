/* Exercise the actual interrupt-driven Air driver and A3 /down adapter. */
#define main baseline_air
#include "../../StationA2/Tests/air_check.c"
#undef main
#include "a3_link.h"
int main(void)
{
    char input[65], out[64];
    unsigned i;
    tick=0xfffff000U;
    REQUIRE(A2Air_Init());
    wait_online(1);
    memset(input,'a',sizeof(input));
    memcpy(input,"A3.",3);
    input[63]='\0';
    message(CLOUD_TOPIC_DOWN,input);
    message(ACK,CAP);
    for (i=0;i<5;i++) poll();
    REQUIRE(A3Air_Down(out) && !strcmp(input,out));
    REQUIRE(A2Air_Read(out) && !strcmp(out,CAP));
    input[63]='b'; input[64]='\0';
    message(CLOUD_TOPIC_DOWN,input);
    for (i=0;i<5;i++) poll();
    REQUIRE(!A3Air_Down(out));
    input[63]='\0';
    message(CLOUD_TOPIC_DOWN,input);
    poll(); feed("CLOSED\r\n"); poll();
    REQUIRE(!A2Air_Session() && !A3Air_Down(out));
    wait_online(2);
    REQUIRE(!A3Air_Down(out));
    puts("PASS A3 UART4 63 bytes intact, 64 rejected, independent S1, stale downlink cleared");
    return 0;
}

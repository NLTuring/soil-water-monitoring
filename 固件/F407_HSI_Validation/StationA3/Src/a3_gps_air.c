/* Compile this translation unit INSTEAD of Core/Src/air780_mqtt.c.
 * Keep the proven UART4, login, MPUB and shutdown logic in one source.
 * The R8 driver schedules GNSS ON at startup only. A3 also needs to
 * start it after login, without interrupting a publish or reconnect. */
#include "air780_mqtt.h"
#define Air780_Mqtt_Poll A3GPS_CoreAirPoll
#include "../../Core/Src/air780_mqtt.c"
#undef Air780_Mqtt_Poll

#if !CLOUD_G2_ENABLED
#error A3 requires the Air GNSS and /ack implementation.
#endif

void Air780_Mqtt_Poll(uint32_t now_ms)
{
    unsigned command;
    A3GPS_CoreAirPoll(now_ms);
    if (g_net_state != NET_ONLINE || phase != PH_IDLE || tx_busy ||
        pending_valid || publish_requested || drop_requested ||
        !Elapsed(now_ms, quiet_from, quiet_ms)) return;
    command = G2_NextCommand(now_ms);
    if (command == G2_POWER_ON) StartStep(S_G2_POWER_ON, now_ms);
    else if (command == G2_ENABLE_URC) StartStep(S_G2_ENABLE_URC, now_ms);
}

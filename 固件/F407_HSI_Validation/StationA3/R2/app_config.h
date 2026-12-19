/* Isolated build only. Never include private station configuration. */
#ifndef A3_LAB_CONFIG_H
#define A3_LAB_CONFIG_H
#if !defined(A3_BRIDGE_LAB) || !defined(A3_FIXTURE)
#error Public fixtures require the isolated build
#endif
#define APP_AIR_MODE_R8_CLOUD 8
#define APP_AIR_MODE APP_AIR_MODE_R8_CLOUD
#define CLOUD_DEVICE_ID "ws_dev_demo"
#define CLOUD_ID_SUFFIX "demo"
#define CLOUD_G2_ENABLED 1
#define CLOUD_USE_MPUBEX 0U
#define CLOUD_CLIENT_ID "ws_air_demo"
#define CLOUD_MQTT_USER CLOUD_DEVICE_ID
#define CLOUD_MQTT_PASSWORD "fixture-only"
#define CLOUD_MQTT_HOST "bridge.invalid"
#define CLOUD_MQTT_PORT "1883"
#define CLOUD_MQTT_KEEPALIVE_S 60U
#define CLOUD_TOPIC_DOWN "ws/test/demo/down"
#define CLOUD_TOPIC_UP "ws/test/demo/up"
#endif

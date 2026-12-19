#ifndef R2_PRIVATE_CONFIG
#define R2_PRIVATE_CONFIG 1
#define APP_AIR_MODE_R8_CLOUD 8
#define APP_AIR_MODE APP_AIR_MODE_R8_CLOUD
#define CLOUD_DEVICE_ID "ws_dev_linktest"
#define CLOUD_ID_SUFFIX "linktest"
#define CLOUD_G2_ENABLED 1
#define CLOUD_USE_MPUBEX 0U
#define CLOUD_CLIENT_ID "r2lab_linktest"
#define CLOUD_MQTT_USER CLOUD_DEVICE_ID
#define CLOUD_MQTT_PASSWORD "not-a-credential"
#define CLOUD_MQTT_HOST "linktest.invalid"
#define CLOUD_MQTT_PORT "8883"
#define R2_MQTT_CA_FILE "ca.crt"
#define CLOUD_MQTT_KEEPALIVE_S 60U
#define CLOUD_TOPIC_DOWN "r2lab/linktest/down"
#define CLOUD_TOPIC_UP "r2lab/linktest/up"
#define CLOUD_TOPIC_ACK "r2lab/linktest/ack"
#define R2_SITE_EPOCH {1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16}
#define R2_SITE_GENERATION 1U
#define R2_SITE_MASK 3U
#endif

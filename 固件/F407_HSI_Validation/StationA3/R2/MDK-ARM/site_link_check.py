"""Build-only non-demo profile. No actual site credentials or downloadable output."""
from pathlib import Path


def configure(target, out):
    out.mkdir(exist_ok=True, parents=True)
    # A non-routable endpoint and an invalid broker password keep this a link test.
    (out / 'app_config.h').write_text('''#ifndef R2_PRIVATE_CONFIG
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
#define R2_MQTT_CA_PEM "-----BEGIN CERTIFICATE-----\\nR2 TLS fixture only\\n-----END CERTIFICATE-----\\n"
#define CLOUD_MQTT_KEEPALIVE_S 60U
#define CLOUD_TOPIC_DOWN "r2lab/linktest/down"
#define CLOUD_TOPIC_UP "r2lab/linktest/up"
#define CLOUD_TOPIC_ACK "r2lab/linktest/ack"
#define R2_SITE_EPOCH {1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16}
#define R2_SITE_GENERATION 1U
#define R2_SITE_MASK 3U
#endif
''', encoding='ascii')
    (out / 'station_key.h').write_text('static const uint8_t a3_key[32]={0};\n', encoding='ascii')
    controls = target.find('.//Cads/VariousControls')
    include = controls.find('IncludePath')
    include.text = out.as_posix() + ';' + include.text
    defines = controls.find('Define')
    lab = {'A3_BRIDGE_LAB', 'A3_FIXTURE', 'A3_MEDIA_LAB'}
    defines.text = ','.join([d for d in defines.text.split(',') if d not in lab] +
                            ['A3_R2_SITE', 'A3_FLASH_BOARD=1'])
    for group in target.findall('.//Files'):
        for entry in group.findall('File'):
            if Path(entry.findtext('FilePath')).stem in {'photo_rx', 'photo_receipt', 'photo_http_head', 'photo_v1', 'media_v1'}:
                group.remove(entry)

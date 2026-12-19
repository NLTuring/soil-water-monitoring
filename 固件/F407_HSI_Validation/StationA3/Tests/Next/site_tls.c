/* Verify the full CA provisioning transaction through the UART4 state machine. */
#ifndef A3_R2_SITE
#error Synthetic R2 site config required
#endif
static const char *tls_response(const char *command,const char *fallback);
#define R2_TLS_UART_TEST
#define main unused_gps_suite
#include "../gps.c"
#undef main

static unsigned reject,stage,attempts,logins,subs,cert_writes;
static const char *tls_response(const char *command,const char *fallback)
{
    static const char *const ssl[]={
        "AT+SSLCFG=\"cacert\",88,\"" R2_MQTT_CA_FILE "\"",
        "AT+SSLCFG=\"seclevel\",88,1",
        "AT+SSLCFG=\"verifymode\",88,0",
        "AT+SSLCFG=\"ignorelocaltime\",88,0",
        "AT+SSLCFG=\"hostname\",88,\"" CLOUD_MQTT_HOST "\""
    };
    static const char ca[] = R2_MQTT_CA_PEM;
    REQUIRE(!strstr(command,"AT+MIPSTART="));
    if (!strcmp(command,"AT+MQTTMSGSET=0")) stage=0;
    if (!strcmp(command,"AT+FSCREATE=\"" R2_MQTT_CA_FILE "\"")) {
        REQUIRE(stage==0); stage=1; ++attempts;
        return reject==1 ? "ERROR\r\n" : "OK\r\n";
    }
    if (!strncmp(command,"AT+FSWRITE=",11)) {
        REQUIRE(stage==1 && strstr(command,R2_MQTT_CA_FILE));
        {
            const char *last=strrchr(command,',');
            const char *length=last ? last : command;
            while (length>command && length[-1]!=',') --length;
            REQUIRE(last && strtoul(length,NULL,10)==sizeof(ca)-1U);
        }
        REQUIRE(strstr(command,"R2_MQTT_CA_PEM")==NULL);
        return "OK\r\n>";
    }
    if (!strcmp(command,ca)) {
        REQUIRE(stage==1 && strlen(command)==sizeof(ca)-1U);
        ++cert_writes; stage=2;
        return reject==2 ? "ERROR\r\n" : "OK\r\n";
    }
    if (!strncmp(command,"AT+SSLCFG=",10)) {
        REQUIRE(stage>=2 && stage<7 && !strcmp(command,ssl[stage-2]));
        if (reject==stage+1U) return "ERROR\r\n";
        ++stage;
    }
    if (strstr(command,"AT+MCONFIG=")) REQUIRE(stage==7 && (reject<2U || reject>=8U));
    if (strstr(command,"AT+SSLMIPSTART=")) {
        REQUIRE(stage==7 && !strcmp(command,"AT+SSLMIPSTART=\"" CLOUD_MQTT_HOST "\",\"" CLOUD_MQTT_PORT "\""));
        stage=8;
        if (reject==8) return "OK\r\nCONNECT FAIL\r\n";
        if (reject==9) return "OK\r\n";
        return "OK\r\nCONNECT OK\r\n";
    }
    if (strstr(command,"AT+MCONNECT=")) { REQUIRE(reject<2U && stage==8); ++logins; }
    if (strstr(command,"AT+MSUB=")) {
            REQUIRE(!strcmp(command,(subs%2) ? "AT+MSUB=\"" CLOUD_TOPIC_ACK "\",1" :
                "AT+MSUB=\"" CLOUD_TOPIC_DOWN "\",1"));
        ++subs;
    }
    return fallback;
}
int main(int argc,char **argv)
{
    REQUIRE(argc==2); reject=(unsigned)atoi(argv[1]);
    huart4.Instance=UART4; huart4.RxState=HAL_UART_STATE_READY;
    Air780_Mqtt_Init(); run(15000);
    if (reject>=2U) {
        run(140000);
        REQUIRE(attempts>=2 && !Air780_Mqtt_IsOnline() && !logins && !subs);
        REQUIRE(cert_writes <= attempts);
    } else {
        REQUIRE(Air780_Mqtt_IsOnline() && attempts==1 && cert_writes==1 && logins==1 && subs==2);
        feed("CLOSED\r\n"); run(30000);
        REQUIRE(Air780_Mqtt_IsOnline() && attempts==2 && cert_writes==2 && logins==2 && subs==4);
    }
    printf("PASS CA file upload, TLS fail-closed case %u; attempts=%u\n",reject,attempts);
    return 0;
}

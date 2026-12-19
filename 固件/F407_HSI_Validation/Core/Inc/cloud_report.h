#ifndef CLOUD_REPORT_H
#define CLOUD_REPORT_H

#include "main.h"

#ifdef __cplusplus
extern "C" {
#endif

/* R8 report layer above air780_mqtt. Main loop only.
 * mode: 1=hello_seq_N text (stage B), 2=real probe JSON (stage C).
 * Reporting starts with the first MQTT session; then one report is created
 * every CLOUD_REPORT_PERIOD_MS with the next seq. Each report ends exactly
 * once: OK (PUBACK) or DROP (offline at its slot end, or 3 failed tries).
 * A retry resends the same bytes with the same seq. Invariant:
 * created == ok + dropped + open (open is 0 or 1).
 * With CLOUD_G2_ENABLED, startup GNSS samples use spare MQTT capacity, in
 * order, one outstanding application receipt at a time. A fix final waits
 * for 12 sample_saved receipts; pre-first-fix no_fix has none. Soil counters
 * exclude GNSS attempts. Only the final saved receipt initiates shutdown. */
extern volatile uint32_t g_cloud_mode, g_cloud_started, g_cloud_open;
extern volatile uint32_t g_cloud_created, g_cloud_valid_reports, g_cloud_invalid_reports;
extern volatile uint32_t g_cloud_attempts, g_cloud_ok, g_cloud_ok_valid;
extern volatile uint32_t g_cloud_failed_tries, g_cloud_retries, g_cloud_dropped;
extern volatile uint32_t g_cloud_unowned, g_cloud_last_seq, g_cloud_last_ok_seq;
extern volatile uint32_t g_cloud_pings, g_cloud_receipts_ok, g_cloud_receipts_lost;
extern volatile uint32_t g_cloud_downlink_ignored, g_cloud_boot_id_random;
extern volatile uint32_t g_cloud_log_drops;
extern char g_cloud_boot_id[9];

/* boot_random distinguishes this boot (boot_id); random_ok=0 means it did
 * not come from the hardware RNG and may repeat after a reset.
 * reset_cause (e.g. "POR", "PIN", "BOR") is sent in every JSON report. */
void CloudReport_Init(uint32_t boot_random, uint32_t random_ok, const char *reset_cause);
void CloudReport_Poll(uint32_t now_ms);
/* l = report statistics, m = switch hello / probe JSON. 0 for other keys. */
uint32_t CloudReport_CommandHandler(uint8_t byte);

#ifdef __cplusplus
}
#endif
#endif

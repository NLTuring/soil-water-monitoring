#ifndef TF_T2_H
#define TF_T2_H
#include "ff.h"
#include <stdint.h>
/* T2 stress tests. Every write goes to a brand-new FA_CREATE_NEW file in the root directory:
 * T2nnnnnn.BIN (speed / endurance) or TKnnnnnn.BIN (capacity). Nothing else is opened for
 * write, truncated or deleted; there is no formatting and no raw-sector write path.
 * Each file starts with a 32-byte header holding its seed, so it can be re-verified after
 * a power cycle. Sizes can be overridden for the host tests. */
#ifndef TF_T2_SPEED_BYTES
#define TF_T2_SPEED_BYTES (4UL * 1024UL * 1024UL)
#endif
#ifndef TF_T2_ENDURE_BYTES
#define TF_T2_ENDURE_BYTES (256UL * 1024UL)
#endif
#ifndef TF_T2_ENDURE_FILE_MAX
#define TF_T2_ENDURE_FILE_MAX (1024UL * 1024UL * 1024UL)
#endif
#ifndef TF_T2_CAP_FILE_BYTES
#define TF_T2_CAP_FILE_BYTES (64UL * 1024UL * 1024UL)
#endif
#ifndef TF_T2_CAP_MIN_KIB
#define TF_T2_CAP_MIN_KIB 64UL
#endif
#ifndef TF_T2_RESERVE_KIB
#define TF_T2_RESERVE_KIB (512UL * 1024UL)
#endif
typedef void (*TF_T2LogFn)(const char *text);
typedef uint8_t (*TF_T2StopFn)(void);   /* Returns 1 (and consumes the key) when a key is waiting. */
typedef uint32_t (*TF_T2ClockFn)(void); /* Free-running microseconds, wrapping at 2^32. */
typedef struct {
  uint32_t files_ok, files_bad, worst_write_us, last_write_kibps, last_read_kibps;
  uint32_t endure_rounds, endure_fail, cap_files, scan_ok, scan_bad;
  FRESULT last_fr;
} TF_T2Stats;
void TF_T2Reset(TF_T2LogFn log, TF_T2StopFn stop, TF_T2ClockFn micros);
/* Call after each successful mount: continues file numbering after existing T2/TK files. */
void TF_T2Mounted(void);
const TF_T2Stats *TF_T2Status(void);
/* Creates a new file of length bytes and closes it; verify=1 re-opens and checks it. 1 = PASS. */
uint8_t TF_T2WriteVerify(const char *prefix, uint32_t length, uint32_t seed, uint8_t verify);
/* Re-reads every T2/TK file in the root using its header. A key stops. */
uint8_t TF_T2Scan(void);
/* Appends and read-back-verifies rounds until a key, a failure, the file limit or the reserve. */
uint8_t TF_T2Endure(uint32_t seed);
/* Fills free space, keeping TF_T2_RESERVE_KIB, with TK files; then re-reads all TK files. */
uint8_t TF_T2Capacity(uint32_t seed);
#endif

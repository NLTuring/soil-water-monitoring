#ifndef TF_TEST_H
#define TF_TEST_H
#include "ff.h"
#include <stdint.h>
#define TF_TEST_BYTES 16421UL
typedef void (*TF_LogFn)(const char *text);
typedef struct {
  char name[13];
  uint32_t seed, expected_crc, actual_crc, bytes;
  uint32_t next_name, created;
  uint8_t owned, passed;
  FRESULT result;
} TF_TestState;
void TF_TestReset(TF_LogFn log);
const TF_TestState *TF_TestStatus(void);
uint8_t TF_TestCreate(uint32_t seed);
uint8_t TF_TestVerify(void);
#endif

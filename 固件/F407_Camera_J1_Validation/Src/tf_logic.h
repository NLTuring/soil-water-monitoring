#ifndef TF_LOGIC_H
#define TF_LOGIC_H
#include <stdint.h>
#include <stddef.h>
#define TF_MAX_SECTOR_BATCH 128U
uint8_t TF_RangeValid(uint32_t sector, uint32_t count, uint32_t total);
uint32_t TF_Crc32Update(uint32_t crc, const uint8_t *data, size_t size);
#endif

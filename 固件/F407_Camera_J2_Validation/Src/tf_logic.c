#include "tf_logic.h"
#include <string.h>
uint8_t TF_RangeValid(uint32_t sector, uint32_t count, uint32_t total)
{
  return (uint8_t)(count != 0U && count <= TF_MAX_SECTOR_BATCH &&
                   sector < total && count <= total - sector);
}
uint32_t TF_Crc32Update(uint32_t crc, const uint8_t *data, size_t size)
{
  size_t i;
  uint8_t bit;
  for (i = 0U; i < size; ++i) {
    crc ^= data[i];
    for (bit = 0U; bit < 8U; ++bit)
      crc = (crc >> 1) ^ ((crc & 1U) ? 0xEDB88320UL : 0U);
  }
  return crc;
}

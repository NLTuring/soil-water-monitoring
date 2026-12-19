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
uint8_t TF_Pattern(uint32_t seed, uint32_t offset)
{
  uint32_t v = seed ^ (offset * 0x9E3779B9UL);
  v ^= v >> 16; v *= 0x85EBCA6BUL; v ^= v >> 13;
  return (uint8_t)(v ^ (v >> 8) ^ (v >> 24));
}
uint32_t TF_PatternWord(uint32_t seed, uint32_t word_index)
{
  /* MurmurHash3 finaliser: every word depends on seed and absolute position, so a card that
   * aliases addresses (fake capacity) returns words that belong to another position or file. */
  uint32_t v = seed ^ (word_index * 0x9E3779B9UL);
  v ^= v >> 16; v *= 0x85EBCA6BUL; v ^= v >> 13; v *= 0xC2B2AE35UL; v ^= v >> 16;
  return v;
}
static void Put32(uint8_t *p, uint32_t v)
{
  p[0] = (uint8_t)v; p[1] = (uint8_t)(v >> 8); p[2] = (uint8_t)(v >> 16); p[3] = (uint8_t)(v >> 24);
}
static uint32_t Get32(const uint8_t *p)
{
  return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}
/* Layout: "TF2H", version, seed, length, CRC32 of bytes 0..15, 12 zero bytes. */
void TF_HeaderBuild(uint8_t *out, uint32_t seed, uint32_t length)
{
  memset(out, 0, TF_HDR_BYTES);
  out[0] = 'T'; out[1] = 'F'; out[2] = '2'; out[3] = 'H';
  Put32(out + 4, TF_HDR_VERSION); Put32(out + 8, seed); Put32(out + 12, length);
  Put32(out + 16, TF_Crc32Update(0xFFFFFFFFUL, out, 16U) ^ 0xFFFFFFFFUL);
}
uint8_t TF_HeaderParse(const uint8_t *in, uint32_t *seed, uint32_t *length)
{
  uint32_t i, value;
  if (in[0] != 'T' || in[1] != 'F' || in[2] != '2' || in[3] != 'H') return 0U;
  if (Get32(in + 4) != TF_HDR_VERSION) return 0U;
  if (Get32(in + 16) != (TF_Crc32Update(0xFFFFFFFFUL, in, 16U) ^ 0xFFFFFFFFUL)) return 0U;
  for (i = 20U; i < TF_HDR_BYTES; ++i) if (in[i] != 0U) return 0U;
  value = Get32(in + 12);
  /* 0 marks an open-ended (endurance) file whose length is its file size. */
  if (value != 0U && (value < TF_HDR_BYTES || value > TF_HDR_MAX_LENGTH)) return 0U;
  *seed = Get32(in + 8); *length = value; return 1U;
}
/* T2 files are named <2-char prefix><6 digits>.BIN (8.3, no LFN). Returns -1 for any other name. */
int32_t TF_NameIndex(const char *name, const char *prefix)
{
  uint32_t i, v = 0U;
  if (name == NULL || prefix == NULL || name[0] != prefix[0] || name[1] != prefix[1]) return -1;
  for (i = 2U; i < 8U; ++i) {
    if (name[i] < '0' || name[i] > '9') return -1;
    v = v * 10U + (uint32_t)(name[i] - '0');
  }
  if (strcmp(name + 8, ".BIN") != 0) return -1;
  return (int32_t)v;
}
void TF_NameMake(char *out, const char *prefix, uint32_t index)
{
  int32_t i;
  out[0] = prefix[0]; out[1] = prefix[1];
  for (i = 7; i >= 2; --i) { out[i] = (char)('0' + index % 10U); index /= 10U; }
  memcpy(out + 8, ".BIN", 5U);
}
uint32_t TF_KiBps(uint64_t bytes, uint64_t us)
{
  return us ? (uint32_t)((bytes * 1000000ULL) / (us * 1024ULL)) : 0U;
}

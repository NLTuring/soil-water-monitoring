#ifndef TF_LOGIC_H
#define TF_LOGIC_H
#include <stdint.h>
#include <stddef.h>
#define TF_MAX_SECTOR_BATCH 128U
/* T2 self-describing file header: lets a file be re-verified after a power cycle. */
#define TF_HDR_BYTES 32U
#define TF_HDR_VERSION 1UL
#define TF_HDR_MAX_LENGTH (64UL * 1024UL * 1024UL)
uint8_t TF_RangeValid(uint32_t sector, uint32_t count, uint32_t total);
uint32_t TF_Crc32Update(uint32_t crc, const uint8_t *data, size_t size);
uint8_t TF_Pattern(uint32_t seed, uint32_t offset);
/* T2 data word for file word index (byte offset / 4), stored little-endian. */
uint32_t TF_PatternWord(uint32_t seed, uint32_t word_index);
void TF_HeaderBuild(uint8_t *out, uint32_t seed, uint32_t length);
uint8_t TF_HeaderParse(const uint8_t *in, uint32_t *seed, uint32_t *length);
#define TF_NAME_MAX_INDEX 999999UL
/* name/out are 8.3 strings, at least 13 bytes; prefix is exactly two characters. */
int32_t TF_NameIndex(const char *name, const char *prefix);
void TF_NameMake(char *out, const char *prefix, uint32_t index);
uint32_t TF_KiBps(uint64_t bytes, uint64_t us);
#endif

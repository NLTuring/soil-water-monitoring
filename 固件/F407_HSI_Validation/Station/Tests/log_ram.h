/* Host-only test. The disk interface below has access only to a static
 * FAT16/FAT32 image in process memory. Uses the same ff.c and ffconf.h as TF. */
#ifndef LOG_RAM_H
#define LOG_RAM_H
#include "ff.h"
#include "diskio.h"
#include <assert.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#ifdef NDEBUG
#error The host checks require assert().
#endif

#define SECTORS 73728U
#define SECTOR_SIZE 512U
#define FIRST "0:/WSLOG/SL000001.BIN"
#define SECOND "0:/WSLOG/SL000002.BIN"
static BYTE image[SECTORS * SECTOR_SIZE];
static FATFS fs;
static int fail_sync, fail_read, corrupt_next;
#ifdef A3_RAM_BENCH_IO
static struct {
    uint64_t read_calls, read_sectors, write_calls, write_sectors, sync_calls;
} a3_ram_bench_io;
#define A3_RAM_BENCH_RESET() memset(&a3_ram_bench_io, 0, sizeof(a3_ram_bench_io))
#endif

DSTATUS disk_initialize(BYTE drive) { return drive ? STA_NOINIT : 0; }
DSTATUS disk_status(BYTE drive) { return drive ? STA_NOINIT : 0; }

DRESULT disk_read(BYTE drive, BYTE *dest, DWORD sector, UINT count)
{
    if (drive || !count || sector >= SECTORS || count > SECTORS - sector) return RES_PARERR;
    if (fail_read) { fail_read = 0; return RES_ERROR; }
    memcpy(dest, image + sector * SECTOR_SIZE, count * SECTOR_SIZE);
#ifdef A3_RAM_BENCH_IO
    ++a3_ram_bench_io.read_calls;
    a3_ram_bench_io.read_sectors += count;
#endif
    return RES_OK;
}

DRESULT disk_write(BYTE drive, const BYTE *buf, DWORD sector, UINT count)
{
    BYTE *dest;
    if (drive || !count || sector >= SECTORS || count > SECTORS - sector) return RES_PARERR;
    dest = image + sector * SECTOR_SIZE;
    memcpy(dest, buf, count * SECTOR_SIZE);
    if (corrupt_next && memcmp(buf, "WSL1", 4) == 0) {
        dest[28] ^= 1;
        corrupt_next = 0;
    }
#ifdef A3_RAM_BENCH_IO
    ++a3_ram_bench_io.write_calls;
    a3_ram_bench_io.write_sectors += count;
#endif
    return RES_OK;
}

DRESULT disk_ioctl(BYTE drive, BYTE cmd, void *buf)
{
    (void)buf;
    if (drive || cmd != CTRL_SYNC) return RES_PARERR;
    if (fail_sync) { fail_sync = 0; return RES_ERROR; }
#ifdef A3_RAM_BENCH_IO
    ++a3_ram_bench_io.sync_calls;
#endif
    return RES_OK;
}

enum { REMOUNT, FRESH_16, FRESH_32 };

static void attach_image(int fresh)
{
    assert(f_mount(NULL, "0:", 0) == FR_OK);
    if (fresh) {
        BYTE *b = image;
        memset(image, 0, sizeof(image));
        b[0] = 0xeb; b[1] = 0x3c; b[2] = 0x90;
        memcpy(b + 3, "MSDOS5.0", 8);
        b[12] = 2; b[16] = 1; b[21] = 0xf8;
        b[24] = 63; b[26] = 255;
        b[510] = 0x55; b[511] = 0xaa;
        if (fresh == FRESH_16) {
            /* 16 MiB, 4 sectors/cluster, one 32-sector FAT. */
            b[13] = 4; b[14] = 1; b[18] = 2; b[20] = 128;
            b[22] = 32; b[38] = 0x29;
            memcpy(b + 54, "FAT16   ", 8);
            b[512] = 0xf8; b[513] = b[514] = b[515] = 0xff;
        } else {
            /* 36 MiB, 1 sector/cluster, one 576-sector FAT, root cluster 2. */
            BYTE *fat = image + 32 * SECTOR_SIZE;
            b[13] = 1; b[14] = 32; b[33] = 0x20; b[34] = 1;
            b[36] = 0x40; b[37] = 2; b[44] = 2; b[48] = 1;
            b[50] = 6; b[66] = 0x29;
            memcpy(b + 82, "FAT32   ", 8);
            memcpy(b + 6 * SECTOR_SIZE, b, SECTOR_SIZE);
            memset(fat, 0xff, 12);
            fat[0] = 0xf8; fat[3] = fat[11] = 0x0f;
        }
    }
    assert(f_mount(&fs, "0:", 1) == FR_OK);
    if (fresh) assert(fs.fs_type == (fresh == FRESH_16 ? FS_FAT16 : FS_FAT32));
}
#endif

#ifndef A3_BKP_ANCHOR_H
#define A3_BKP_ANCHOR_H
#include "store.h"

/* media: commit marker, 15 anchor words, checksum. Zero marker is invalid.
 * The caller must serialize access and keep the backup domain powered. */
int R2Backup_Read(const volatile uint32_t *media,R2Anchor *out);
int R2Backup_Cas(volatile uint32_t *media,const R2Anchor *old,const R2Anchor *next);
#ifdef A3_BKP_BOARD
int R2Backup_Attach(void);
#endif
#endif

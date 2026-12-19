/* Reuse r1 capture, index and colour album without changing the frozen r1.
 * The upload cursor, unlike browsing, must stop at a broken published item. */
#ifdef A3_R2_SITE
static int recover_only;
#define A3Cam_Start R2Cam_StartBase
#endif
#define A3Cam_Next A3Cam_BrowseNext
#include "../Src/a3_camera.c"
#undef A3Cam_Next
#ifdef A3_R2_SITE
#undef A3Cam_Start
int A3Cam_Start(uint32_t group,unsigned slot,uint32_t utc)
{
    if (!R2Cam_StartBase(group,slot,utc)) return 0;
    recover_only=0;
    return 1;
}
int R2Cam_Recover(uint32_t group,unsigned slot)
{
    if (!R2Cam_StartBase(group,slot,0)) return 0;
    recover_only=1;
    return 1;
}
#endif

/* 1 committed, 0 no published photo, -1 blocked by a damaged item or I/O. */
int A3Cam_Next(uint32_t after, A3Photo *out)
{
    DIR d;
    FILINFO fi;
    FRESULT fr;
    A3Photo p;
    char path[32];
    if (!cam.mounted || !out) return -1;
    if (after == UINT32_MAX) return 0;
    fr = f_opendir(&d, DIR_NAME);
    if (fr == FR_NO_PATH) return 0;
    if (fr != FR_OK) return -1;
    p.id = 0;
    for (;;) {
        uint32_t id;
        fr = f_readdir(&d, &fi);
        if (fr != FR_OK || !fi.fname[0]) break;
        /* A JPG alone can be the result of power loss before publication.
         * Include repaired .I00..I98 entries even if the original IDX is gone. */
        if (strlen(fi.fname) != 12U || fi.fname[8] != '.') continue;
        if (strcmp(fi.fname+9,"IDX")) {
            if (fi.fname[9] != 'I' || fi.fname[10] < '0' || fi.fname[10] > '9' ||
                fi.fname[11] < '0' || fi.fname[11] > '9') continue;
            memcpy(fi.fname+9,"IDX",4);
        }
        id = photo_id(fi.fname);
        if (id > after && (!p.id || id < p.id)) p.id = id;
        if (p.id == after+1U) break;
    }
    if (f_closedir(&d) != FR_OK || fr != FR_OK) return -1;
    if (!p.id) return 0;
    if (index_file(&p,0) != 1) return -1;
    A3Cam_Path(&p,path);
    if (f_stat(path,&fi) != FR_OK || (fi.fattrib & AM_DIR) || fi.fsize != p.bytes) return -1;
    *out = p;
    return 1;
}

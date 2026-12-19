/* Reuse the single r1 persistence owner. The lab scanner has a distinct
 * negative error code: never interpret a blocked index as an available ID. */
#define A3_Uploaded A3_LegacyUploaded
#include "../Src/a3_app.c"
#undef A3_Uploaded

int A3_Uploaded(uint32_t id)
{
    A3State next = current;
    A3Photo p;
    if (!A3_Writable() || !id || A3Cam_Next(current.uploaded, &p) != 1 || p.id != id) return 0;
    next.uploaded = id;
    return commit(&next);
}

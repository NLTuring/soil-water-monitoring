/* Single main-loop owner of the durable settings and local task queue. */
#include "a3_app.h"
#include "a3_state.h"
#include "a3_link.h"
#include "a3_camera.h"
#include "a3_power.h"
#include "a3_gps.h"
#include "a3_schedule.h"
#include "a2_upload.h"
#include "station.h"
#include "station_time.h"
#include <string.h>

#ifdef A3_R2_SITE
int R2Cam_Recover(uint32_t group,unsigned slot);
#endif
static A3State current;
static uint32_t boot_id, gps_pending, checked_minute, retry_at;
static int online, writable, retrying;

const A3State *A3_Current(void) { return &current; }
const A3Config *A3_Config(void) { return &current.cfg; }
int A3_Writable(void) { return online && writable; }
const char *A3_Shutter(void)
{
    if (!online) return "NO TF";
    if (!writable) return "STATE ERROR";
    if (retrying) return "RETRY PHOTO";
    return A3Cam_State();
}

static int commit(const A3State *next)
{
    if (R2_BlockWrite()) return 0;
    if (!A3_Writable()) return 0;
    if (!A3State_Save(next)) {
        writable = 0; /* do not append at an ambiguous offset */
        Board_Print(A3State_Error());
        return 0;
    }
    current = *next;
    A3Link_Dirty();
    return 1;
}

int A3_Apply(const A3Config *edited)
{
    A3State next;
    int timing, sample_changed;
    if (!A3_Writable() || !edited || !A3State_Valid(edited) ||
        edited->version != current.cfg.version || edited->version == UINT32_MAX) return 0;
    sample_changed = edited->sample_s != current.cfg.sample_s;
    timing = sample_changed || edited->upload_min != current.cfg.upload_min;
    if (timing && !A3Station_CanSeal()) return 0;
    next = current;
    next.cfg = *edited;
    ++next.cfg.version;
    if (!commit(&next)) return 0;
    if (timing) {
        /* Finish the old tail before sampling under the new policy. A reset
         * before the next poll also seals it via A2Upload_Mount. */
        A2Upload_Request();
        A3Station_Reschedule(sample_changed);
    }
    return 1;
}

int A3_Upload(void)
{
    if (!online || !A3Station_CanSeal()) return 0;
    A2Upload_Request();
    return 1;
}

int A3_Uploaded(uint32_t id)
{
    A3State next = current;
    A3Photo photo;
    if (!A3_Writable() || !id || !A3Cam_Next(current.uploaded, &photo) || photo.id != id) return 0;
    next.uploaded = id;
    return commit(&next);
}

static int enqueue(unsigned count, uint32_t minute)
{
    A3State next = current;
    A3Job *job;
    if (!A3_Writable() || (count != 1U && count != 4U) || next.queued >= A3_JOBS ||
        next.nextId == UINT32_MAX) return 0;
    job = &next.jobs[next.queued++];
    memset(job, 0, sizeof(*job));
    job->id = next.nextId++;
    job->utc = StationTime_Utc();
    job->count = (uint8_t)count;
    if (minute) next.lastMinute = minute;
    return commit(&next);
}

int A3_Shoot(unsigned count) { return enqueue(count, 0); }

int A3_Locate(void)
{
    A3State next = current;
    uint32_t id = next.nextId;
    if (!A3_Writable() || gps_pending || A3GPS_Busy() || id == UINT32_MAX) return 0;
    ++next.nextId;
    if (!commit(&next) || A3GPS_Request(id, Board_Now()) != 1) return 0;
    gps_pending = id;
    return 1;
}

void A3_Init(uint32_t boot)
{
    boot_id = boot;
    online = writable = retrying = 0;
    gps_pending = checked_minute = 0;
    A3State_Default(&current, boot);
    A3Link_Init(boot);
    A3Power_Init();
    A3Cam_Init();
}

void A3_Mount(int mounted)
{
    A3State recovered;
    int changed, sample_changed;
    online = mounted;
    retrying = writable = 0;
    A3Cam_Poll(Board_Now(), mounted, 0);
    if (!mounted) { (void)A3Cam_Result(); return; }
    A3State_Default(&recovered, boot_id);
    if (!A3State_Load(&recovered)) {
        Board_Print(A3State_Error());
        return; /* keep soil logging available, never overwrite suspect settings */
    }
    writable = 1;
    sample_changed = recovered.cfg.sample_s != current.cfg.sample_s;
    changed = sample_changed || recovered.cfg.upload_min != current.cfg.upload_min;
    current = recovered;
    checked_minute = 0;
    if (changed) A3Station_Reschedule(sample_changed);
    A3Link_Dirty();
}

static void daily(void)
{
    uint32_t minute = StationTime_Utc() / 60U;
    unsigned i;
    if (!minute || checked_minute == minute || minute <= current.lastMinute) return;
    checked_minute = minute;
    for (i = 0; i < current.cfg.count; ++i) {
        if (current.cfg.minute[i] == (minute + 480U) % 1440U) {
            if (!enqueue(4, minute)) Board_Print("[PHOTO] schedule busy\r\n");
            break;
        }
    }
}

static void photo_done(int result, uint32_t now)
{
    A3State next = current;
    A3Job *job = &next.jobs[0];
    uint32_t id = job->id;
    int finished;
    if (result > 0) { ++job->slot; job->attempt = 0; }
    else ++job->attempt;
    finished = job->slot == job->count || job->attempt >= 3U;
#ifdef A3_R2_SITE
    /* Never retry an uncertain remote exposure. Local retry policy is unchanged. */
    if (job->reserved && result < 0) finished = 1;
    job->reserved = 0;
#endif
    if (finished) {
        --next.queued;
        memmove(next.jobs, next.jobs + 1, next.queued * sizeof(A3Job));
        memset(next.jobs + next.queued, 0, sizeof(A3Job));
    }
    if (!commit(&next)) return;
    if (finished) A3Link_Complete(id, result > 0);
    else if (result < 0) { retry_at = now + 30000U; retrying = 1; }
}

void A3_Poll(uint32_t now, int can_io)
{
    int result;
    if (gps_pending && (result = A3GPS_Result()) != 0) {
        A3Link_Complete(gps_pending, result > 0);
        gps_pending = 0;
    }
    if (!online || !can_io) return;
    if (!writable && !A3Cam_Busy()) return;
    A3Cam_Poll(now, online, 1);
    if (A3Cam_Busy()) return;
    result = A3Cam_Result();
    if (result && current.queued) { photo_done(result, now); return; }
    daily();
    if (retrying && now - retry_at >= 0x80000000U) return;
    retrying = 0;
    if (current.queued && A3_Writable()) {
        const A3Job *job = &current.jobs[0];
#ifdef A3_R2_SITE
        if (R2_BlockWrite()) return;
        if (job->reserved) {
            (void)R2Cam_Recover(job->id,job->slot);
            return;
        }
        if (active_job(journal.recent) && journal.recent->task==job->id &&
            (journal.recent->op=='1' || journal.recent->op=='4')) {
            A3State armed=current;
            armed.jobs[0].reserved=1;
            if (!commit(&armed)) return;
        }
#endif
        (void)A3Cam_Start(job->id, job->slot, StationTime_Utc());
    }
}

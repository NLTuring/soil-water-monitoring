// Pure body-size vectors. Field widths are legal maxima; the placeholder
// digest and identity strings do not acknowledge any real upload.
import { PHOTO_ERROR_STATUS, PHOTO_OFFSET_ERRORS, photoError, photoSuccess } from '../lib/photo-response.js'

const max = 0xffffffff, total = 110528, block = 1008
const progress = Math.floor((total - 1) / block) * block
export function photoBounds () {
  const cases = []
  for (const length of [11, 19, 23, 64]) {
    const base = { v: 1, device_id: 'x'.repeat(length), upload_id: 'a'.repeat(32), next_offset: total, chunk_bytes: block, bytes: total }
    const emit = (op, fields) => photoSuccess(op, { ...base, ...fields }, base.device_id, base.upload_id)
    const final = { state: 'complete', media_epoch: 'b'.repeat(32), photo_id: max, group: max, slot: 3,
      captured_at: max, time_valid: true, width: 1280, height: 960, crc32: 'f'.repeat(8), sha256: 'd'.repeat(64) }
    const complete = {}
    for (const source of ['remote', 'local', 'scheduled', 'unknown']) {
      complete[source] = emit('complete', { ...final, group_count: source === 'unknown' ? null : 4,
        source, command_id: source === 'remote' ? max : null })
    }
    cases.push({ stationBytes: length, initial: emit('init', { state: 'uploading', next_offset: 0 }),
      uploading: emit('chunk', { state: 'uploading', next_offset: progress }),
      received: emit('chunk', { state: 'received' }), verifying: emit('status', { state: 'verifying' }), complete })
  }
  const errors = Object.entries(PHOTO_ERROR_STATUS).map(([code, statusCode]) =>
    photoError({ code, statusCode, ...(PHOTO_OFFSET_ERRORS.includes(code) && { next_offset: total }) }))
  errors.push(photoError(new Error('unmapped')))
  return { synthetic: true, representation: 'compact UTF-8 JSON, no headers', cases, errors }
}

if (import.meta.main) console.log(JSON.stringify(photoBounds(), null, 2))

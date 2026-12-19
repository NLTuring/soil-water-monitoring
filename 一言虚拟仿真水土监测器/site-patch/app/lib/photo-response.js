// A3-Photo v1, device upload adapter only. Do not serialize arbitrary store rows or exceptions.
const BLOCK = 1008
const IMAGE_BYTES = 110528
const BASE = ['v', 'device_id', 'upload_id', 'next_offset', 'chunk_bytes', 'bytes']
const PROGRESS = [...BASE, 'state']
const COMPLETE = [...BASE, 'media_epoch', 'photo_id', 'group', 'slot', 'group_count', 'captured_at',
  'time_valid', 'width', 'height', 'crc32', 'sha256', 'source', 'command_id', 'state']

// Only errors from the upload routes, PhotoStore's four upload operations and verifyPhoto.
// EEXIST can also occur while publishing the original or thumbnail.
export const PHOTO_ERROR_STATUS = Object.freeze({
  invalid_request: 400, invalid_device: 400, invalid_meta: 400, invalid_chunk: 400,
  forbidden: 403, device_mismatch: 403,
  route_not_found: 404, upload_not_found: 404, method: 405,
  identity_conflict: 409, offset_mismatch: 409, chunk_conflict: 409, file_conflict: 409,
  upload_changed: 409, target_exists: 409,
  body_size: 413, content_type: 415,
  chunk_digest_mismatch: 422, digest_mismatch: 422, invalid_jpeg: 422,
  pending_limit: 429, verify_busy: 429,
  transaction_active: 503, damaged_file: 503, storage_error: 503,
  quota_exceeded: 507, storage_full: 507
})
export const PHOTO_OFFSET_ERRORS = Object.freeze(['invalid_chunk', 'offset_mismatch', 'chunk_conflict', 'chunk_digest_mismatch'])

function encode (status, fields, limit) {
  const body = JSON.stringify(fields)
  const bytes = Buffer.byteLength(body, 'utf8')
  if (bytes > limit || /[^\x20-\x7e]|\\/.test(body)) return unavailable()
  return { status, bytes, body }
}

function unavailable () {
  const body = '{"v":1,"code":"unavailable"}'
  return { status: 503, bytes: Buffer.byteLength(body), body }
}

function uint (n, min = 0, max = 0xffffffff) {
  return Number.isInteger(n) && n >= min && n <= max
}

function hex (s, length) {
  return typeof s === 'string' && s.length === length && /^[0-9a-f]+$/.test(s)
}

function validReceipt (r) {
  if (!hex(r.media_epoch, 32) || r.media_epoch === '0'.repeat(32) || !uint(r.photo_id, 1) || !uint(r.group, 1) ||
      !uint(r.slot, 0, 3) || !uint(r.captured_at) || r.time_valid !== (r.captured_at !== 0) ||
      r.width !== 1280 || r.height !== 960 || !hex(r.crc32, 8) || !hex(r.sha256, 64)) return false
  if (r.source === 'unknown') return r.group_count === null && r.command_id === null
  if (![1, 4].includes(r.group_count) || r.slot >= r.group_count) return false
  if (r.source === 'remote') return uint(r.command_id, 1)
  return (r.source === 'local' || r.source === 'scheduled') && r.command_id === null
}

function validProgress (op, r) {
  if (!uint(r.bytes, 1, IMAGE_BYTES) || !uint(r.next_offset, 0, r.bytes) || r.chunk_bytes !== BLOCK) return false
  if (op === 'chunk' && (!r.next_offset || !['uploading', 'received'].includes(r.state))) return false
  if (op === 'complete' && !['verifying', 'complete'].includes(r.state)) return false
  if (r.state === 'uploading') return r.next_offset < r.bytes && r.next_offset % BLOCK === 0
  return r.next_offset === r.bytes && ['received', 'verifying', 'complete'].includes(r.state)
}

// Snapshot own data properties once, in PhotoStore's wire order. An accessor, extra
// field or missing field must never turn a malformed receipt into an acknowledgement.
export function photoSuccess (op, result, device, uploadId) {
  try {
    if (!['init', 'chunk', 'status', 'complete'].includes(op) || !result || typeof result !== 'object' ||
        Array.isArray(result)) return unavailable()
    const count = Reflect.ownKeys(result).length
    const keys = count === COMPLETE.length ? COMPLETE : PROGRESS
    if (count !== keys.length) return unavailable()
    const r = Object.create(null)
    for (const key of keys) {
      const field = Object.getOwnPropertyDescriptor(result, key)
      if (!field?.enumerable || !Object.hasOwn(field, 'value')) return unavailable()
      r[key] = field.value
    }
    if (r.v !== 1 || typeof device !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(device) || r.device_id !== device ||
        !hex(r.upload_id, 32) || (op !== 'init' && r.upload_id !== uploadId) || !validProgress(op, r) ||
        (r.state === 'complete') !== (keys === COMPLETE) || (keys === COMPLETE && !validReceipt(r))) return unavailable()
    return encode(r.state === 'verifying' ? 202 : 200, r, keys === COMPLETE ? 528 : 208)
  } catch { return unavailable() }
}

export function photoError (err) {
  try {
    if (!err || typeof err !== 'object' || Array.isArray(err)) return unavailable()
    const code = Object.getOwnPropertyDescriptor(err, 'code')?.value
    const status = Object.getOwnPropertyDescriptor(err, 'statusCode')?.value
    if (typeof code !== 'string' || !Object.hasOwn(PHOTO_ERROR_STATUS, code) || PHOTO_ERROR_STATUS[code] !== status) return unavailable()
    const offset = Object.getOwnPropertyDescriptor(err, 'next_offset')
    const fields = { v: 1, code }
    if (PHOTO_OFFSET_ERRORS.includes(code)) {
      // A replay conflict implies a nonempty prefix. A finished tail need not be block-aligned.
      if (!uint(offset?.value, code === 'chunk_conflict' ? 1 : 0, IMAGE_BYTES)) return unavailable()
      fields.next_offset = offset.value
    } else if (offset) return unavailable()
    return encode(status, fields, 59)
  } catch { return unavailable() }
}

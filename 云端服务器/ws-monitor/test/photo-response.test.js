// Adapter tests with memory streams only. No sockets or requests to a service.
import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { photoHandler } from '../lib/photo-lab.js'
import { photoSuccess, photoError } from '../lib/photo-response.js'
import { photoBounds } from '../tools/photo-response-bounds.mjs'

const { cases, errors } = photoBounds()
const largest = cases.at(-1), full = JSON.parse(largest.complete.remote.body)
const { device_id: device, upload_id: id } = full
const unavailable = { status: 503, bytes: 28, body: '{"v":1,"code":"unavailable"}' }
const success = (data, op = 'status') => photoSuccess(op, data, data.device_id, id)

function inspect (v) {
  assert.equal(Buffer.byteLength(v.body), v.bytes)
  assert.doesNotMatch(v.body, /[^\x21-\x7e]|\\/)
  const fields = JSON.parse(v.body)
  assert.equal(fields.v, 1)
  assert.equal(JSON.stringify(fields), v.body)
  return fields
}

test('all four success shapes and four sources fit tight bounds, including the uint32 and final-tail edges', () => {
  assert.deepEqual(cases.map(c => [c.stationBytes, c.initial.bytes, c.uploading.bytes, c.received.bytes, c.verifying.bytes,
    ...['remote', 'local', 'scheduled', 'unknown'].map(k => c.complete[k].bytes)]), [
    [11, 150, 155, 154, 155, 475, 468, 472, 473], [19, 158, 163, 162, 163, 483, 476, 480, 481],
    [23, 162, 167, 166, 167, 487, 480, 484, 485], [64, 203, 208, 207, 208, 528, 521, 525, 526]
  ])
  for (const c of cases) {
    for (const v of [c.initial, c.uploading, c.received, c.verifying, ...Object.values(c.complete)]) {
      const r = inspect(v)
      assert.equal(v.status, r.state === 'verifying' ? 202 : 200)
      assert.equal(Object.keys(r).length, r.state === 'complete' ? 20 : 7)
      assert.equal(r.device_id.length, c.stationBytes)
      for (const operation of ['init', 'status', 'chunk', 'complete']) {
        const allowed = operation === 'chunk' ? [c.uploading, c.received].includes(v) :
          operation === 'complete' ? ['complete', 'verifying'].includes(r.state) : true
        assert.deepEqual(success(r, operation), allowed ? v : unavailable)
      }
    }
    assert.equal(JSON.parse(c.uploading.body).next_offset, 109872)
    assert.equal(JSON.parse(c.received.body).next_offset, 110528)
  }
})

test('enumerated error body lengths and exact HTTP status, only four codes include offsets', () => {
  const actual = {}
  for (const v of errors) {
    const r = inspect(v)
    actual[r.code] = [v.status, v.bytes]
    const hasOffset = ['invalid_chunk', 'offset_mismatch', 'chunk_conflict', 'chunk_digest_mismatch'].includes(r.code)
    assert.deepEqual(Object.keys(r), hasOffset ? ['v', 'code', 'next_offset'] : ['v', 'code'])
    if (hasOffset) assert.equal(r.next_offset, 110528)
    assert.deepEqual(photoError({ ...r, statusCode: v.status, message: 'do not echo', secret: 'secret' }), v)
  }
  assert.equal(errors.length, 28)
  assert.deepEqual(actual, {
    invalid_request: [400, 32], invalid_device: [400, 31], invalid_meta: [400, 29], invalid_chunk: [400, 51],
    forbidden: [403, 26], device_mismatch: [403, 32], route_not_found: [404, 32], upload_not_found: [404, 33],
    method: [405, 23], identity_conflict: [409, 34], offset_mismatch: [409, 53], chunk_conflict: [409, 52],
    file_conflict: [409, 30], upload_changed: [409, 31], target_exists: [409, 30], body_size: [413, 26],
    content_type: [415, 29], chunk_digest_mismatch: [422, 59], digest_mismatch: [422, 32], invalid_jpeg: [422, 29],
    pending_limit: [429, 30], verify_busy: [429, 28], transaction_active: [503, 35], damaged_file: [503, 29],
    storage_error: [503, 30], quota_exceeded: [507, 31], storage_full: [507, 29], unavailable: [503, 28]
  })
})

test('unknown errors, unsafe values, extra keys and unsupported representations cannot become a valid receipt', () => {
  for (const patch of [{ v: 2 }, { bytes: 110529 }, { bytes: 0 }, { next_offset: 107 }, { upload_id: 'F'.repeat(32) },
    { upload_id: 'c'.repeat(32) }, { group: 0 }, { photo_id: 2 ** 32 }, { command_id: null }, { captured_at: -1 },
    { captured_at: 1.5 }, { time_valid: false }, { crc32: 'zzzzzzzz' }, { sha256: 'a'.repeat(63) }, { media_epoch: '0'.repeat(32) },
    { device_id: '站' }, { device_id: 'x'.repeat(65) }, { device_id: 'x"a' }, { device_id: 'x\\z' }, { source: 'local' },
    { group_count: 1 }, { chunk_bytes: 2016 }, { slot: 4 }, { width: 640 }, { state: 'uploading' }, { extra: true }, { toJSON: () => full }]) {
    assert.deepEqual(success({ ...full, ...patch }), unavailable)
  }
  for (const name of Object.keys(full)) {
    const missing = { ...full }; delete missing[name]; assert.deepEqual(success(missing), unavailable)
  }
  const accessor = { ...full, get slot () { throw Error('getter not trusted') } }
  assert.deepEqual(success(accessor), unavailable)
  for (const err of [null, Error('secret'), { statusCode: 500, code: 'storage_error' }, { statusCode: 409, code: 'x'.repeat(1000) },
    { statusCode: 409, code: 'offset_mismatch' }, { statusCode: 409, code: 'offset_mismatch', next_offset: 110529 },
    { statusCode: 409, code: 'chunk_conflict', next_offset: 0 }, { statusCode: 404, code: 'route_not_found', next_offset: 5 }]) {
    assert.deepEqual(photoError(err), unavailable)
  }
})

async function simulate (op, outcome, patch = {}) {
  const pieces = op === 'init' ? ['{', '}'] : op === 'chunk' ? [Buffer.alloc(991), Buffer.alloc(17)] : []
  const data = patch.data ?? pieces
  const req = Readable.from(data.map(v => Buffer.from(v)))
  req.url = '/lab/photos/' + (op === 'init' ? op : id + '/' + op)
  req.method = op === 'status' ? 'GET' : 'POST'
  req.headers = { authorization: 'fixture', 'x-offset': '0', 'x-chunk-sha256': 'a'.repeat(64),
    ...(pieces.length ? { 'content-type': op === 'init' ? 'application/json' : 'application/octet-stream',
      'content-length': op === 'init' ? '2' : '1008' } : {}), ...patch.headers }
  req.headersDistinct = patch.distinct
  let calls = 0, headers, status, body
  const res = {
    writeHead (code, fields) { assert.equal(headers, undefined); headers = fields; status = code },
    end (text, encoding) { assert.equal(encoding, 'utf8'); assert.equal(body, undefined); body = text }
  }
  const backend = { [op]: async (...args) => {
    calls++; assert.equal(args[0], device)
    if (op === 'chunk') assert.equal(args[3].length, 1008)
    if (outcome instanceof Error) throw outcome
    return outcome
  } }
  await photoHandler(backend, new Map([['fixture', device]]))(req, res)
  assert.equal(headers['Content-Length'], Buffer.byteLength(body))
  assert.equal(headers['Content-Type'], 'application/json')
  assert.equal(headers['Transfer-Encoding'], undefined); assert.equal(headers['Content-Encoding'], undefined)
  return { status, body, calls }
}

test('in-memory request handler issues a single measured UTF-8 response for each operation and all errors', async () => {
  for (const [op, expected] of [['init', largest.initial], ['chunk', largest.uploading], ['chunk', largest.received],
    ['status', largest.verifying], ['complete', largest.verifying], ['complete', largest.complete.remote],
    ['init', largest.complete.remote], ['status', largest.complete.unknown]]) {
    const { status, body } = expected
    assert.deepEqual(await simulate(op, JSON.parse(body)), { calls: 1, status, body })
  }
  for (const { status, body } of errors) {
    const err = Object.assign(new Error('private message'), { ...JSON.parse(body), statusCode: status })
    assert.deepEqual(await simulate('status', err), { calls: 1, status, body })
  }
  assert.equal((await simulate('status', { ...full, extra: 'redact' })).body, unavailable.body)
})

test('input length and stream mismatches, duplicate headers and transfer coding are rejected before the store', async () => {
  for (const [op, patch, status] of [['init', { headers: { 'content-length': undefined } }, 413],
    ['init', { headers: { 'content-length': '2e0' } }, 413], ['init', { headers: { 'content-length': '2049' } }, 413],
    ['chunk', { data: ['a'] }, 400], ['init', { data: ['{}', ' '] }, 400], ['chunk', { data: [Buffer.alloc(1009)] }, 413], ['status', { headers: { 'content-length': '1' } }, 400],
    ['chunk', { headers: { 'transfer-encoding': 'chunked' } }, 413], ['complete', { headers: { 'transfer-encoding': 'chunked' } }, 400],
    ['status', { headers: { 'content-encoding': 'gzip' } }, 415], ['init', { headers: { origin: '' } }, 403],
    ['chunk', { distinct: { 'content-length': ['1008', '1008'] } }, 400], ['init', { distinct: { authorization: ['a', 'b'] } }, 400]]) {
    const result = await simulate(op, full, patch)
    assert.equal(result.calls, 0); assert.equal(result.status, status)
  }
})

test('decoded body can be split at any byte, with incomplete or false-length prefixes rejected', () => {
  let cuts = 0
  for (const c of cases) {
    const response = c.complete.remote, data = Buffer.from(response.body)
    for (let i = 1; i < response.bytes; i++) {
      const prefix = data.subarray(0, i)
      assert.notEqual(prefix.length, response.bytes)
      assert.throws(() => JSON.parse(prefix.toString()), SyntaxError)
      assert.deepEqual(Buffer.concat([prefix, data.subarray(i)]), data)
      cuts++
    }
    assert.ok(data.length <= 768 && data.length <= 1024)
  }
  assert.equal(cuts, 1969)
})

// Emit length-prefixed binary fixtures to stdout. No sockets or external input.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { hash } from 'node:crypto'
import { seal } from '../Bridge/codec.mjs'

assert.equal(process.permission?.has('net'), false, 'run with --permission without network access')
const records = new URL('../../../../验证记录/', import.meta.url)
const vectors = JSON.parse(readFileSync(new URL('云端_R2_第三次联调_20261216/photo-receipt-vectors.json', records), 'utf8'))
const jpeg = readFileSync(new URL('云端_R2_隔离联调_20261216/vectors/photo-91.jpg', records))
assert(vectors.synthetic && vectors.uploadIdIsAlias && vectors.jpegBytes === 110204 && jpeg.length === 110204)
assert.equal(hash('sha256', jpeg), '945e29311a4676e9e19b668ed40ce2c6a2092e3eb25bbc0cd3fcdabdc57d1e7c')
assert.deepEqual(vectors.cases.map(c => [c.stationBytes, c.init.bytes, c.tail.bytes, c.complete.bytes]),
  [[11,150,154,453], [19,158,162,483], [23,162,166,487], [64,203,207,528]])
const parts = []
function emit (bytes) {
  const b = Buffer.from(bytes), size = Buffer.alloc(4)
  size.writeUInt32LE(b.length)
  parts.push(size, b)
}
emit(jpeg)
emit(hash('sha256', jpeg, 'buffer'))
for (const c of vectors.cases) {
  for (const item of [c.init, c.tail, c.complete]) {
    assert.equal(Buffer.byteLength(item.body), item.bytes)
    emit(item.body) // never reserialize a supplied body
  }
}

// Only the public station goes through the RAM FAT32 fixture. Supply its
// deterministic B and K in advance, using a distinct salt for each boot.
const demo = 'ws_dev_demo', key = Buffer.from(Array.from({ length: 32 }, (_, i) => i))
for (let boot = 0; boot < 32; ++boot) {
  const salt = Buffer.from(Array.from({ length: 16 }, (_, i) => 32 + boot + i))
  const b = Buffer.alloc(22, boot + 1), k = Buffer.alloc(13)
  b.set([66, 1]); b.writeUInt32LE(1797341476, 18)
  k[0] = 75; k.writeUInt32LE(2, 1); k.writeUInt32LE(1, 5)
  emit(seal(demo, key, salt, 1, b)); emit(seal(demo, key, salt, 2, k))
}
const complete = vectors.cases[0].complete.body, meta = JSON.parse(complete)
const progress = JSON.parse(vectors.cases[0].tail.body)
for (let offset = 1008; offset <= 109872; offset += 1008) {
  emit(JSON.stringify({ ...progress, next_offset: offset, state: 'uploading' }))
}
emit(JSON.stringify({ ...progress, state: 'verifying' }))
emit(JSON.stringify(Object.fromEntries(Object.entries(meta).reverse())))
for (const source of ['remote','local','scheduled','unknown']) {
  emit(JSON.stringify({ ...meta,captured_at:source==='remote'?meta.captured_at:0,
    time_valid:source==='remote',source,command_id:source==='remote'?107:null,
    group_count:source==='unknown'?null:4 }))
}
const invalid = []
for (const name of Object.keys(meta)) {
  const copy = { ...meta }; delete copy[name]; invalid.push(JSON.stringify(copy))
}
for (const [k, value] of Object.entries({ v: 2, device_id: 'ws_dev_else', upload_id: 'f'.repeat(32),
  next_offset: 109872, chunk_bytes: 2016, bytes: 110205, media_epoch: 'f'.repeat(32), photo_id: 92,
  group: 503, slot: 1, group_count: 1, captured_at: 0, time_valid: false, width: 640, height: 480,
  crc32: '9173062d', sha256: 'e'.repeat(64), source: 'local', command_id: 108, state: 'received' })) {
  invalid.push(JSON.stringify({ ...meta, [k]: value }))
}
invalid.push(complete.replace('"v":1', '"v":1,"v":1'), complete.replace('"v":1', '"extra":0,"v":1'),
  complete.replace('"v":1', '"v":01'), complete.replace('"v":1', '"v":1.0'),
  complete.replace('"photo_id":91', '"photo_id":4294967387'), complete.replace(':91,', ':"91",'),
  complete.replace(':107,', ':null,'), complete.replace('true', '1'), complete.replace('9173062c', '9173062C'),
  complete.replace(meta.sha256, meta.sha256.slice(1)), complete.replace('"group":', '"gr\\u006fup":'),
  complete.replace('ws_dev_demo', 'ws_dev_demo\0x'), complete.replace('"group":502', '"group":-1'),
  complete.replace('"slot":0', '"slot":0e0'), complete + '{}', complete + '\0', complete.slice(0,-1) + ',}',
  Buffer.concat([Buffer.from(complete), Buffer.from([0xff])]))
for (const body of invalid) { assert.notEqual(body, complete); emit(body) }
console.error('fixture jpeg-bytes=' + jpeg.length + ' response-cases=' + vectors.cases.length + ' negatives=' + invalid.length)
emit('')

// Separate synthetic width fixtures. Never replace the real JPEG digest or
// pass these placeholder completion bodies to the card's successful commit.
const bounds = JSON.parse(readFileSync(new URL('云端_R2_第四次联调_20261216/photo-response-bounds.json', records), 'utf8'))
assert(bounds.synthetic && bounds.errors.length === 28)
assert.deepEqual(bounds.cases.map(c => c.stationBytes), [11,19,23,64])
function sendBody ({ status, bytes, body }) {
  assert.equal(Buffer.byteLength(body), bytes)
  const h = Buffer.alloc(4);h.writeUInt32LE(status);emit(h);emit(body)
}
for (const c of bounds.cases) {
  for (const body of [c.initial,c.uploading,c.received,c.verifying,c.complete.remote,c.complete.local,c.complete.scheduled,c.complete.unknown]) sendBody(body)
}
for (const error of bounds.errors) sendBody(error)
process.stdout.write(Buffer.concat(parts))

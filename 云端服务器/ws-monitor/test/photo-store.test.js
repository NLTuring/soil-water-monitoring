import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { crc32 } from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import jpeg from 'jpeg-js'
import { PhotoStore } from '../lib/photo-store.js'

const device = 'ws_dev_demo', other = 'ws_dev_alt'
const media = '606162636465666768696a6b6c6d6e6f'
const sha = data => createHash('sha256').update(data).digest('hex')
const block = 1008
const captured = 1797341476

function image (width = 1280, height = 960) {
  const data = Buffer.alloc(width * height * 4)
  for (let i = 0; i < data.length; i += 4) {
    data[i + (i < data.length / 2 ? 0 : 2)] = 220
    data[i + 1] = 40
    data[i + 3] = 255
  }
  return jpeg.encode({ width, height, data }, 80).data
}
const original = image()

function meta (data = original, fields = {}) {
  return { v: 1, device_id: device, media_epoch: media, photo_id: 91, group: 502, slot: 0, group_count: null,
    captured_at: captured, time_valid: true, width: 1280, height: 960, bytes: data.length,
    crc32: crc32(data).toString(16).padStart(8, '0'), sha256: sha(data),
    source: 'unknown', command_id: null, chunk_bytes: block, ...fields }
}

function fixture (t, limits) {
  const directory = fs.mkdtempSync(join(tmpdir(), 'a3-photo-test-'))
  const root = join(directory, 'private')
  const dbPath = join(directory, 'test.sqlite')
  let db
  function open () {
    db?.close()
    db = new DatabaseSync(dbPath)
    db.exec('PRAGMA journal_mode=WAL;')
    return new PhotoStore(db, root, limits)
  }
  t.after(() => {
    db?.close()
    fs.rmSync(directory, { recursive: true, force: true })
  })
  return { directory, root, open, store: open(), get db () { return db } }
}

function send (store, id, offset, data = original, station = device) {
  const part = data.subarray(offset, offset + block)
  return store.chunk(station, id, offset, part, sha(part))
}

async function upload (store, data = original, fields = {}) {
  const m = meta(data, fields)
  let reply = await store.init(m.device_id, m)
  for (let i = reply.next_offset; i < data.length; i += block) {
    reply = await send(store, reply.upload_id, i, data, m.device_id)
    assert.equal(reply.next_offset, Math.min(i + block, data.length))
    assert.equal(reply.state, reply.next_offset === data.length ? 'received' : 'uploading')
  }
  return reply.upload_id
}

function fault (statusCode, code, next_offset) {
  return next_offset === undefined ? { statusCode, code } : { statusCode, code, next_offset }
}

test('rc1 resume after a lost chunk, restart, verification, final ACK loss and replayed tail', async t => {
  const f = fixture(t)
  let store = f.store
  const m = meta()
  const init = await store.init(device, m)
  const id = init.upload_id
  assert.match(id, /^[A-Za-z0-9_-]{1,64}$/)
  assert.deepEqual(init, { v: 1, device_id: device, upload_id: id, next_offset: 0, state: 'uploading', chunk_bytes: block, bytes: original.length })
  assert.deepEqual(await store.init(device, Object.fromEntries(Object.entries(m).reverse())), init)
  assert.deepEqual(await store.status(device, id), init)
  await assert.rejects(send(store, id, block), fault(409, 'offset_mismatch', 0))
  await assert.rejects(send(store, id, 1), fault(409, 'offset_mismatch', 0))
  await assert.rejects(store.chunk(device, id, 0, original.subarray(0, 2), sha(original.subarray(0, 2))), fault(400, 'invalid_chunk', 0))
  await assert.rejects(store.chunk(device, id, 0, original.subarray(0, block), '0'.repeat(64)), fault(422, 'chunk_digest_mismatch', 0))
  await send(store, id, 0)
  store = f.open()
  const resumed = await store.status(device, id)
  assert.equal(resumed.next_offset, block)
  assert.deepEqual(await store.init(device, m), resumed)
  assert.deepEqual(await send(store, id, 0), resumed)
  await assert.rejects(send(store, id, 0, Buffer.alloc(block)), fault(409, 'chunk_conflict', block))
  await assert.rejects(store.complete(device, id), fault(409, 'offset_mismatch', block))
  assert.equal(store.list(device).total, 0)
  assert.throws(() => store.read(device, id), fault(404, 'upload_not_found'))
  assert.equal(await upload(store), id)
  store = f.open()
  assert.equal((await store.status(device, id)).state, 'received')
  assert.equal(store.progress(device)[0].next_offset, m.bytes)
  const pending = store.complete(device, id)
  assert.equal((await store.status(device, id)).state, 'verifying')
  assert.equal((await store.complete(device, id)).state, 'verifying')
  assert.equal((await store.init(device, m)).state, 'verifying')
  assert.equal(store.list(device).total, 0)
  const receipt = await pending
  assert.deepEqual(receipt, { ...m, upload_id: id, next_offset: m.bytes, state: 'complete' })
  store = f.open()
  for (const reply of [await store.init(device, m), await store.status(device, id), await store.complete(device, id)]) {
    assert.deepEqual(reply, receipt)
  }
  const tail = Math.floor((m.bytes - 1) / block) * block
  assert.equal((await send(store, id, tail)).state, 'received')
  await assert.rejects(send(store, id, 0, Buffer.alloc(block)), fault(409, 'chunk_conflict', m.bytes))
  assert.deepEqual(store.progress(device), [])
  assert.equal(store.list(device).total, 1)
  assert.deepEqual(store.read(device, id, false), original)
  const small = jpeg.decode(store.read(device, id, true), { tolerantDecoding: false })
  assert.equal(small.width, 320)
  assert.equal(small.height, 240)
  assert.ok(small.data[0] > 180 && small.data[2] < 40)
  assert.ok(small.data.at(-2) > 180 && small.data.at(-4) < 40)
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(f.root).mode & 0o077, 0)
    for (const name of fs.readdirSync(f.root)) assert.equal(fs.statSync(join(f.root, name)).mode & 0o077, 0)
  }
})

test('identity conflicts, invalid metadata, media changes, station boundaries and scoped album', async t => {
  const { store } = fixture(t)
  const id = await upload(store)
  await store.complete(device, id)
  await assert.rejects(store.init(other, meta()), fault(403, 'device_mismatch'))
  for (const fields of [{ v: 2 }, { bytes: 110529 }, { bytes: 0 }, { group: 0 }, { slot: 4 }, { slot: 2, group_count: 1 },
    { photo_id: 2 ** 32 }, { source: 'manual' }, { time_valid: false }, { captured_at: 0 }, { command_id: 0 },
    { width: 640 }, { chunk_bytes: 2016 }, { crc32: '1234ABCD' }, { sha256: 'a' }, { media_epoch: '0'.repeat(32) }, { extra: 1 }]) {
    await assert.rejects(store.init(device, meta(original, fields)), fault(400, 'invalid_meta'))
  }
  for (const fields of [{ photo_id: 92 }, { group: 503 }, { sha256: 'd'.repeat(64) }, { source: 'remote', group_count: 4, command_id: 100 }, { slot: 1 }]) {
    await assert.rejects(store.init(device, meta(original, fields)), fault(409, 'identity_conflict'))
  }
  for (const query of [store.status(other, id), store.complete(other, id), send(store, id, 0, original, other), store.status(device, '../')]) {
    await assert.rejects(query, fault(404, 'upload_not_found'))
  }
  assert.throws(() => store.read(other, id, true), fault(404, 'upload_not_found'))
  assert.equal(store.list(other).total, 0)
  assert.deepEqual(store.progress(other), [])
  const unset = { media_epoch: 'b'.repeat(32), captured_at: 0, time_valid: false }
  const newId = await upload(store, original, unset)
  await store.complete(device, newId)
  const remote = { photo_id: 92, group: 503, slot: 3, group_count: 4, source: 'remote', command_id: 7, captured_at: captured - 5 }
  const olderId = await upload(store, original, remote)
  await store.complete(device, olderId)
  const alt = await upload(store, original, { device_id: other })
  await store.complete(other, alt)
  assert.deepEqual(store.list(device).rows.map(r => r.upload_id), [id, olderId, newId])
  assert.equal(store.list(device, { scope: 'timed' }).total, 2)
  assert.equal(store.list(device, { scope: 'unset' }).rows[0].captured_at, 0)
  assert.equal(store.list(device, { group: 502, media_epoch: media }).total, 1)
  const rows = store.list(device, { from: captured - 5, to: captured }).rows
  assert.equal(rows.length, 1)
  assert.ok(rows[0].received_at > 1e12)
  assert.deepEqual(rows[0], { ...meta(original, remote), upload_id: olderId, received_at: rows[0].received_at })
  assert.equal(store.list(other).total, 1)
  assert.throws(() => store.list(device, { scope: 'anything' }), fault(400, 'invalid_filter'))
  assert.deepEqual(store.read(device, id), original)
})

test('device provenance is consistent within each media group, never inferred across epochs', async t => {
  const { store } = fixture(t)
  const init = fields => store.init(device, meta(original, fields))
  for (const fields of [{ command_id: 107 }, { group_count: 4 }, { source: 'remote', group_count: 4 },
    { source: 'remote', command_id: 107 }, { source: 'local', group_count: 1, command_id: 107 },
    { source: 'scheduled', group_count: 4, command_id: 107 }]) {
    await assert.rejects(init(fields), fault(400, 'invalid_meta'))
  }
  const remote = { source: 'remote', command_id: 107, group_count: 4 }
  const a = await upload(store, original, remote)
  await store.complete(device, a)
  for (const fields of [{ ...remote, command_id: 108 }, { source: 'scheduled', group_count: 4 }, {}]) {
    await assert.rejects(init({ ...fields, slot: 1, photo_id: 92 }), fault(409, 'identity_conflict'))
  }
  await init({ ...remote, slot: 1, photo_id: 92 })
  for (const [letter, source, group_count] of [['b', 'local', 1], ['c', 'scheduled', 4], ['d', 'unknown', null], ['e', 'remote', 4]]) {
    const media_epoch = letter.repeat(32), command_id = source === 'remote' ? 107 : null
    const id = await upload(store, original, { media_epoch, source, command_id, group_count })
    const receipt = await store.complete(device, id)
    assert.notEqual(id, a); assert.equal(receipt.source, source); assert.equal(receipt.command_id, command_id)
    assert.deepEqual(store.list(device, { media_epoch, group: 502 }).rows.map(r => r.upload_id), [id])
  }
  assert.equal(store.list(device, { group: 502 }).total, 5)
})

test('device 110204-byte public vector, both size boundaries and malformed JPEG rejection', async t => {
  const { store } = fixture(t)
  const vector = Buffer.alloc(110204)
  for (let i = 0; i < vector.length; i++) vector[i] = (i * 17 + (i >> 8) + 43) & 255
  assert.equal(meta(vector).crc32, 'e166206f')
  assert.equal(sha(vector), 'b1d84bde2ee10fe6982e948da05a56a8c7e73098fe2d5754f1ec0647267ee505')
  assert.equal(vector.length - 109872, 332)
  const progressive = Buffer.from(original)
  progressive[progressive.indexOf(Buffer.from([255, 192])) + 1] = 194
  const malformed = [vector, image(320, 240), progressive, original.subarray(0, -2),
    Buffer.concat([original, Buffer.from('extra')]), Buffer.concat([original.subarray(0, -2), Buffer.from([0, 255, 217])]),
    Buffer.concat([original.subarray(0, 1200), Buffer.from([255, 217])])]
  let n = 1
  for (const data of malformed) {
    const id = await upload(store, data, { photo_id: n, group: n++ })
    await assert.rejects(store.complete(device, id), fault(422, 'invalid_jpeg'))
    assert.equal((await store.status(device, id)).state, 'received')
  }
  for (const fields of [{ crc32: '00000000' }, { sha256: 'a'.repeat(64) }]) {
    const id = await upload(store, original, { photo_id: n, group: n++, ...fields })
    await assert.rejects(store.complete(device, id), fault(422, 'digest_mismatch'))
  }
  assert.equal(store.list(device).total, 0)
  const padding = 110528 - original.length
  const app = length => {
    const result = Buffer.alloc(length)
    result.writeUInt16BE(0xffe2)
    result.writeUInt16BE(length - 2, 2)
    return result
  }
  const large = Buffer.concat([original.subarray(0, 2), app(50000), app(padding - 50000), original.subarray(2)])
  assert.equal(large.length, 110528)
  const id = await upload(store, large)
  assert.equal((await store.complete(device, id)).state, 'complete')
  assert.deepEqual(store.read(device, id), large)
})

test('declared-byte reservations, bounded per-station progress, disk full and retry without overwriting originals', async t => {
  const f = fixture(t, { stationBytes: original.length, totalBytes: original.length * 2 })
  let store = f.store
  const m = meta()
  const { upload_id: id } = await store.init(device, m)
  assert.equal((await store.init(device, m)).upload_id, id)
  await assert.rejects(store.init(device, { ...m, photo_id: 92, group: 503 }), fault(507, 'quota_exceeded'))
  await store.init(other, { ...m, device_id: other })
  await assert.rejects(store.init('third', { ...m, device_id: 'third' }), fault(507, 'quota_exceeded'))
  f.db.exec('PRAGMA max_page_count=1')
  let offset = 0
  await assert.rejects(async () => {
    while (offset < m.bytes) offset = (await send(store, id, offset)).next_offset
  }, fault(507, 'storage_full'))
  assert.equal((await store.status(device, id)).next_offset, offset)
  store = f.open()
  assert.equal((await store.init(device, m)).next_offset, offset)
  await upload(store)
  const path = join(f.root, id + '.jpg')
  fs.writeFileSync(path, 'keep', { flag: 'wx' })
  await assert.rejects(store.complete(device, id), fault(409, 'file_conflict'))
  assert.equal(fs.readFileSync(path, 'utf8'), 'keep')
  fs.unlinkSync(path)
  const full = t.mock.method(fs, 'linkSync', () => { throw Object.assign(new Error('simulated full disk'), { code: 'ENOSPC' }) })
  await assert.rejects(store.complete(device, id), fault(507, 'storage_full'))
  full.mock.restore()
  assert.equal(store.list(device).total, 0)
  assert.equal((await store.status(device, id)).state, 'received')
  f.db.exec(`CREATE TEMP TRIGGER stop_commit BEFORE UPDATE OF received_at ON a3_photos BEGIN SELECT RAISE(ABORT,'interrupt'); END`)
  await assert.rejects(store.complete(device, id), fault(503, 'storage_error'))
  assert.deepEqual(fs.readFileSync(path), original)
  assert.equal(store.list(device).total, 0)
  store = f.open()
  assert.equal((await store.init(device, m)).state, 'received')
  assert.equal((await store.complete(device, id)).state, 'complete')
  assert.deepEqual(store.read(device, id), original)
  fs.writeFileSync(path, 'damage')
  await assert.rejects(store.status(device, id), fault(503, 'damaged_file'))
  assert.throws(() => store.read(device, id), fault(503, 'damaged_file'))
  const g = fixture(t)
  for (let i = 1; i <= 16; i++) await g.store.init(device, { ...m, photo_id: i, group: i })
  await assert.rejects(g.store.init(device, m), fault(429, 'pending_limit'))
  assert.equal(g.store.progress(device).length, 16)
  assert.equal(g.store.progress(other).length, 0)
})

test('verify capacity is bounded, active transactions cannot acknowledge writes and pagination has no gaps', async t => {
  const { store, db } = fixture(t)
  db.exec('BEGIN')
  await assert.rejects(store.init(device, meta()), fault(503, 'transaction_active'))
  db.exec('ROLLBACK')
  const ids = []
  for (let n = 1; n <= 3; n++) ids.push(await upload(store, original, { photo_id: n, group: n }))
  const first = store.complete(device, ids[0])
  const second = store.complete(device, ids[1])
  await assert.rejects(store.complete(device, ids[2]), fault(429, 'verify_busy'))
  assert.equal((await store.status(device, ids[2])).state, 'received')
  await Promise.all([first, second])
  const third = store.complete(device, ids[2])
  db.exec('BEGIN')
  await assert.rejects(third, fault(503, 'transaction_active'))
  db.exec('ROLLBACK')
  assert.equal((await store.complete(device, ids[2])).state, 'complete')
  // Clone already verified album metadata in the temporary index to exercise
  // pagination independently of codec speed. Identical capture times test ties.
  const copy = db.prepare(`INSERT INTO a3_photos SELECT ?,device_id,media_epoch,?,?,slot,captured_at,
    bytes,json_set(metadata,'$.photo_id',?,'$.group',?),prefix,received_at,thumb_sha FROM a3_photos WHERE upload_id=?`)
  for (let n = 4; n <= 26; n++) copy.run(n.toString(16).padStart(32, '0'), n, n, n, n, ids[0])
  const page1 = store.list(device), page2 = store.list(device, { page: 2 })
  assert.equal(page1.total, 26)
  assert.equal(page1.pages, 2)
  assert.equal(page1.rows.length, 24)
  assert.equal(page2.rows.length, 2)
  assert.equal(new Set([...page1.rows, ...page2.rows].map(r => r.photo_id)).size, 26)
  assert.deepEqual(store.list(device, { page: 3 }), page2)
})

test('photo-only point-in-time backup and isolated restore preserve receipts and exact incomplete offsets', async t => {
  const { directory, store, db } = fixture(t)
  db.exec('CREATE TABLE unrelated(x TEXT)')
  const id = await upload(store)
  const receipt = await store.complete(device, id)
  const m = meta(original, { photo_id: 100, group: 601 })
  const init = await store.init(device, m)
  await send(store, init.upload_id, 0)
  const snapshot = join(directory, 'snapshot')
  const saving = store.backup(snapshot)
  await send(store, init.upload_id, block)
  const saved = await saving
  assert.equal(saved.count, 2)
  await assert.rejects(store.backup(snapshot), fault(409, 'target_exists'))
  await assert.rejects(PhotoStore.restore(snapshot, directory), fault(409, 'target_exists'))
  const target = join(directory, 'restore')
  await assert.rejects(PhotoStore.restore(snapshot, target, 'a'.repeat(64)), fault(422, 'invalid_snapshot'))
  const restored = await PhotoStore.restore(snapshot, target, saved.sha256)
  const cloneDb = new DatabaseSync(restored.dbPath)
  try {
    const clone = new PhotoStore(cloneDb, restored.root)
    assert.equal(cloneDb.prepare("SELECT name FROM sqlite_master WHERE name='unrelated'").get(), undefined)
    assert.deepEqual(clone.list(device), store.list(device))
    assert.deepEqual(await clone.status(device, id), receipt)
    assert.deepEqual(clone.read(device, id), original)
    assert.deepEqual(clone.read(device, id, true), store.read(device, id, true))
    assert.equal((await clone.init(device, m)).next_offset, block)
    assert.equal((await store.init(device, m)).next_offset, 2 * block)
    assert.equal(await upload(clone, original, m), init.upload_id)
    assert.equal((await clone.complete(device, init.upload_id)).state, 'complete')
    assert.equal(store.list(device).total, 1)
    assert.equal(clone.list(device).total, 2)
  } finally { cloneDb.close() }
  const partName = join(snapshot, init.upload_id + '.jpg.part')
  fs.writeFileSync(partName, 'partial')
  const broken = join(directory, 'bad-prefix')
  await assert.rejects(PhotoStore.restore(snapshot, broken), fault(422, 'invalid_snapshot'))
  assert.equal(fs.existsSync(join(broken, 'photos.sqlite')), false)
  await assert.rejects(PhotoStore.restore(snapshot, broken), fault(409, 'target_exists'))
  fs.writeFileSync(join(snapshot, id + '.jpg'), 'tampered')
  await assert.rejects(PhotoStore.restore(snapshot, join(directory, 'corrupt')), fault(422, 'invalid_snapshot'))
  assert.deepEqual(store.read(device, id), original)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32 } from 'node:zlib'
import jpeg from 'jpeg-js'
import { Store } from '../lib/store.js'
import { ActionControl } from '../lib/action-control.js'
import { PhotoStore } from '../lib/photo-store.js'
import { down, open } from '../lib/a3-codec.js'
import { bytes, config, device, edit, key, options, start, up } from '../tools/r2-fixture.mjs'

const block = 1008
const sha = data => createHash('sha256').update(data).digest('hex')
const batch = '1234567800000001'
const sample = slot => ({ boot_id: '12345678', seq: slot + 1, slot, uptime_ms: 10000 * (slot + 1),
  sampled_at: slot ? start - 60 + slot * 10 : 0, time_valid: slot !== 0, valid: true,
  temperature_c: 20 + slot, moisture_pct: 45, ec_us_cm: 310, ph: 7 })

function photo (epoch, color, command, count, captured) {
  const width = 1280, height = 960
  const data = Buffer.alloc(width * height * 4, Buffer.from(color))
  const image = jpeg.encode({ width, height, data }, 80).data
  const meta = { v: 1, device_id: device, media_epoch: epoch.repeat(32), photo_id: 91, group: 502, slot: 0,
    group_count: count, source: 'remote', command_id: command, captured_at: captured, time_valid: true,
    width, height, bytes: image.length, crc32: crc32(image).toString(16).padStart(8, '0'),
    sha256: sha(image), chunk_bytes: block }
  return { image, meta }
}

const remote = photo('a', [200, 20, 10, 255], 100, 4, start - 90)
// A different volume may declare the missing command number. This is not a control result.
const other = photo('b', [10, 20, 200, 255], 101, 1, start + 1)

async function exercise (t, restart) {
  const directory = mkdtempSync(join(tmpdir(), 'r2-unknown-media-'))
  let store, control, photos, owner, salt, challenge, seq, now = start * 1000
  t.after(() => {
    store?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function openStore () {
    store?.close()
    store = new Store(join(directory, 'test.sqlite'))
    control = new ActionControl(store.db, { ...options, now: () => now, challenge: () => bytes(salt[0] + 32) })
    photos = new PhotoStore(store.db, join(directory, 'photos'))
  }
  const decode = frame => open(device, key, frame, salt).plain
  function report (command_id = 0) {
    const frame = up(salt, ++seq, { utc: now / 1000, challenge, command_id, code: command_id ? 12 : 0 })
    const reply = decode(control.receive(device, frame, owner))
    if (!challenge) {
      assert.equal(reply[0], 'B'.charCodeAt(0))
      challenge = reply.subarray(2, 18).toString('hex')
    } else {
      assert.deepEqual(reply, down({ op: 'K', ack_up_seq: seq, actual_version: config.version, command_id }))
    }
  }
  function handshake (generation) {
    owner = {}
    control.connect(device, owner)
    salt = bytes(generation)
    seq = 0
    challenge = null
    report()
    report()
    assert.equal(control.state(device).handshake_verified, true)
    assert.equal(control.state(device).action_ready, false)
  }
  function expectQuery (command_id) {
    assert.deepEqual(decode(control.next(device)), down({ op: 'Q', command_id }))
    assert.equal(control.next(device), null)
  }
  function rejectActions () {
    for (const request of [edit, ...['1', '4', 'L'].map(op => ({ op, request: `new-${op}` }))]) {
      assert.throws(() => control.issue(device, request, 'fixture'), { statusCode: 409, code: 'DEVICE_BUSY' })
    }
  }
  const record = fields => store.record({ deviceId: device, receivedAt: now, clientId: 'demo', direction: 'up',
    topic: 'ws/test/demo/up', qos: 1, dup: false, payload: JSON.stringify({ v: 1, device_id: device, batch, total: 6, ...fields }) })
  const soil = () => ({ status: store.soilBatch(device, batch),
    rows: store.db.prepare('SELECT * FROM soil_history WHERE device_id=? ORDER BY slot').all(device) })
  async function send (id, image, from, until, replay = false) {
    for (let offset = from; offset < until; offset += block) {
      const part = image.subarray(offset, offset + block)
      const reply = await photos.chunk(device, id, offset, part, sha(part))
      assert.equal(reply.next_offset, replay ? image.length : offset + part.length)
    }
  }

  openStore()
  handshake(112)
  expectQuery(0xffffffff)
  report(0xffffffff)
  assert.equal(control.state(device).action_ready, true)
  const prior = restart ? remote : { ...remote, meta: { ...remote.meta, source: 'local', command_id: null } }
  const { upload_id: id } = await photos.init(device, prior.meta)
  const prefix = (restart ? 30 : 3) * block
  assert.ok(prefix < prior.image.length)
  await send(id, prior.image, 0, prefix)
  const partial = await photos.status(device, id)
  assert.equal(partial.next_offset, prefix)
  assert.equal(partial.state, 'uploading')
  for (const slot of [0, 1, 3, 4, 5]) assert.equal(record(sample(slot)), 'reading')
  assert.equal(record({ type: 'soil_end' }).receipt, `S1:${batch}:6:5:5:000000003b`)
  const incomplete = soil()

  const issued = control.issue(device, { op: '1', request: 'lost', ttl_s: 30 }, 'fixture')
  assert.equal(issued.command_id, 101)
  assert.deepEqual(decode(control.next(device)), down(issued)) // Drop this delivery.
  now += restart ? 30000 : 10000
  expectQuery(101)
  if (!restart) report(101) // Explicit UNKNOWN before expiry, or unanswered delivery at expiry.
  const unknown = control.pending(device)
  assert.equal(unknown.state, 'unknown')
  assert.equal(control.active(device).state, 'unknown')
  assert.equal(unknown.command_id, 101)
  assert.equal(unknown.awaiting_confirmation, false)
  rejectActions()

  if (restart) {
    openStore()
    assert.equal(control.state(device).action_ready, false)
    assert.equal(control.next(device), null)
  }
  handshake(144)
  expectQuery(101)
  const active = control.active(device)
  assert.equal(active.state, 'unknown')
  function stillLocked () {
    assert.deepEqual(control.active(device), active)
    assert.deepEqual(control.pending(device), unknown)
    assert.deepEqual(control.list(device), [unknown])
    assert.equal(control.state(device).action_ready, false)
    assert.equal(control.state(device).probe_pending, false)
    assert.equal(control.device(device).next_id, 102)
    assert.equal(control.next(device), null)
  }
  stillLocked()
  assert.deepEqual(soil(), incomplete)
  assert.deepEqual(incomplete.status.missing, [2])
  assert.equal(record(sample(2)), 'reading')
  assert.equal(record({ type: 'soil_end' }).receipt, `S1:${batch}:6:6:6:000000003f`)
  const completeBatch = soil()
  assert.equal(completeBatch.status.unset, 1)
  assert.deepEqual(completeBatch.rows.map(r => r.sampled_at), [null, ...[1, 2, 3, 4, 5].map(i => sample(i).sampled_at)])

  const resumed = await photos.init(device, prior.meta)
  assert.deepEqual(resumed, partial)
  const second = await photos.init(device, other.meta)
  assert.notEqual(second.upload_id, id)
  assert.equal(second.next_offset, 0)
  await send(second.upload_id, other.image, 0, other.image.length)
  const otherReceipt = await photos.complete(device, second.upload_id)
  assert.deepEqual(otherReceipt, { ...other.meta, upload_id: second.upload_id, state: 'complete', next_offset: other.image.length })
  stillLocked()
  assert.deepEqual(await photos.status(device, id), partial)
  await send(id, prior.image, resumed.next_offset, prior.image.length)
  const receipt = await photos.complete(device, id)
  assert.deepEqual(receipt, { ...prior.meta, upload_id: id, state: 'complete', next_offset: prior.image.length })
  stillLocked()

  const album = photos.list(device)
  assert.equal(album.total, 2)
  assert.deepEqual(await photos.init(device, prior.meta), receipt)
  await send(id, prior.image, 0, prior.image.length, true)
  assert.deepEqual(await photos.complete(device, id), receipt)
  stillLocked()
  const sibling = { ...prior.meta, photo_id: 92, slot: 1 }
  const claimed = { source: 'remote', command_id: 101 }
  for (const conflict of [{ ...prior.meta, ...claimed }, { ...sibling, ...claimed },
    { ...sibling, source: 'scheduled', command_id: null }, { ...sibling, source: 'unknown', command_id: null, group_count: null },
    { ...other.meta, source: 'local', command_id: null }]) {
    await assert.rejects(photos.init(device, conflict), { statusCode: 409, code: 'identity_conflict' })
    stillLocked()
  }
  assert.deepEqual(photos.progress(device), [])
  assert.deepEqual(photos.list(device), album)
  assert.deepEqual(await photos.status(device, id), receipt)
  assert.deepEqual(await photos.init(device, other.meta), otherReceipt)
  assert.deepEqual(photos.read(device, id), prior.image)
  assert.deepEqual(photos.read(device, second.upload_id), other.image)
  assert.equal(record(sample(2)), 'duplicate')
  assert.deepEqual(soil(), completeBatch)
  rejectActions()
  stillLocked()
  now += 60000
  expectQuery(101)
  assert.deepEqual(control.pending(device), unknown)
  assert.equal(control.state(device).action_ready, false)
  assert.equal(control.one("SELECT count(*) n FROM r2_audit WHERE device=? AND event='sent'", device).n, 1)
}

test('device UNKNOWN with a new session only queries the old command during photo recovery and S1 repair', t => exercise(t, false))
test('expired delivery stays UNKNOWN across Store reopen, media collisions, full replay and S1 repair', t => exercise(t, true))

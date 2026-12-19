// Standalone, synthetic rc1 examples. Never open an existing output directory.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Store } from '../lib/store.js'
import { Control } from '../lib/control.js'
import { open, parseStatus } from '../lib/a3-codec.js'
import { PhotoStore } from '../lib/photo-store.js'
import { bytes, device, edit, fixed, key, options, start, up } from './r2-fixture.mjs'
import { picture, metadata, sha } from './r2-lab.mjs'

const output = process.argv[2] ? resolve(process.argv[2]) : fs.mkdtempSync(join(tmpdir(), 'ws-vectors-'))
if (process.argv[2]) fs.mkdirSync(output, { mode: 0o700 })
const write = (file, data) => fs.writeFileSync(join(output, file), data, { flag: 'wx' })
const json = (name, obj) => write(name, JSON.stringify(obj, null, 2) + '\n')
const store = new Store(':memory:')
const work = fs.mkdtempSync(join(tmpdir(), 'ws-rc1-images-'))
try {
  let next = 0, salt, seq, current
  const frames = [], requests = [], seen = new Set()
  const c = new Control(store.db, { ...options, challenge: () => bytes(0x90 + next++) })
  c.connect(device, 'lab')
  function trace (label, direction, wire) {
    const upward = direction === 'up'
    const p = open(device, key, wire, upward ? null : salt)
    const saltHex = p.salt.toString('hex')
    const name = `${direction}/${saltHex}/${p.seq}`
    assert.ok(!seen.has(name)); seen.add(name)
    const fields = upward ? parseStatus(p.plain) : undefined
    frames.push({ label, direction, salt: saltHex, seq: p.seq, op: String.fromCharCode(p.plain[0]),
      bytes: wire.length, plain_hex: p.plain.toString('hex'), fields, wire })
    return p.plain
  }
  function status (label, patch = {}, replyLabel = 'K') {
    const wire = up(salt, ++seq, { ...current, ...patch })
    trace(label, 'up', wire)
    return trace(replyLabel, 'down', c.receive(device, wire, 'lab'))
  }
  function handshake (label, base) {
    salt = bytes(0xa0 + next); seq = 0; current = { ...base }
    const b = status(label + '-hello', {}, 'B')
    current.challenge = b.subarray(2, 18).toString('hex')
    status(label + '-echo')
  }
  function issue (p, expected) {
    const task = c.issue(device, p, 'operator')
    requests.push({ before_frame: frames.length + 1, actor: 'operator', input: p, command_id: task.command_id })
    assert.equal(task.command_id, expected)
    trace(`${p.op}(${expected})`, 'down', c.next(device))
  }
  function confirmed () {
    trace('Q(0)', 'down', c.query(device, 0))
    status('idle')
    assert.equal(c.pending(device), null)
  }
  handshake('initial', { last_command_id: 104 })
  issue(edit, 105)
  current.config = { version: 8, ...edit.config }; current.last_command_id = 105
  status('applied', { command_id: 105, command_op: 'C', code: 2, applied_version: 8 })
  confirmed()
  issue({ ...edit, request: 'local-edit', base_version: 8, config: { ...edit.config, minute: [0] } }, 106)
  current.config = { ...current.config, brightness: 55, version: 9 }; current.last_command_id = 106
  status('version-conflict', { command_id: 106, command_op: 'C', code: 5 })
  confirmed()
  const four = { op: '4', request: 'four-107', ttl_s: 300 }
  issue(four, 107)
  current.last_command_id = 107
  const info = { command_id: 107, command_op: '4', task_id: 502, photo_count: 4 }
  status('accepted', { ...info, code: 1 })
  const q = trace('Q(107)', 'down', c.query(device, 107))
  assert.equal(q.toString('hex'), '516b000000')
  const running = { ...info, code: 8, saved_mask: 3 }
  status('2/4', running)
  const base = { config: current.config, boot_id: 0x12345679, last_command_id: 107 }
  handshake('resume-2/4', { ...base, ...running })
  current = { ...base, challenge: current.challenge }
  const done = { ...info, code: 2, saved_mask: 15 }
  status('4/4', done, 'K-dropped')
  assert.equal(c.pending(device).awaiting_confirmation, true)
  status('terminal-reported-again', done)
  confirmed()
  assert.equal(c.issue(device, four, 'operator').state, 'done')
  assert.equal(c.next(device), null)
  trace('Q(107)-history', 'down', c.query(device, 107))
  status('historical-result', done)
  json('control.json', { version: 'A3-Control v1.0-rc1', station: device, test_key_hex: key.toString('hex'),
    fixed_original: fixed, utc: start, requests, frames, history: c.list(device) })

  const photos = new PhotoStore(store.db, work)
  const image = picture(), meta = metadata(image)
  const init = await photos.init(device, meta), id = init.upload_id
  // Normalize only the random transport handle for reproducible exported examples.
  const alias = '0123456789abcdef0123456789abcdef'
  const replies = {}
  const save = (name, r) => { assert.equal(r.upload_id, id); replies[name] = { ...r, upload_id: alias } }
  save('init', init)
  const chunks = []
  async function rejection (name, fn, code) {
    await assert.rejects(fn, e => {
      assert.equal(e.code, code)
      replies[name] = { status: e.statusCode, body: { v: 1, code: e.code, next_offset: e.next_offset } }
      return true
    })
  }
  await rejection('gap', () => photos.chunk(device, id, 1008, image.subarray(1008, 2016), sha(image.subarray(1008, 2016))), 'offset_mismatch')
  for (let i = 0; i < image.length; i += 1008) {
    const data = image.subarray(i, i + 1008), digest = sha(data)
    chunks.push({ offset: i, length: data.length, chunk_sha256: digest })
    const res = await photos.chunk(device, id, i, data, digest)
    if (i === 0) {
      save('first', res)
      const changed = Buffer.from(data); changed[100] ^= 1
      await rejection('different_bytes', () => photos.chunk(device, id, i, changed, sha(changed)), 'chunk_conflict')
    }
    if (res.next_offset === 30240) {
      save('status_after_lost_reply', await photos.status(device, id))
      save('resume_init', await photos.init(device, meta))
    }
    if (res.next_offset === image.length) save('tail', res)
  }
  save('complete', await photos.complete(device, id))
  save('status_after_lost_complete', await photos.status(device, id))
  assert.deepEqual(replies.complete, replies.status_after_lost_complete)
  assert.equal(replies.tail.state, 'received')
  assert.deepEqual(photos.read(device, id), image)
  write('photo-91.jpg', image); write('photo-91.thumb.jpg', photos.read(device, id, true))
  const negative = Buffer.alloc(110204)
  for (let i = 0; i < negative.length; i++) negative[i] = (i * 17 + (i >> 8) + 43) & 255
  const bad = metadata(negative, { photo_id: 92, group: 503, source: 'unknown', command_id: null, group_count: null })
  assert.equal(bad.crc32, 'e166206f'); assert.equal(bad.sha256, 'b1d84bde2ee10fe6982e948da05a56a8c7e73098fe2d5754f1ec0647267ee505')
  const wrong = await photos.init(device, bad)
  for (let i = 0; i < negative.length; i += 1008) {
    const part = negative.subarray(i, i + 1008)
    await photos.chunk(device, wrong.upload_id, i, part, sha(part))
  }
  await rejection('non_jpeg', () => photos.complete(device, wrong.upload_id), 'invalid_jpeg')
  assert.equal(photos.list(device).total, 1)
  json('photos.json', { version: 'A3-Photo v1.0-rc1', upload_id_alias: alias, meta, chunks, replies, negative: bad })
  console.log('Exported', frames.length, 'control frames,', chunks.length, 'image chunks, JPEG and color thumbnail to', output)
  console.log('Synthetic JPEG', meta.bytes, meta.crc32, meta.sha256)
} finally { store.close(); fs.rmSync(work, { recursive: true, force: true }) }

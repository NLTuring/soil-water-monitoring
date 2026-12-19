import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../lib/store.js'
import { PhotoStore } from '../lib/photo-store.js'
import { ActionControl } from '../lib/action-control.js'
import { open } from '../lib/a3-codec.js'
import { bytes, device, edit, key, up, options } from '../tools/r2-fixture.mjs'
import { metadata, picture, sha } from '../tools/r2-lab.mjs'
import { PhotoResumeLab } from '../tools/photo-resume-model.mjs'
import { photoHandler } from '../lib/photo-lab.js'
import { Readable } from 'node:stream'

const image = picture(), meta = metadata(image, { command_id: 99, captured_at: 1797341000 })
function fixture (t) {
  const dir = mkdtempSync(join(tmpdir(), 'ws-media-policy-')), store = new Store(join(dir, 'demo.db'))
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const photos = new PhotoStore(store.db, join(dir, 'images'))
  const c = new ActionControl(store.db, options), owner = {}, challenge = bytes(64).toString('hex')
  c.connect(device, owner)
  const salt = bytes(179)
  const report = (seq, command_id = 0) => c.receive(device, up(salt, seq, { challenge: seq === 1 ? null : challenge,
    command_id, code: command_id ? 12 : 0 }), owner)
  report(1); report(2); c.next(device); report(3, 0xffffffff)
  c.issue(device, { op: '1', request: 'lost' }, 'fixture'); c.next(device); report(4, 101)
  let now = 100
  const grant = { allowed: true, paused: false, revoked: false, first: 91, last: 91, quotaOK: true, site: device,
    media: meta.media_epoch, from: 100, until: 200, generation: 1 }
  const card = { site: device, session: 1, media: meta.media_epoch, index: structuredClone(meta), writable: true,
    markersOK: true, cursorTrusted: true, originOK: true, originalOK: true, next: 91, exactK: true,
    synced: true, active: false, unconfirmed: false, s1Pending: false, remainingMs: 2001, cursor: 90,
    commit (id) { assert.equal(id, this.cursor + 1); this.cursor = id; this.next++ } }
  const lab = new PhotoResumeLab(photos, meta, () => now)
  function rebind () { lab.bind(card.session, grant) }
  rebind()
  function request (op) {
    const part = image.subarray(lab.offset, lab.offset + 1008)
    return lab.request(card, op, part, sha(part))
  }
  async function deliver (op) {
    return lab.receive(card, await request(op))
  }
  async function transfer () {
    await deliver('init')
    while (lab.offset < image.length) await deliver('chunk')
    assert.equal(card.cursor, 90); assert.equal(photos.list(device).total, 0)
    return lab.request(card, 'complete')
  }
  function locked () {
    assert.equal(c.pending(device).state, 'unknown')
    for (const cmd of [edit, ...['L', '1', '4'].map(op => ({ op, request: 'new-' + op }))]) {
      assert.throws(() => c.issue(device, cmd, 'fixture'), /DEVICE_BUSY/)
    }
    assert.equal(c.one("SELECT count(*) n FROM r2_audit WHERE event='sent'").n, 1)
  }
  function renew () {
    c.disconnect(device, owner); c.connect(device, owner)
    const next = bytes(180)
    for (const seq of [1, 2]) c.receive(device, up(next, seq, { challenge: seq === 1 ? null : challenge }), owner)
    assert.equal(open(device, key, c.next(device), next).plain.toString('hex'), '5165000000')
    assert.equal(c.state(device).action_ready, false)
    card.session++; card.exactK = false; rebind()
  }
  return { photos, card, grant, lab, locked, rebind, renew, request, deliver, transfer, clock: n => { now = n } }
}

test('in-memory adapter and actual store: 110 blocks, 332 B tail, 202, duplicate final, and measured error replies', async t => {
  const x = fixture(t), dispatch = photoHandler(x.photos, new Map([['fixture', device]]))
  let upload, chunks = 0
  async function invoke (op, offset = 0, badDigest = false) {
    const body = op === 'init' ? Buffer.from(JSON.stringify(meta)) :
      op === 'chunk' ? image.subarray(offset, offset + 1008) : Buffer.alloc(0)
    const req = Readable.from(body.length ? [body.subarray(0, 17), body.subarray(17)] : [])
    req.method = op === 'status' ? 'GET' : 'POST'
    req.url = '/lab/photos/' + (op === 'init' ? op : upload + '/' + op)
    req.headers = { authorization: 'fixture', 'content-length': String(body.length),
      'content-type': op === 'chunk' ? 'application/octet-stream' : 'application/json',
      'x-offset': String(offset), 'x-chunk-sha256': badDigest ? '0'.repeat(64) : sha(body) }
    const res = { writeHead (code, fields) { this.code = code; this.fields = fields }, end (text) { this.text = text } }
    await dispatch(req, res)
    assert.equal(res.fields['Content-Length'], Buffer.byteLength(res.text))
    assert.ok(res.fields['Content-Length'] <= (res.code >= 400 ? 59 : 528))
    assert.equal(res.fields['Transfer-Encoding'], undefined)
    return { code: res.code, result: JSON.parse(res.text), bytes: res.fields['Content-Length'] }
  }
  const init = await invoke('init'); upload = init.result.upload_id
  assert.equal(init.bytes, 150)
  assert.equal((await invoke('complete')).code, 409)
  for (let offset = 0; offset < image.length; offset += 1008) {
    const piece = await invoke('chunk', offset)
    assert.equal(piece.result.next_offset, Math.min(image.length, offset + 1008))
    assert.equal(piece.result.state, ++chunks === 110 ? 'received' : 'uploading')
    if (chunks === 30) assert.equal((await invoke('init')).result.next_offset, 30240)
  }
  assert.equal(chunks, 110); assert.equal(image.length - 109872, 332)
  const error = await invoke('chunk', 109872, true)
  assert.deepEqual(error, { code: 422, bytes: 59, result: { v: 1, code: 'chunk_digest_mismatch', next_offset: 110204 } })
  const finishing = invoke('complete')
  const busy = await invoke('status')
  assert.equal(busy.code, 202); assert.equal(busy.result.state, 'verifying')
  const result = await finishing
  assert.equal(result.code, 200); assert.equal(result.result.state, 'complete')
  assert.equal(result.bytes, 452) // command 99 is one digit shorter than the public #107 example
  for (const retry of ['status', 'init', 'complete']) assert.deepEqual(await invoke(retry), result)
  assert.equal((await invoke('chunk', 109872)).result.state, 'received')
  assert.deepEqual(x.photos.read(device, upload), image); assert.equal(x.photos.list(device).total, 1)
  x.locked()
})

test('UNKNOWN permits only pre-authorized ranges, with independent station, media, quota and card checks', async t => {
  const { card, grant, lab, photos, locked, rebind } = fixture(t)
  for (const patch of [{ allowed: false }, { paused: true }, { revoked: true }, { first: 92 }, { last: 90 },
    { first: 0 }, { first: '91' }, { last: 91.5 }, { last: 2 ** 32 }, { quotaOK: false }, { quotaOK: 'true' },
    { site: 'other' }, { media: '0'.repeat(32) }, { until: 100 }, { from: 101 }, { from: null }, { until: Infinity },
    ...[0, -1, 1.5, '1', undefined, 2 ** 32].map(generation => ({ generation }))]) {
    const saved = { ...grant }; Object.assign(grant, patch); rebind()
    await assert.rejects(lab.request(card, 'init'), /MEDIA_SCOPE|MEDIA_HOLD/)
    Object.assign(grant, saved)
    if (patch.revoked) grant.generation++
    rebind()
  }
  for (const patch of [{ writable: false }, { markersOK: false }, { cursorTrusted: false }, { originalOK: false },
    { originOK: false }, { next: 92 }, { index: { ...meta, command_id: 101 } }]) {
    await assert.rejects(lab.request({ ...card, ...patch }, 'init'), /RECHECK_MEDIA/)
  }
  for (const patch of [{ s1Pending: true }, { remainingMs: 2000 }, { remainingMs: 0x80000000 },
    { active: true }, { unconfirmed: true }, { synced: false }, { exactK: false }]) {
    assert.equal(await lab.request({ ...card, ...patch }, 'init'), null)
  }
  assert.deepEqual(photos.progress(device), []); locked()
})

test('grant expires at offset 30240 and a revoked response cannot change card cursor or UNKNOWN', async t => {
  const x = fixture(t), { lab, grant, card, photos } = x
  await x.deliver('init')
  for (let i = 0; i < 30; ++i) await x.deliver('chunk')
  const upload = lab.upload
  x.clock(200); await assert.rejects(lab.request(card, 'status'), /MEDIA_HOLD/)
  assert.equal((await photos.status(device, upload)).next_offset, 30240)
  grant.until = 400; grant.generation++
  await assert.rejects(lab.request(card, 'init'), /OLD_SESSION/)
  x.rebind(); await x.deliver('init'); assert.equal(lab.offset, 30240); assert.equal(lab.upload, upload)
  const ready = await x.transfer(); grant.allowed = false
  assert.throws(() => lab.receive(card, ready), /MEDIA_HOLD/)
  assert.equal(card.cursor, 90); assert.equal(photos.list(device).total, 1); x.locked()
  grant.allowed = true; grant.generation++; x.rebind()
  assert.throws(() => lab.receive(card, ready), /STALE_TICKET/)
  assert.equal(await x.deliver('init'), 'complete'); assert.equal(card.cursor, 91)
  assert.deepEqual(photos.read(device, upload), image); assert.equal(photos.list(device).total, 1); x.locked()
})

test('new session drops completed ticket, re-init defers during sampling then commits once without releasing control', async t => {
  const x = fixture(t), { lab, card, photos } = x
  const old = await x.transfer(); x.renew()
  assert.throws(() => lab.receive(card, old), /STALE_TICKET/)
  assert.equal(await lab.request(card, 'init'), null); card.exactK = true
  const current = await lab.request(card, 'init')
  card.remainingMs = 2000; assert.equal(lab.receive(card, current), 'defer')
  await assert.rejects(lab.request(card, 'status'), /PENDING/)
  card.remainingMs = 2001; card.s1Pending = true; assert.equal(lab.receive(card, current), 'defer')
  assert.equal(card.cursor, 90); card.s1Pending = false
  assert.equal(lab.receive(card, current), 'complete'); assert.equal(card.cursor, 91)
  assert.throws(() => lab.receive(card, current), /STALE_TICKET/)
  assert.equal(photos.list(device).total, 1); x.locked()
})

test('known pause, revocation, expiry and scope loss discard even a deferred complete before another request', async t => {
  const x = fixture(t), { lab, card, photos, grant } = x
  const done = await x.transfer(), initial = { ...grant }
  let ticket = done
  for (const patch of [{ paused: true }, { revoked: true }, { allowed: false }, { last: 90 },
    { site: 'other' }, { media: 'a'.repeat(32) }, { quotaOK: false }, { generation: 0 }, { until: 100 }]) {
    card.s1Pending = true
    assert.equal(lab.receive(card, ticket), 'defer')
    Object.assign(grant, patch)
    await assert.rejects(x.request('init'), /MEDIA_HOLD|MEDIA_SCOPE/)
    assert.equal(lab.pending, null); assert.equal(lab.upload, null); assert.equal(card.cursor, 90)
    card.s1Pending = false
    Object.assign(grant, initial)
    assert.throws(() => lab.receive(card, ticket), /STALE_TICKET/)
    await assert.rejects(x.request('init'), /OLD_SESSION/)
    grant.generation = ++initial.generation; x.rebind()
    ticket = await x.request('init')
  }
  card.remainingMs = 2000; assert.equal(lab.receive(card, ticket), 'defer')
  grant.revoked = true; card.remainingMs = 2001
  assert.throws(() => lab.receive(card, ticket), /MEDIA_HOLD/)
  assert.equal(lab.pending, null); assert.equal(card.cursor, 90)
  assert.equal(photos.list(device).total, 1); x.locked()
})

test('known revocation survives rebinding, cannot regress generation or extend a shortened lease', async t => {
  const x = fixture(t), { grant, lab, card, photos } = x
  await x.deliver('init'); await x.deliver('chunk')
  const id = lab.upload
  grant.revoked = true
  await assert.rejects(x.request('status'), /MEDIA_HOLD/)
  grant.revoked = false; card.session++; x.rebind()
  await assert.rejects(x.request('init'), /STALE_GRANT/)
  grant.generation = 3; x.rebind(); await x.deliver('init')
  assert.equal(lab.upload, id); assert.equal(lab.offset, 1008)
  grant.generation = 2; x.rebind(); await assert.rejects(x.request('init'), /STALE_GRANT/)
  grant.generation = 3; grant.until = 120; x.rebind(); await x.deliver('init')
  grant.until = 200; x.rebind(); x.clock(120); await assert.rejects(x.request('init'), /MEDIA_HOLD/)
  grant.generation++; x.rebind(); await x.deliver('init')
  assert.equal(lab.upload, id); assert.equal(photos.progress(device).length, 1)
  assert.equal(card.cursor, 90); x.locked()
})

test('loss of contact never extends the last known window and an unseen revocation is not a local event', async t => {
  const x = fixture(t), { lab, grant, card, photos } = x
  await x.deliver('init')
  const upload = lab.upload, remote = { ...grant, revoked: true }
  lab.disconnect(); x.clock(199)
  await assert.rejects(x.request('status'), /CLEAN_CONNECTION_REQUIRED/)
  lab.reconnected()
  const ticket = await x.request('status') // the fixture has not delivered remote to the device
  assert.equal(remote.revoked, true); assert.equal(grant.revoked, false)
  card.remainingMs = 2000; assert.equal(lab.receive(card, ticket), 'defer')
  grant.until = 400 // no new binding, even a later local deadline cannot renew the claim
  x.clock(200); card.remainingMs = 2001
  assert.throws(() => lab.receive(card, ticket), /MEDIA_HOLD/)
  assert.equal(lab.pending, null); assert.equal(lab.upload, null)
  x.clock(199); await assert.rejects(x.request('init'), /OLD_SESSION/)
  x.clock(201); grant.generation++; x.rebind()
  await x.deliver('init'); assert.equal(lab.upload, upload)
  const inFlight = x.request('chunk')
  grant.revoked = remote.revoked
  await assert.rejects(inFlight, /MEDIA_HOLD/)
  assert.equal(lab.pending, null); assert.equal(lab.upload, null)
  assert.equal((await photos.status(device, upload)).next_offset, 1008)
  assert.equal(card.cursor, 90); x.locked()
})

test('expiry while disconnected stops status and chunk until a fresh claim reopens the same prefix', async t => {
  const x = fixture(t), { lab, grant, photos, card } = x
  await x.deliver('init')
  const upload = lab.upload, status = t.mock.method(photos, 'status')
  grant.until = 150
  const lost = await x.request('chunk')
  lab.disconnect(); grant.until = 200 // cannot undo a known shortening without a fresh claim
  x.clock(150); lab.reconnected()
  for (const op of ['status', 'chunk', 'init']) await assert.rejects(x.request(op), /MEDIA_HOLD|OLD_SESSION/)
  assert.equal(status.mock.callCount(), 0); assert.equal(lab.upload, null)
  assert.throws(() => lab.receive(card, lost), /STALE_TICKET/)
  grant.generation++; x.rebind(); await x.deliver('init')
  assert.equal(lab.upload, upload); assert.equal(lab.offset, 1008)
  assert.equal(card.cursor, 90); x.locked()
})

test('lost init and lost chunk require a clean link, identical init or exact status including a second loss', async t => {
  const x = fixture(t), { lab, card, photos } = x
  const lostInit = await x.request('init'), upload = lostInit.reply.upload_id
  lab.disconnect()
  assert.throws(() => lab.receive(card, lostInit), /STALE_TICKET/)
  await assert.rejects(x.request('init'), /CLEAN_CONNECTION_REQUIRED/)
  lab.reconnected()
  await assert.rejects(x.request('status'), /RECHECK_REQUIRED/)
  await x.deliver('init'); assert.equal(lab.upload, upload); assert.equal(photos.progress(device).length, 1)
  await x.deliver('chunk'); assert.equal(lab.offset, 1008)
  const lostChunk = await x.request('chunk')
  lab.disconnect(); lab.reconnected()
  for (const op of ['init', 'chunk', 'complete']) await assert.rejects(x.request(op), /RECHECK_REQUIRED/)
  const lostStatus = await x.request('status')
  lab.disconnect(); lab.reconnected()
  for (const old of [lostChunk, lostStatus]) assert.throws(() => lab.receive(card, old), /STALE_TICKET/)
  for (const wrong of [0, 3024]) {
    const probe = await x.request('status')
    probe.reply.next_offset = wrong
    assert.throws(() => lab.receive(card, probe), /OFFSET_RECHECK/)
    assert.equal(lab.offset, 1008); await assert.rejects(x.request('chunk'), /RECHECK_REQUIRED/)
  }
  await x.deliver('status'); assert.equal(lab.offset, 2016); assert.equal(lab.upload, upload)
  lab.disconnect(); lab.reconnected()
  const forged = await x.request('status'); forged.reply.next_offset += 1008
  assert.throws(() => lab.receive(card, forged), /OFFSET_RECHECK/)
  await x.deliver('status'); assert.equal(lab.offset, 2016)
  assert.equal(card.cursor, 90); x.locked()
})

test('a late result from the broken transport cannot consume a fresh status ticket', async t => {
  const x = fixture(t), { lab, card } = x
  await x.deliver('init')
  const late = x.request('chunk') // PhotoStore has written the prefix but request is still awaiting the reply
  lab.disconnect(); lab.reconnected()
  const status = x.request('status')
  await assert.rejects(late, /STALE_TICKET/)
  assert.equal(lab.receive(card, await status), 'uploading'); assert.equal(lab.offset, 1008)
  assert.equal(card.cursor, 90); x.locked()
})

test('a chunk lost before storage allows only the unchanged prefix then one retry', async t => {
  const x = fixture(t), { lab, photos, card } = x
  await x.deliver('init'); await x.deliver('chunk')
  const chunk = t.mock.method(photos, 'chunk')
  chunk.mock.mockImplementationOnce(async () => { throw new Error('LINK_LOST') })
  await assert.rejects(x.request('chunk'), /LINK_LOST/)
  await assert.rejects(x.request('status'), /CLEAN_CONNECTION_REQUIRED/)
  lab.reconnected(); await assert.rejects(x.request('chunk'), /RECHECK_REQUIRED/)
  await x.deliver('status'); assert.equal(lab.offset, 1008)
  await x.deliver('chunk'); assert.equal(lab.offset, 2016)
  assert.equal(chunk.mock.callCount(), 2); assert.equal(photos.progress(device)[0].next_offset, 2016)
  assert.equal(card.cursor, 90); x.locked()
})

test('generation or session change during recovery requires fresh authorization and same-identity init', async t => {
  const x = fixture(t), { lab, grant, card, photos } = x
  await x.deliver('init')
  const upload = lab.upload
  for (const change of [() => grant.generation++, () => card.session++]) {
    await x.request('chunk'); lab.disconnect(); change(); lab.reconnected()
    await assert.rejects(x.request('status'), /OLD_SESSION/)
    assert.equal(lab.upload, null); await assert.rejects(x.request('init'), /OLD_SESSION/)
    x.rebind(); await assert.rejects(x.request('status'), /INIT_REQUIRED/)
    await x.deliver('init'); assert.equal(lab.upload, upload)
  }
  assert.equal(lab.offset, 2016); assert.equal(photos.progress(device).length, 1)
  assert.equal(card.cursor, 90); x.locked()
})

test('lost tail and lost completion recover via status, commit exactly once and retain UNKNOWN', async t => {
  const x = fixture(t), { lab, card, photos } = x
  await x.deliver('init')
  while (lab.offset < 109872) await x.deliver('chunk')
  const tail = await x.request('chunk')
  lab.disconnect(); lab.reconnected()
  assert.equal(await x.deliver('status'), 'received'); assert.equal(lab.offset, 109872 + 332)
  const done = await x.request('complete')
  lab.disconnect(); assert.equal(card.cursor, 90); x.locked()
  lab.reconnected(); await assert.rejects(x.request('complete'), /RECHECK_REQUIRED/)
  const recovered = await x.request('status')
  for (const old of [tail, done]) assert.throws(() => lab.receive(card, old), /STALE_TICKET/)
  assert.equal(lab.receive(card, recovered), 'complete'); assert.equal(card.cursor, 91)
  assert.throws(() => lab.receive(card, recovered), /STALE_TICKET/)
  await assert.rejects(x.request('init'), /RECHECK_MEDIA/)
  assert.deepEqual(photos.read(device, done.upload), image); assert.equal(photos.list(device).total, 1); x.locked()
})

test('volume or origin changes after upload stop final confirmation, preserve the original and allow verified recovery', async t => {
  const x = fixture(t), { lab, card, photos } = x
  const done = await x.transfer(); card.markersOK = false
  assert.throws(() => lab.receive(card, done), /RECHECK_MEDIA/)
  card.markersOK = true
  const conflict = await lab.request(card, 'init')
  conflict.reply.command_id = 101
  assert.throws(() => lab.receive(card, conflict), /IDENTITY_CONFLICT/)
  await assert.rejects(photos.init(device, { ...meta, source: 'unknown', group_count: null, command_id: null }), { code: 'identity_conflict' })
  assert.equal(card.cursor, 90); x.locked()
  assert.equal(await x.deliver('init'), 'complete'); assert.equal(card.cursor, 91)
  assert.deepEqual(photos.read(device, done.reply.upload_id), image); x.locked()
})

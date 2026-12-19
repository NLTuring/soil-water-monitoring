// Only the public, synthetic fifth-round transcript and FileStation's local queue.
// Frame numbers below are one-based. Compare the actual queued ciphertext, even
// for frame 11, whose delivery to the simulated device was lost.
import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { open, seal } from '../lib/a3-codec.js'
import { createControl } from '../lib/control-dispatch.js'
import { PermitControl } from '../lib/permit-control.js'
import { device, key, options, statusBody } from '../tools/r2-fixture.mjs'
import { FileStation, epoch, order, start, enrollment, frame } from '../tools/r2-next-fixture.mjs'
import { grantRequest, matchExtension } from '../tools/gnss-wire-model.mjs'
import { op, confirmation, offer } from '../lib/gnss-codec.js'

const cache = 'UPDATE OF reply ON r2_session'
const grant = x => x.control.ledger.byCommand(device, epoch, 105)

function take (x, n) {
  assert.equal(frame(n).direction, 'down')
  assert.equal(x.sent.length, 1, `expected only frame ${n} (${frame(n).op})`)
  const packet = x.sent.shift()
  assert.equal(packet.wire, frame(n).wire, `frame ${n}`)
  return packet.done
}

function station (t, through) {
  const x = new FileStation()
  t.after(() => x.close())
  assert.ok(x.control instanceof PermitControl)
  x.attach()
  x.replay(1, 4)
  assert.equal(x.issue().command_id, 105)
  x.queue.kick(device)
  x.replay(5, through)
  assert.deepEqual(x.errors, [])
  return x
}

// Include transient session fields, all audits and the external tip. A ledger
// digest alone deliberately omits the receipt cache and retirement state.
function snapshot (x) {
  const tables = x.db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name GLOB 'r2_*'").all()
  const rows = Object.fromEntries(tables.map(({ name }) => [name, x.db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]))
  return { rows, tip: x.anchor.read(device), published: x.sent.map(p => p.wire) }
}

function abort (x, at, attempt) {
  const before = snapshot(x)
  x.db.exec(`CREATE TEMP TRIGGER fault AFTER ${at} BEGIN SELECT RAISE(ABORT,'injected failure'); END`)
  try { attempt() } finally { x.db.exec('DROP TRIGGER fault') }
  assert.equal(x.db.isTransaction, false)
  assert.deepEqual(snapshot(x), before)
}

function recoverUplink (x, n, at) {
  const f = frame(n)
  x.ms = f.elapsed_ms
  abort(x, at, () => assert.throws(() => x.receive(f.wire), /injected failure/))
  x.receive(f.wire)
  const committed = snapshot(x)
  x.receive(f.wire) // duplicate while the first callback is still outstanding
  assert.deepEqual(snapshot(x), committed)
  take(x, n + 1)()
  take(x, n + 1)()
}

function checkBound (x) {
  const row = grant(x)
  assert.deepEqual([row.local, row.n, row.status, row.original], [459, 464, 2, frame(15).plain_hex])
  assert.equal(x.control.ledger.station(device).cursor, 465)
  assert.deepEqual(x.control.ledger.verify(device), x.anchor.read(device))
  assert.deepEqual(x.counts(), { sent: 1, numbers: 1, reserved: 1, bound: 1, accepted: 0, confirmed: 0, review: 0 })
  assert.equal(x.sent.length, 0)
  assert.deepEqual(x.errors, [])
}

for (const [stage, n, at] of [
  ['selection consumption', 10, "INSERT ON r2_audit WHEN NEW.event='selection_confirmed'"],
  ['selection receipt', 10, cache],
  ['allocation after cursor advance', 15, 'INSERT ON r2_permit'],
  ['reservation receipt after savepoint release', 15, cache],
  ['binding', 17, "INSERT ON r2_audit WHEN NEW.event='permit_bound'"],
  ['binding receipt after savepoint release', 17, cache],
  ['revision after binding and caching', 17, 'UPDATE OF revision ON r2_permit_station']
]) {
  test(`SQLite abort at ${stage} rolls back all rows and retries the exact uplink once`, t => {
    const x = station(t, n - 1)
    recoverUplink(x, n, at)
    x.replay(n + 2, 18)
    checkBound(x)
    assert.equal(x.control.one("SELECT count(*) n FROM r2_audit WHERE event='selection_confirmed'").n, 1)
  })
}

test('L counter abort rolls back the order, sent audit and retries before the queue reschedules the original L', t => {
  const x = station(t, 10), finish = take(x, 11)
  abort(x, 'UPDATE OF dn ON r2_session', () => {
    finish()
    assert.deepEqual(x.errors.splice(0), ['R2 scheduler unavailable'])
  })
  assert.equal(x.control.pending(device).sent_at, null)
  x.tick(0)
  x.replay(12, 18)
  checkBound(x)
})

function stopped (x, reason) {
  const s = x.control.state(device)
  assert.equal(s.permit_enabled, true)
  assert.equal(s.permit_review, reason)
  assert.equal(s.selection_confirmed, false)
  assert.equal(s.action_ready, false)
  assert.throws(() => x.control.issue(device, { ...order, request: 'another-L' }, 'fixture'), { code: 'PERMIT_REVIEW' })
  assert.equal(x.control.next(device), null)
  x.queue.kick(device)
  assert.equal(x.sent.length, 0)
}

for (const [stage, n, cas] of [['L publication', 10, false], ['grant readback', 14, true]]) {
  test(`external authority failure after SQLite commit at ${stage} withholds the frame and survives reopen`, t => {
    const x = station(t, n), prior = x.anchor.read(device)
    let observed
    // Even a reported success is insufficient if the independent read still returns the old tip.
    x.anchor.compareAndSet = (id, before, after) => {
      observed = { id, before, after, inTransaction: x.db.isTransaction }
      return cas
    }
    if (n === 10) {
      take(x, 11)()
      assert.deepEqual(x.errors, ['R2 scheduler unavailable'])
      assert.equal(x.control.active(device).state, 'sent')
    } else {
      assert.throws(() => x.receive(frame(15).wire), { code: 'RECOVERY_REQUIRED' })
      assert.equal(grant(x).n, 464)
      assert.throws(() => x.receive(frame(15).wire), { code: 'RECOVERY_REQUIRED' })
    }
    const { revision, digest } = x.control.ledger.station(device)
    assert.equal(revision, prior.revision + 1)
    assert.deepEqual(observed, { id: device, before: prior, after: { revision, digest }, inTransaction: false })
    assert.deepEqual(x.anchor.read(device), prior)
    stopped(x, 'RECOVERY_REQUIRED')
    const counts = x.counts()
    x.reopen(); x.attach(); x.tick(10701)
    stopped(x, 'RECOVERY_REQUIRED')
    assert.deepEqual(x.counts(), counts)
  })
}

test('quarantine also stops a bound g still queued behind the reservation callback', t => {
  const x = station(t, 15), finish = take(x, 16)
  x.receive(frame(17).wire)
  assert.equal(grant(x).status, 2)
  assert.equal(x.sent.length, 0)
  const { salt, seq, plain } = open(device, key, frame(17).wire)
  x.anchor.compareAndSet = () => false
  const retry = seal(device, key, salt, seq + 1, plain, true)
  assert.throws(() => x.receive(retry), { code: 'RECOVERY_REQUIRED' })
  finish()
  assert.deepEqual(x.sent.map(p => open(device, key, p.wire, salt).plain.toString('hex')), [],
    'a quarantined queue must withhold the earlier bound receipt')
  stopped(x, 'RECOVERY_REQUIRED')
})

// Snapshot a live WAL database before graceful close can retire the session.
function backup (x) {
  const path = join(x.dir, 'snapshot.sqlite')
  x.db.prepare('VACUUM INTO ?').run(path)
  return path
}

test('live restart retires old salt and cache, recovers 105/459/464 and retries failed terminal and release K transactions', t => {
  const x = station(t, 18)
  checkBound(x)
  x.replay(19, 21)
  assert.equal(x.control.pending(device).state, 'unknown')
  assert.equal(x.control.session(device).reply, frame(21).wire)
  x.file = backup(x)
  x.reopen()
  assert.equal(x.control.session(device), undefined)
  const old = x.control.one('SELECT * FROM r2_session WHERE salt=?', frame(1).salt)
  assert.deepEqual([old.phase, old.last_frame, old.reply, old.up, old.dn], ['retired', null, null, 9, 12])
  x.attach()
  for (const n of [1, 10, 17, 20]) assert.throws(() => x.receive(frame(n).wire), { code: 'STALE_SESSION' })
  x.replay(22, 34)
  checkBound(x)
  assert.equal(x.control.state(device).action_ready, false)
  assert.equal(x.control.pending(device).state, 'unknown')
  recoverUplink(x, 35, cache)
  assert.equal(x.control.pending(device).state, 'accepted')
  recoverUplink(x, 37, cache)
  assert.equal(x.control.pending(device).awaiting_confirmation, true)
  x.tick(11500)
  assert.equal(x.sent.length, 0)
  x.replay(39, 39)
  recoverUplink(x, 40, cache)
  assert.equal(x.control.pending(device), null)
  const result = x.control.get(device, order.request)
  assert.deepEqual([result.state, result.event_id, result.expiry], ['interrupted', '000001d0-1', start + 30])
  assert.deepEqual(x.counts(), { sent: 1, numbers: 1, reserved: 1, bound: 1, accepted: 1, confirmed: 1, review: 0 })
  // The queue runs the scheduler when K completes. After recovery this salt
  // still lacks its own readiness proof, so only a fresh probe may follow.
  const salt = Buffer.from(frame(41).salt, 'hex')
  assert.deepEqual(x.sent.map(p => open(device, key, p.wire, salt).plain.toString('hex')), ['51ffffffff'])
  x.sent.shift().done()
  assert.equal(x.sent.length, 0)
  assert.deepEqual(x.control.ledger.verify(device), x.anchor.read(device))
})

for (const failure of ['old backup', 'edited mapping', 'missing mapping', 'missing external tip']) {
  test(`reopen rejects ${failure} without recreating authority or allocating another number`, t => {
    const x = station(t, 14)
    const old = failure === 'old backup' && backup(x)
    x.replay(15, 18)
    checkBound(x)
    if (old) x.file = old
    if (failure === 'edited mapping') x.db.exec('UPDATE r2_permit SET local=460 WHERE local=459')
    if (failure === 'missing mapping') x.db.exec('DELETE FROM r2_permit WHERE local=459')
    if (failure === 'missing external tip') x.anchor.tips.delete(device)
    const tip = x.anchor.read(device)
    x.reopen(); x.attach()
    const before = snapshot(x)
    stopped(x, 'RECOVERY_REQUIRED')
    assert.throws(() => x.receive(frame(22).wire), { code: 'PERMIT_REVIEW' })
    assert.throws(() => x.receive(frame(17).wire), { code: 'RECOVERY_REQUIRED' })
    assert.deepEqual(x.anchor.read(device), tip)
    assert.deepEqual(snapshot(x), before)
    assert.equal(x.counts().numbers, old ? 0 : 1)
  })
}

test('policy revocation before the final v callback persists and missing configuration cannot select legacy delivery', t => {
  const x = station(t, 10), finish = take(x, 11)
  x.control.ledger.changePolicy(device, 8, 0)
  finish()
  stopped(x, 'REVOKED')
  assert.throws(() => x.control.ledger.changePolicy(device, 7, 3), { code: 'STALE_POLICY' })
  x.reopen(); x.attach()
  stopped(x, 'REVOKED')
  assert.throws(() => x.receive(frame(22).wire), { code: 'PERMIT_REVIEW' })
  assert.equal(x.control.pending(device).sent_at, null)
  assert.equal(x.counts().sent, 0)
  x.queue.close()
  const c = createControl(x.store, options, () => start * 1000)
  assert.ok(c instanceof PermitControl)
  assert.equal(c.state(device).permit_review, 'RECOVERY_REQUIRED')
  assert.throws(() => c.issue(device, order, 'fixture'), { code: 'PERMIT_REVIEW' })
  assert.equal(c.next(device), null)
})

test('unchanged request is idempotent, changed actor, TTL or G request time cannot rewrite the original binding', t => {
  const x = station(t, 21)
  const original = grant(x), sent = x.control.one('SELECT * FROM r2_permit_order')
  x.reopen(); x.attach()
  x.replay(22, 32)
  assert.equal(x.issue().command_id, 105)
  for (const [request, actor] of [[order, 'other'], [{ ...order, ttl_s: 31 }, 'fixture']]) {
    assert.throws(() => x.control.issue(device, request, actor), { code: 'IDEMPOTENCY_CONFLICT' })
  }
  const { salt, seq, plain } = open(device, key, frame(33).wire)
  plain.writeUInt32LE(start + 1, 33)
  x.receive(seal(device, key, salt, seq, plain, true))
  const error = open(device, key, x.sent.shift().wire, salt).plain
  assert.equal(error.toString('hex'), '65010202cb01000069000000d001000006000000')
  assert.equal(x.control.one('SELECT original FROM r2_permit_conflict').original, plain.toString('hex'))
  assert.deepEqual(grant(x), original)
  assert.deepEqual(x.control.one('SELECT * FROM r2_permit_order'), sent)
  assert.equal(x.counts().review, 1)
  x.reopen(); x.attach()
  stopped(x, 'IDENTITY_CONFLICT')
  assert.equal(x.control.pending(device).state, 'unknown')
  assert.deepEqual(grant(x), original)
})

const remote = { epoch, local: 459, cmd: 105, requested: start }
function uplink (x, plain) {
  const s = x.control.session(device), salt = Buffer.from(s.salt, 'hex'), seq = s.up + 1
  x.receive(seal(device, key, salt, seq, plain, true))
  const reply = x.sent.shift()
  assert(reply)
  const body = open(device, key, reply.wire, salt).plain
  reply.done()
  return plain[0] === 71 ? matchExtension(plain, seq, body) : body
}

function startFresh (x, boot) {
  x.attach()
  const salt = Buffer.alloc(16, boot), status = { state_epoch: epoch, boot_id: boot, last_command_id: 104, utc: start }
  x.receive(seal(device, key, salt, 1, statusBody(status), true))
  const packet = x.sent.shift()
  const challenge = open(device, key, packet.wire, salt).plain.toString('hex', 2, 18)
  packet.done()
  const report = patch => uplink(x, statusBody({ ...status, challenge, ...patch }))
  assert.equal(report({})[0], 75)
  const query = () => {
    const packet = x.sent.shift(), q = open(device, key, packet.wire, salt).plain
    packet.done(); assert.equal(q[0], 81)
    const command_id = q.readUInt32LE(1)
    report({ command_id, code: 12 })
    return command_id
  }
  const recovering = x.control.active(device)?.sent_at != null
  if (recovering) assert.equal(query(), 105)
  const selection = uplink(x, offer(epoch, 3))
  const u = selection.readUInt32LE(20), d = x.control.ledger.session(device, salt.toString('hex')).selection_dn
  if (!recovering) assert.equal(query(), 0xffffffff)
  assert.equal(uplink(x, confirmation(epoch, selection[3], u, d))[0], 118)
  return report
}

test('fresh authentication after withdrawal never revives an old unsent L, and its TTL stays fixed', t => {
  const x = station(t, 10)
  const done = take(x, 11)
  x.control.ledger.changePolicy(device, 8, 0); done()
  x.control.ledger.changePolicy(device, 9, 1)
  x.reopen(); startFresh(x, 3)
  assert(x.control.state(device).selection_confirmed && x.control.state(device).action_ready)
  assert.equal(x.sent.length, 0); assert.equal(x.counts().sent, 0)
  x.tick(30000)
  assert.equal(x.control.get(device, order.request).state, 'expired')
  assert.equal(x.control.pending(device), null)
})

test('re-approved station cannot publish a grant bound under a previous generation', t => {
  const x = station(t, 18), original = grant(x)
  x.control.ledger.changePolicy(device, 8, 0)
  x.control.ledger.changePolicy(device, 9, 3)
  x.reopen(); startFresh(x, 3)
  const first = uplink(x, grantRequest(op.query, { ...remote, n: 464 }))
  assert.deepEqual(first, { error: 'REVIEW' })
  const second = uplink(x, grantRequest(op.query, { ...remote, n: 464 }))
  assert.deepEqual(second, first)
  assert.equal(x.counts().review, 1)
  stopped(x, 'REVIEW')
  assert.deepEqual(grant(x), original); assert.equal(x.counts().accepted, 0)
})

test('first authenticated echo with a different epoch or high records a durable hold even with no r2_device', t => {
  for (const patch of [{ state_epoch: '33'.repeat(16) }, { last_command_id: 103 }, { last_command_id: 105 }]) {
    const x = new FileStation(); t.after(() => x.close()); x.attach()
    const salt = Buffer.alloc(16, 7)
    const status = { state_epoch: epoch, last_command_id: 104, utc: start, ...patch }
    x.receive(seal(device, key, salt, 1, statusBody(status), true))
    const packet = x.sent.shift(), challenge = open(device, key, packet.wire, salt).plain.toString('hex', 2, 18)
    packet.done()
    x.receive(seal(device, key, salt, 2, statusBody({ ...status, challenge }), true))
    assert.equal(x.sent.length, 0); assert(!x.control.device(device)); assert(!x.control.session(device))
    x.reopen(); x.attach()
    assert.equal(x.control.ledger.review(device), 'STATION_IDENTITY')
    const observed = JSON.parse(x.control.one('SELECT original FROM r2_permit_conflict').original)
    assert.deepEqual([observed.state_epoch, observed.last_command_id], [status.state_epoch, status.last_command_id])
    assert.equal(x.counts().review, 1)
    assert.throws(() => x.receive(frame(1).wire), { code: 'PERMIT_REVIEW' })
  }
})

test('Q first and absent pin the request across a second restart, with no number consumed', t => {
  const x = station(t, 14)
  x.reopen(); startFresh(x, 3)
  assert.deepEqual(uplink(x, grantRequest(op.reserve, remote)), { error: 'QUERY_FIRST' })
  assert.deepEqual(uplink(x, grantRequest(op.query, remote)), { status: 0, n: 0 })
  x.reopen(); startFresh(x, 4)
  assert.deepEqual(uplink(x, grantRequest(op.query, { ...remote, local: 460 })), { error: 'COMMAND_CONFLICT' })
  stopped(x, 'COMMAND_CONFLICT')
  assert.equal(x.counts().numbers, 0); assert.equal(x.counts().sent, 1); assert.equal(grant(x), undefined)
})

test('reported known n missing from an otherwise consistent station never produces absent or a fresh grant', t => {
  const x = station(t, 14)
  assert.deepEqual(uplink(x, grantRequest(op.query, { ...remote, n: 464 })), { error: 'NUMBER_MISMATCH' })
  assert.deepEqual(uplink(x, grantRequest(op.query, { ...remote, n: 464 })), { error: 'NUMBER_MISMATCH' })
  x.reopen(); x.attach(); stopped(x, 'NUMBER_MISMATCH')
  assert.equal(x.counts().numbers, 0)
  assert.equal(x.control.one('SELECT n FROM r2_permit_conflict').n, 464)
})

test('reported task different from the bound n stops before K and preserves durable evidence', t => {
  const x = station(t, 21)
  x.reopen(); x.attach(); x.replay(22, 34)
  const { salt, seq, plain } = open(device, key, frame(35).wire)
  plain.writeUInt32LE(459, 57)
  x.receive(seal(device, key, salt, seq, plain, true))
  stopped(x, 'RESULT_MAPPING'); assert.equal(x.counts().accepted, 0)
  x.reopen(); stopped(x, 'RESULT_MAPPING')
  assert.equal(grant(x).n, 464); assert.equal(x.control.one('SELECT n FROM r2_permit_conflict').n, 459)
})

test('no fresh reservation or binding at the exact original deadline, QUERY still returns the old state', t => {
  for (const exists of [false, true]) {
    const x = station(t, exists ? 16 : 14)
    x.ms = 30000
    const req = exists ? { ...remote, n: 464 } : remote
    assert.deepEqual(uplink(x, grantRequest(exists ? op.confirm : op.reserve, req)), { error: 'EXPIRED' })
    // A due command may independently schedule a Q(105).
    const q = x.sent.shift()
    assert.equal(open(device, key, q.wire, Buffer.from(frame(1).salt, 'hex')).plain.toString('hex'), '5169000000')
    q.done()
    assert.deepEqual(uplink(x, grantRequest(op.query, req)), { status: +exists, n: exists ? 464 : 0 })
    assert.equal(x.counts().bound, 0); assert.equal(x.counts().numbers, +exists)
    assert.equal(x.control.pending(device).state, 'unknown')
  }
})

test('history and exclusions skip occupied numbers, cancelled local grants never recycle, exhausted cursor never wraps', t => {
  const x = new FileStation({ enroll: false }); t.after(() => x.close())
  x.db.prepare('INSERT INTO location_tasks(device_id,event_id,first_received_at) VALUES(?,?,?)').run(device, 'fffffffc-1', 1)
  x.control.ledger.enroll(device, { ...enrollment, highestN: 0xfffffffb, excluded: [0xfffffffd] })
  startFresh(x, 3)
  const local = (verb, id, n = 0) => uplink(x, grantRequest(verb, { epoch, local: id, requested: start, n }))
  assert.deepEqual(local(op.cancel, 450), { status: 3, n: 0 })
  assert.deepEqual(local(op.reserve, 450), { status: 3, n: 0 })
  assert.deepEqual(local(op.reserve, 451), { status: 1, n: 0xfffffffe })
  assert.deepEqual(local(op.cancel, 451, 0xfffffffe), { status: 3, n: 0xfffffffe })
  assert.deepEqual(local(op.reserve, 452), { status: 1, n: 0xffffffff })
  assert.deepEqual(local(op.confirm, 452, 0xffffffff), { status: 2, n: 0xffffffff })
  assert.deepEqual(local(op.cancel, 452, 0xffffffff), { error: 'TOO_LATE' })
  assert.deepEqual(local(op.reserve, 453), { error: 'EXHAUSTED' })
  x.reopen(); stopped(x, 'EXHAUSTED')
  assert.equal(x.control.ledger.station(device).cursor, 0x100000000); assert.equal(x.counts().numbers, 2)
})

function location (x, reason = 'timeout') {
  return x.store.record({ deviceId: device, clientId: 'fixture', topic: 'demo/up', direction: 'up', qos: 1,
    receivedAt: start * 1000 + 10800, payload: JSON.stringify({ v: 1, type: 'location', device_id: device,
      event_id: '000001d0-1', status: 'no_fix', reason }) })
}
const timeoutDigest = 'ca011bc627b66af08953b3000c19abde54a40f5450d9af6002955d070d52a5aa'
function reference (x, patch) {
  return x.control.ledger.recordReference(device, { tip: x.anchor.read(device), generation: 7,
    expiry: start + 30, confirm: frame(17).plain_hex, digest: timeoutDigest, ...patch })
}

test('reference requires the latest revision, original confirm, local identity, reviewed generation and exact expiry', t => {
  const x = station(t, 21), old = x.anchor.read(device)
  assert.equal(location(x).kind, 'location')
  const now = x.anchor.read(device)
  assert.equal(now.revision, old.revision + 1)
  assert.equal(location(x).kind, 'location_duplicate')
  assert.deepEqual(x.anchor.read(device), now)
  const other = grantRequest(op.confirm, { ...remote, local: 460, n: 464 }).toString('hex')
  for (const patch of [{ tip: old }, { tip: { ...now, digest: '0'.repeat(64) } }, { generation: 8 },
    { expiry: start + 31 }, { confirm: frame(15).plain_hex }, { confirm: other }, { digest: '0'.repeat(64) }]) {
    assert.throws(() => reference(x, patch), /STALE_REFERENCE|REFERENCE_BINDING|INVALID_REFERENCE/)
    assert.equal(grant(x).reference, null); assert.deepEqual(x.anchor.read(device), now)
  }
  reference(x, { digest: '1'.repeat(64) })
  assert.throws(() => reference(x), /REFERENCE_CONFLICT/)
  x.reopen()
  const pending = x.control.pending(device)
  assert.deepEqual([pending.state, pending.observation.state, pending.observation.reason], ['unknown', 'review', 'DIGEST'])
})

test('lost authority invalidates an already verified display even before the next uplink', t => {
  const x = station(t, 21)
  location(x); reference(x)
  assert.equal(x.control.pending(device).observation.state, 'verified')
  x.anchor.tips.delete(device)
  const task = x.control.pending(device)
  assert.deepEqual([task.permit.review, task.observation.state, task.observation.reason],
    ['RECOVERY_REQUIRED', 'review', 'RECOVERY_REQUIRED'])
  stopped(x, 'RECOVERY_REQUIRED')
})

test('restoring a clean snapshot taken immediately before the first observation conflict cannot hide review', t => {
  const x = station(t, 21)
  location(x); reference(x)
  assert.equal(x.control.pending(device).observation.state, 'verified')
  const prior = x.anchor.read(device), old = backup(x)
  assert.equal(location(x, 'gnss_error'), 'location_conflict')
  assert.equal(x.anchor.read(device).revision, prior.revision + 1)
  assert.equal(x.control.pending(device).observation.reason, 'CONFLICT')
  x.file = old; x.reopen(); x.attach()
  stopped(x, 'RECOVERY_REQUIRED')
  assert.equal(x.control.pending(device).observation.reason, 'RECOVERY_REQUIRED')
  assert.throws(() => location(x), /RECOVERY_REQUIRED/)
})

test('G2.1 write abort and post-commit authority failure both withhold saved, only the former rolls back', t => {
  const x = station(t, 21), old = x.anchor.read(device)
  x.db.exec("CREATE TEMP TRIGGER no_location AFTER INSERT ON location_events BEGIN SELECT RAISE(ABORT,'no location'); END")
  assert.throws(() => location(x), /no location/)
  assert.equal(x.control.one('SELECT count(*) n FROM messages').n, 0)
  assert.equal(x.control.one('SELECT count(*) n FROM location_tasks').n, 0)
  assert.deepEqual(x.anchor.read(device), old)
  x.db.exec('DROP TRIGGER no_location')
  x.anchor.compareAndSet = () => false
  assert.throws(() => location(x), /RECOVERY_REQUIRED/)
  assert.equal(x.control.one('SELECT count(*) n FROM messages').n, 1)
  assert.equal(x.control.one('SELECT count(*) n FROM location_events').n, 1)
  x.reopen(); stopped(x, 'RECOVERY_REQUIRED')
})

test('correct station and command with a changed boot on the same salt persist a hold and suppress older queued success', t => {
  const x = station(t, 15), done = take(x, 16)
  x.receive(frame(17).wire)
  const { plain, salt, seq } = open(device, key, frame(20).wire)
  plain.writeUInt32LE(2, 10)
  x.receive(seal(device, key, salt, seq, plain, true))
  done(); stopped(x, 'STATION_IDENTITY')
  x.reopen(); stopped(x, 'STATION_IDENTITY')
  assert.equal(x.counts().accepted, 0); assert.equal(grant(x).n, 464)
})

test('an independently lost tip while a success waits in the queue stops that callback without another uplink', t => {
  const x = station(t, 15), done = take(x, 16)
  x.receive(frame(17).wire)
  x.anchor.tips.delete(device)
  done(); stopped(x, 'RECOVERY_REQUIRED')
  assert.deepEqual(x.errors, ['R2 scheduler unavailable'])
})

// The server consumes only authenticated uplinks. The simulated peer never
// updates a cloud selection, counter, or delivery record by callback.
import test from 'node:test'
import assert from 'node:assert/strict'
import { open, seal } from '../lib/a3-codec.js'
import { device, key, statusBody } from '../tools/r2-fixture.mjs'
import { op, state } from '../tools/gnss-permit-model.mjs'
import { grantRequest, offer, matchExtension } from '../tools/gnss-wire-model.mjs'
import { SelectionFixture, epoch, order, selectionVectors, start } from '../tools/gnss-selection-vectors.mjs'

const remote = { epoch, requested: start, local: 459, cmd: 105 }
const lost = { dropDown: true }
const terminal = { command_id: 105, command_op: 'L', task_id: 464, last_command_id: 105, code: 7, reason: 10 }
function lab (t, policy) {
  const x = new SelectionFixture(policy)
  t.after(() => x.close())
  x.connect()
  return x
}
const next = x => x.cloud.next(device)
const route = (x, frame) => x.cloud.receive(device, frame, x.owner)
const count = (x, table) => x.cloud.one(`SELECT count(*) n FROM ${table}`).n
function held (x) {
  assert.equal(next(x), null)
  assert.equal(x.cloud.pending(device).sent_at, null)
  assert.equal(x.cloud.pending(device).state, 'queued')
  assert.equal(x.audit.sent ?? 0, 0)
  assert.equal(count(x, 'orders'), 0)
}
function checkSingle (x) {
  assert.equal(x.audit.sent, 1)
  assert.equal(count(x, 'orders'), 1)
  assert.equal(x.cloud.one('SELECT expiry FROM orders WHERE cmd=105').expiry, start + 30)
  assert.equal(x.cloud.device(device).next_id, 106)
}
function negotiate (x) { x.propose(); x.confirm() }
function lostAfterOrder (x) {
  x.propose(); x.query(); x.queue()
  const dropped = x.confirm(lost)
  x.deliverL()
  assert.equal(x.job.phase, 'waiting')
  assert.equal(x.job.intent, false)
  assert.throws(() => x.grant(op.reserve), /WAIT_CONFIRMATION/)
  assert.throws(() => x.admit(), /NO_START/)
  assert.equal(count(x, 'grants'), 0); checkSingle(x)
  return dropped
}
function bind (x) {
  assert.deepEqual(x.grant(op.reserve), { status: state.reserved, n: 464 })
  assert.deepEqual(x.grant(op.confirm), { status: state.bound, n: 464 })
}

test('41 authenticated frames: V proof after interleaved Q, lost last v, recovered binding, exactly one L and one simulated start', () => {
  const v = selectionVectors()
  assert.equal(v.frames.length, 41)
  assert.equal(v.audit.sent, 1); assert.equal(v.starts, 1); assert.equal(v.expiry, start + 30)
  assert.equal(v.audit.selection_confirmed, 2); assert.equal(v.audit.interrupted, 1); assert.equal(v.audit.confirmed, 1)
  const seq = new Map()
  for (const f of v.frames) {
    const up = f.direction === 'up', salt = Buffer.from(f.salt, 'hex')
    const actual = open(device, key, f.wire, up ? null : salt)
    const id = f.salt + f.direction
    assert.equal(f.seq, (seq.get(id) ?? 0) + 1); seq.set(id, f.seq)
    assert.equal(actual.seq, f.seq); assert.deepEqual(actual.salt, salt)
    assert.equal(actual.plain.toString('hex'), f.plain_hex)
    assert.equal(seal(device, key, salt, f.seq, actual.plain, up), f.wire)
    assert.ok(f.bytes <= (up ? 320 : 63))
  }
  assert.equal(seq.size, 4)
  const [proof, receipt, l, retry] = v.frames.slice(9, 13)
  assert.equal(proof.plain_hex, '56010103111111111111111111111111111111110300000003000000')
  assert.equal(receipt.plain_hex, '760101031111111111111111111111111111111105000000')
  assert.deepEqual([proof.bytes, proof.seq, receipt.bytes, receipt.seq, receipt.lost], [89, 5, 62, 6, true])
  assert.deepEqual([l.op, l.seq, retry.op, retry.seq], ['L', 7, 'V', 6])
  assert.equal(retry.plain_hex, proof.plain_hex); assert.notEqual(retry.wire, proof.wire)
})

test('Q alone or an old peer cannot open migrated L, direct G and the historical observer are rejected', t => {
  for (const policy of [{}, { peer: false }, { migrated: false }, { generation: 0 }]) {
    const x = lab(t, policy)
    x.query(); assert.equal(x.cloud.state(device).action_ready, true)
    x.queue(); held(x)
    assert.throws(() => x.cloud.observeSelection(device, 'fixture'), /WIRE_CONFIRMATION_REQUIRED/)
    assert.throws(() => x.send(grantRequest(op.reserve, { ...remote, cmd: 0 })), /NO_SUITE|SELECTION_REKEY/)
    x.advance(30000); assert.equal(next(x), null)
    assert.equal(x.cloud.get(device, order.request).state, 'expired')
    assert.equal(count(x, 'grants'), 0)
  }
})

test('lost choice, higher Q and late v: no install, no second offer with the same salt, TTL unchanged', t => {
  const x = lab(t), choice = x.propose(3, lost)
  assert.equal(route(x, choice.frame), choice.wire)
  x.query(); x.queue(); held(x)
  assert.throws(() => x.install(x.deliver(choice.wire)), /STALE_DOWN/)
  assert.throws(() => x.confirm(), /REKEY/)
  assert.throws(() => x.send(offer(epoch, 3)), /SELECTION_REKEY/)
  assert.throws(() => route(x, choice.frame), /SEQUENCE/)
  x.advance(10000); x.connect(); negotiate(x); x.query()
  assert.equal(x.deliverL().expiry, start + 30); checkSingle(x)
})

test('P binds the actual selection, U and D even when their counters differ and intervening K replaces the cache', t => {
  const x = lab(t, { caps: 1 })
  x.query(); const choice = x.propose()
  assert.equal(choice.seq, 5); assert.equal(x.installed.caps, 1)
  const u = x.proposal.up, d = x.installed.dn
  assert.deepEqual([u, d], [4, 5])
  x.report(); x.queue(); held(x)
  for (const offset of [1, 2, 3, 4, 19, 20, 23, 24, 27]) {
    const bad = x.evidence(); bad[offset] ^= 2
    assert.throws(() => x.send(bad), /WRONG_SELECTION/)
  }
  assert.throws(() => x.send(x.evidence().subarray(0, 27)), /NO_SELECTION/)
  assert.throws(() => x.send(Buffer.concat([x.evidence(), Buffer.of(0)])), /NO_SELECTION/)
  assert.equal(x.cloud.suite(device).consumed, 0); held(x)
  const p = x.confirm()
  assert.equal(p.plain.readUInt32LE(20), x.up)
  assert.equal(x.audit.selection_confirmed, 1); x.deliverL(); checkSingle(x)
})

test('lost proof and newer S: only fresh P works, old P cannot be replayed, Q is independently required', t => {
  const x = lab(t)
  x.propose(); const missing = x.confirm({ dropUp: true })
  x.query(); x.queue(); held(x)
  assert.throws(() => route(x, missing.frame), /SEQUENCE/)
  x.confirm(); x.deliverL(); checkSingle(x)
  const y = lab(t); negotiate(y); y.queue()
  assert.equal(y.cloud.state(device).action_ready, false)
  assert.equal(y.cloud.pending(device).sent_at, null)
  y.query(); y.deliverL(); checkSingle(y)
})

test('exact P reuses the cached bytes and one audit, application retry uses new P, only its v completes the exchange', t => {
  const x = lab(t)
  x.propose(); const old = x.confirm(lost), before = x.cloud.session(device)
  assert.equal(route(x, old.frame), old.wire); assert.deepEqual(x.cloud.session(device), before)
  const altered = x.evidence(); altered[3] = 1
  assert.throws(() => route(x, seal(device, key, x.salt, x.up, altered, true)), /SEQUENCE_REUSE/)
  const newer = x.confirm(lost)
  assert.throws(() => x.accept(x.deliver(old.wire).plain), /UNMATCHED_RECEIPT/)
  assert.equal(x.confirmed, false)
  x.accept(x.deliver(newer.wire).plain); assert.equal(x.confirmed, true)
  assert.equal(x.audit.selection_confirmed, 1)
  assert.throws(() => x.confirm(), /ALREADY_CONFIRMED/)
})

test('both clocks have a 10000 ms exclusive deadline; a committed agreement outlives the proof window', t => {
  const x = lab(t); x.propose(); const pending = x.confirm({ dropUp: true })
  x.advance(10000); assert.throws(() => route(x, pending.frame), /SELECTION_TIMEOUT/)
  assert.equal(x.cloud.suite(device).consumed, 0)
  const y = lab(t), delayed = y.propose(3, lost)
  y.advance(10000); assert.throws(() => y.install(y.deliver(delayed.wire)), /NO_SELECTION/)
  const z = lab(t); z.propose(); z.query(); z.queue(); z.advance(9999); z.confirm()
  z.advance(10001); z.deliverL(); checkSingle(z)
  const rollback = lab(t); rollback.advance(20); rollback.propose(); const proof = rollback.confirm({ dropUp: true })
  rollback.advance(-1); assert.throws(() => route(rollback, proof.frame), /SELECTION_TIMEOUT/)
})

test('proof commit rollback includes both counters, reply cache, first audit and consumed state', t => {
  const x = lab(t); x.propose(); x.query(); x.queue()
  const before = x.cloud.session(device), p = x.confirm({ dropUp: true })
  x.db.exec("CREATE TEMP TRIGGER fail_reply BEFORE UPDATE OF reply ON r2_session BEGIN SELECT RAISE(ABORT,'no cache'); END")
  assert.throws(() => route(x, p.frame), /no cache/)
  assert.deepEqual(x.cloud.session(device), before)
  assert.equal(x.cloud.suite(device).consumed, 0); assert.equal(x.audit.selection_confirmed, undefined); held(x)
  x.db.exec('DROP TRIGGER fail_reply')
  x.accept(x.deliver(route(x, p.frame)).plain); x.deliverL(); checkSingle(x)
})

test('first L counter write failure rolls back sent state, order, in-session marker and audit', t => {
  const x = lab(t); negotiate(x); x.query(); x.queue()
  const before = x.cloud.session(device)
  x.db.exec("CREATE TEMP TRIGGER fail_send BEFORE UPDATE OF dn ON r2_session BEGIN SELECT RAISE(ABORT,'dn unavailable'); END")
  assert.throws(() => next(x), /dn unavailable/)
  assert.equal(x.audit.sent, undefined); assert.equal(count(x, 'orders'), 0); assert.equal(count(x, 'sent_in_session'), 0)
  assert.equal(x.cloud.pending(device).sent_at, null); assert.deepEqual(x.cloud.session(device), before)
  x.db.exec('DROP TRIGGER fail_send'); x.deliverL(); checkSingle(x)
})

test('loss of review, migration, mask, permission generation or peer after proof latches a hold until a fresh salt', t => {
  for (const patch of [{ peer: false }, { migrated: false }, { caps: 1 }, { caps: 2 }, { generation: 2 }, { immediate: true }, null]) {
    const x = lab(t); negotiate(x); x.query(); x.queue()
    const initial = { ...x.policy }
    if (patch) Object.assign(x.policy, patch)
    else x.db.exec('UPDATE station SET reviewed=0')
    held(x)
    Object.assign(x.policy, initial); x.db.exec('UPDATE station SET reviewed=1'); held(x)
    x.connect(); x.query(); held(x); negotiate(x); x.deliverL(); checkSingle(x)
  }
})

test('wrong connection, same salt identity change, previous selection and prior proof cannot authorize a new session', t => {
  const x = lab(t), owner = x.owner
  x.propose(); const proof = x.confirm({ dropUp: true })
  x.connect(); x.propose()
  assert.throws(() => x.cloud.receive(device, proof.frame, owner), /DISCONNECTED/)
  assert.throws(() => route(x, proof.frame), /NO_SESSION/)
  x.confirm(); x.query(); x.queue()
  assert.throws(() => x.report({ boot_id: 2 }), /CURRENT_IDENTITY_CHANGED/); held(x)
  x.connect(); x.query(); held(x)
  assert.throws(() => x.send(statusBody({ state_epoch: '33'.repeat(16), boot_id: 1, challenge: x.challenge })), /CURRENT_IDENTITY_CHANGED/)
  held(x)
})

test('RTC, storage, advertised L capability and original TTL are rechecked at dispatch after both proofs', t => {
  for (const patch of [{ flags: 2 }, { clock_source: 2 }, { flags: 32 }, { caps: 13 }, { utc: start + 61 }]) {
    const x = lab(t); negotiate(x); x.query(); x.queue(); x.report(patch)
    // A station that lost proof may send a read-only Q, never L.
    const frame = next(x)
    if (frame) assert.equal(open(device, key, frame, x.salt).plain[0], 81)
    assert.equal(x.audit.sent, undefined); assert.equal(x.cloud.pending(device).sent_at, null)
  }
  const x = lab(t); negotiate(x); x.query(); x.queue(); x.advance(30000)
  assert.equal(next(x), null); assert.equal(x.cloud.get(device, order.request).state, 'expired')
  assert.equal(x.audit.sent, undefined)
})

test('lost final v with L already delivered: storage waits, P retry with original references, G only after exact ack', t => {
  const x = lab(t), dropped = lostAfterOrder(x)
  assert.equal(route(x, dropped.frame), dropped.wire)
  assert.throws(() => x.deliver(dropped.wire), /STALE_DOWN/)
  x.advance(701); x.confirm(); assert.equal(x.audit.selection_confirmed, 1)
  bind(x); x.admit(); assert.equal(x.starts, 1); checkSingle(x)
  assert.throws(() => x.admit(), /NO_START/)
  assert.equal(x.cloud.pending(device).event_id, '000001d0-1')
})

test('server restart between L and first G: query absent first, reject changed identity and bind once within original TTL', t => {
  const x = lab(t); lostAfterOrder(x); x.advance(10000)
  assert.throws(() => x.confirm(), /REKEY/)
  x.restart(); x.connect(); x.query(105); negotiate(x)
  assert.equal(x.cloud.state(device).action_ready, false)
  assert.deepEqual(x.grant(op.reserve), { error: 'QUERY_FIRST' })
  assert.deepEqual(x.grant(op.query), { status: state.absent, n: 0 })
  const changed = grantRequest(op.reserve, { ...remote, requested: start + 1 })
  assert.deepEqual(matchExtension(changed, x.up + 1, x.send(changed).plain), { error: 'IDENTITY_CONFLICT' })
  bind(x); checkSingle(x); assert.equal(x.job.expiry, start + 30)
  assert.equal(x.cloud.pending(device).state, 'unknown'); assert.equal(x.starts, 0)
  x.admit(); assert.equal(x.starts, 1); assert.equal(x.cloud.pending(device).state, 'accepted')
})

test('late receipt and expired original L after restart cannot create a grant or silently release UNKNOWN', t => {
  const x = lab(t); const dropped = lostAfterOrder(x); x.advance(10000)
  assert.throws(() => x.accept(open(device, key, dropped.wire, x.salt).plain), /UNMATCHED_RECEIPT/)
  x.advance(20000); x.restart(); x.connect(); x.query(105); negotiate(x)
  assert.equal(x.grant(op.query).status, state.absent)
  assert.equal(x.grant(op.reserve).error, 'EXPIRED'); assert.equal(count(x, 'grants'), 0)
  assert.equal(x.cloud.pending(device).state, 'unknown'); checkSingle(x)
  x.report({ ...terminal, code: 9, task_id: 0, reason: 0 })
  assert.equal(x.cloud.pending(device).awaiting_confirmation, true)
  assert.equal(x.grant(op.reserve).error, 'REVIEW')
  x.advance(800); x.query(0); assert.equal(x.cloud.pending(device), null); assert.equal(x.starts, 0)
})

test('original bound permit survives new salt and service restore while action_ready is false, only the terminal handshake releases', t => {
  const x = lab(t); negotiate(x); x.query(); x.queue(); x.deliverL(); bind(x)
  x.advance(10000); x.query(105); x.restart(); x.connect(undefined, 2); x.query(105)
  assert.equal(x.cloud.suite(device), undefined)
  assert.throws(() => x.send(grantRequest(op.query, { ...remote, n: 464 })), /NO_SUITE/)
  negotiate(x); assert.equal(x.cloud.state(device).action_ready, false)
  assert.deepEqual(x.grant(op.query), { status: state.bound, n: 464 })
  assert.equal(x.cloud.pending(device).state, 'unknown'); assert.equal(count(x, 'grants'), 1)
  assert.throws(() => x.cloud.issue(device, { request: 'repeat', op: '4' }, 'fixture'), /DEVICE_BUSY/)
  assert.throws(() => x.report({ ...terminal, task_id: 460 }), /L_MISMATCH/)
  x.report(terminal); x.advance(799); assert.equal(next(x), null)
  x.advance(1); x.query(0); assert.equal(x.cloud.pending(device), null)
  assert.equal(x.cloud.get(device, order.request).state, 'interrupted')
  assert.equal(x.cloud.get(device, order.request).event_id, '000001d0-1'); checkSingle(x)
})

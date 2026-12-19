import test from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../lib/store.js'
import { ActionControl } from '../lib/action-control.js'
import { open } from '../lib/a3-codec.js'
import { bytes, device, key, options, up, edit } from '../tools/r2-fixture.mjs'

const MAX = 0xffffffff
const four = { op: '4', request: 'four', ttl_s: 30 }
const busy = { command_id: 101, command_op: '4', photo_count: 4, code: 4, reason: 8 }
const done = { ...busy, last_command_id: 101, code: 2, reason: 0, saved_mask: 15, task_id: 502 }
function lab (t) {
  const store = new Store(':memory:')
  t.after(() => store.close())
  let at = options.now(), c, owner, salt, challenge, seq, generation = 120, fields
  const reopen = () => {
    c = new ActionControl(store.db, { ...options, challenge: () => bytes(generation + 32), now: () => at })
    owner = {}; c.connect(device, owner)
  }
  reopen()
  const make = patch => up(salt, ++seq, { ...fields, utc: Math.floor(at / 1000), challenge, ...patch })
  const receive = frame => c.receive(device, frame, owner)
  const decode = frame => frame && open(device, key, frame, salt).plain
  const report = patch => decode(receive(make(patch)))
  const next = () => decode(c.next(device))
  function handshake (patch = {}) {
    salt = bytes(generation++); seq = 0; challenge = null; fields = patch
    challenge = report().subarray(2, 18).toString('hex')
    return report()
  }
  const proof = (id = MAX, patch) => report({ command_id: id, code: 12, ...patch })
  function probe (id = MAX) {
    const q = next()
    assert.equal(q[0], 81); assert.equal(q.readUInt32LE(1), id)
  }
  function ready () {
    handshake(); probe(); proof(); assert.equal(c.state(device).action_ready, true)
  }
  return { get c () { return c }, get owner () { return owner }, db: store.db,
    advance: ms => { at += ms }, reopen, handshake, ready, probe, report, proof, make, receive, next,
    issue: (p = four) => c.issue(device, p, 'fixture'), state: () => c.state(device), pending: () => c.pending(device) }
}

test('K alone, heartbeats, Q(0), unrelated UNKNOWN and malformed proof never release an action', t => {
  const x = lab(t)
  x.handshake(); x.issue(); x.probe()
  assert.equal(x.state().probe_pending, true)
  assert.equal(x.state().handshake_verified, true)
  x.c.query(device, 0); x.report(); x.proof(98)
  for (const patch of [{ reason: 1 }, { command_op: 'C' }, { task_id: 7 }]) x.proof(MAX, patch)
  assert.equal(x.state().action_ready, false); assert.equal(x.next(), null)
  assert.throws(() => x.c.query(device, MAX), { code: 'UNKNOWN_QUERY' })
  assert.throws(() => x.c.query(device, 101), { code: 'UNKNOWN_QUERY' })
  const frame = x.make({ command_id: MAX, code: 12 })
  assert.throws(() => x.c.receive(device, frame, {}), { code: 'DISCONNECTED' })
  const k = x.receive(frame); assert.equal(x.receive(frame), k)
  assert.equal(x.state().action_ready, true); assert.equal(x.state().last_command_id, 100)
  assert.notEqual(x.state().command_id, MAX); assert.equal(x.c.device(device).next_id, 102)
  assert.equal(x.c.list(device).length, 1); assert.equal(x.pending().sent_at, null)
  assert.equal(x.next()[0], 52); assert.equal(x.next(), null)
})

test('10 second deadline is exclusive, late proof gets K but cannot extend queued TTL', t => {
  const x = lab(t)
  x.handshake(); const original = x.issue(); x.probe()
  x.advance(10000); assert.equal(x.proof().readUInt32LE(9), MAX)
  assert.equal(x.state().action_ready, false); x.probe(MAX - 1)
  x.proof(); assert.equal(x.next(), null)
  x.advance(20000); x.probe(MAX - 2); x.proof(MAX - 2)
  assert.equal(x.next(), null); assert.equal(x.pending(), null)
  const expired = x.issue()
  assert.equal(expired.expiry, original.expiry); assert.equal(expired.state, 'expired'); assert.equal(expired.sent_at, null)
})

test('fresh salt, owner replacement, restart, stale heartbeat and hour expiry invalidate proof', t => {
  const x = lab(t)
  x.ready(); const old = x.make({ command_id: MAX, code: 12 })
  x.handshake(); assert.throws(() => x.receive(old), { code: 'STALE_SESSION' })
  assert.equal(x.state().action_ready, false); x.probe(); x.proof()
  x.c.connect(device, {}); assert.equal(x.state().action_ready, false)
  x.reopen(); x.ready(); x.reopen(); assert.equal(x.state().action_ready, false)
  x.ready(); x.advance(180000); assert.equal(x.state().action_ready, false)
  x.report(); x.issue(); x.probe(MAX - 1); assert.equal(x.pending().sent_at, null)
  x.proof(MAX - 1); x.advance(3600000)
  assert.equal(x.state().action_ready, false); assert.equal(x.next(), null)
  assert.throws(() => x.report(), { code: 'SESSION_EXPIRED' })
})

test('boot or epoch change on live salt retires it, different challenge cannot prove readiness', t => {
  for (const patch of [{ boot_id: 1234 }, { state_epoch: bytes(201).toString('hex') }]) {
    const x = lab(t)
    x.handshake(); x.probe()
    assert.throws(() => x.proof(MAX, { challenge: bytes(55).toString('hex') }), { code: 'WRONG_CHALLENGE' })
    assert.equal(x.state().action_ready, false); x.proof(); x.issue()
    assert.throws(() => x.report(patch), { code: 'CURRENT_IDENTITY_CHANGED' })
    assert.equal(x.next(), null); assert.equal(x.state().action_ready, false)
    assert.equal(x.pending().sent_at, null)
  }
})

test('probe K commit rollback, storage recovery, capability, RTC and config rechecked before send', t => {
  const x = lab(t)
  x.handshake(); x.issue(edit); x.probe()
  x.db.exec("CREATE TRIGGER no_k BEFORE UPDATE OF dn ON r2_session BEGIN SELECT RAISE(ABORT,'offline'); END")
  assert.throws(() => x.proof(), /offline/); assert.equal(x.state().action_ready, false)
  x.db.exec('DROP TRIGGER no_k')
  x.proof(MAX, { flags: 32 }); assert.equal(x.next(), null); assert.equal(x.state().action_ready, false)
  x.report(); x.probe(MAX - 1); x.proof(MAX - 1, { caps: 8 }); assert.equal(x.next(), null)
  x.report({ clock_source: 2 }); assert.equal(x.next(), null)
  x.report({ config: { version: 8, brightness: 55 } }); assert.equal(x.next(), null)
  assert.equal(x.c.get(device, edit.request).state, 'version_conflict')
})

test('unconfirmed terminal on reconnect precedes probing and Q(0) must see exact watermark', t => {
  const x = lab(t)
  x.ready(); x.issue(); x.next(); x.report(done)
  x.handshake(done); x.advance(799); assert.equal(x.next(), null)
  x.advance(1); x.probe(0)
  assert.equal(x.pending().awaiting_confirmation, true)
  assert.throws(() => x.issue(edit), { code: 'DEVICE_BUSY' })
  x.report({ command_id: 0, command_op: null, code: 0, photo_count: 0, task_id: 0, saved_mask: 0 })
  assert.equal(x.pending(), null); x.probe()
  assert.equal(x.state().action_ready, false)
  const orphan = lab(t)
  assert.equal(orphan.handshake(done), null)
  assert.equal(orphan.state().blocked, 'UNTRACKED_DEVICE_TASK')
})

test('business UNKNOWN or storage uncertainty stays query-only after BUSY, idle and restart', t => {
  for (const uncertain of [{ command_id: 101, code: 12 }, { ...busy, code: 11 }]) {
    const x = lab(t)
    x.ready(); x.issue(); x.next(); x.report(uncertain); x.report(busy); x.report()
    x.advance(11000); x.probe(101); x.advance(30000); x.reopen(); x.handshake(); x.probe(101)
    assert.equal(x.pending().pending, true); assert.equal(x.state().action_ready, false)
    assert.throws(() => x.issue(edit), { code: 'DEVICE_BUSY' })
    assert.equal(x.c.one("SELECT count(*) n FROM r2_audit WHERE event='sent'").n, 1)
    x.report(done); assert.equal(x.pending().awaiting_confirmation, true)
    x.report({ last_command_id: 101 }); assert.equal(x.pending(), null)
  }
})

test('probe space and actual command numbers cannot collide or wrap', t => {
  const x = lab(t)
  x.handshake({ last_command_id: MAX - 2 }); x.probe(); x.proof()
  assert.equal(x.issue().command_id, MAX - 1); x.advance(30000)
  assert.throws(() => x.issue(edit), { code: 'COUNTER_EXHAUSTED' })
  const y = lab(t)
  y.handshake({ last_command_id: MAX - 1 }); y.probe(); y.advance(10000)
  assert.equal(y.next(), null); assert.equal(y.state().blocked, 'PROBE_EXHAUSTED')
})

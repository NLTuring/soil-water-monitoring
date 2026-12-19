import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../lib/store.js'
import { Control } from '../lib/control.js'
import { down, open, parseStatus, seal } from '../lib/a3-codec.js'
import { bytes, config, device, edit, fixed, key, options, start, statusBody, up } from '../tools/r2-fixture.mjs'

const action = { op: '4', request: 'demo-four', ttl_s: 30 }
function fixture (t, base) {
  const dir = mkdtempSync(join(tmpdir(), 'r2-test-'))
  const db = join(dir, 'lab.sqlite')
  let at = start * 1000, store, control, salt, seq, challenge, owner, count = 0
  const init = () => {
    store = new Store(db)
    control = new Control(store.db, { ...options, now: () => at, challenge: () => bytes(64 + count++) })
    owner = {}; control.connect(device, owner)
  }
  init()
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const receive = frame => control.receive(device, frame, owner)
  const decode = frame => frame && open(device, key, frame, salt).plain
  function make (patch = {}) { return up(salt, ++seq, { utc: Math.floor(at / 1000), challenge, ...patch }) }
  function report (patch) { return decode(receive(make(patch))) }
  function hello (patch = {}) {
    salt = bytes(base++); seq = 0; challenge = null
    const b = report(patch)
    assert.equal(b[0], 66)
    challenge = b.subarray(2, 18).toString('hex')
    return b
  }
  function handshake (patch) { hello(patch); return report(patch) }
  return { get c () { return control }, get store () { return store }, get salt () { return salt },
    advance: ms => { at += ms }, reopen: () => { store.close(); init() }, offline: () => control.disconnect(device, owner),
    online: () => control.connect(device, owner), issue: p => control.issue(device, p, 'operator'), next: () => decode(control.next(device)),
    receive, decode, hello, handshake, report, make, setChallenge: b => { challenge = b.subarray(2, 18).toString('hex') } }
}

test('rc1 fixed S/B/K/C/K, strict sizes, wrong role, altered and retired frames', t => {
  const x = fixture(t, 32)
  assert.equal(up(x.salt ?? bytes(32), 1), fixed[0])
  assert.deepEqual(x.hello(), open(device, key, fixed[1], x.salt).plain)
  assert.equal(x.receive(fixed[0]), fixed[1])
  const echo = x.make()
  assert.equal(x.receive(echo), fixed[2])
  assert.equal(x.receive(echo), fixed[2])
  assert.throws(() => x.receive(up(x.salt, 2, { caps: 3 })), { code: 'SEQUENCE_REUSE' })
  assert.throws(() => open('ws_dev_other', key, echo), { code: 'A3_AUTH' })
  assert.throws(() => open(device, key, echo + '='))
  assert.throws(() => parseStatus(Buffer.alloc(47)))
  assert.throws(() => seal(device, key, x.salt, 1, Buffer.alloc(26)))
  assert.throws(() => down({ ...edit, command_id: 1, expiry: start, config: { ...edit.config, minute: [0, 0] } }))
  assert.equal(x.issue(edit).command_id, 101)
  assert.equal(x.c.next(device), fixed[3])
  const done = { config: { version: 8, ...edit.config }, command_id: 101, command_op: 'C', code: 2, applied_version: 8, last_command_id: 101 }
  assert.equal(x.receive(x.make(done)), fixed[4])
  x.handshake(done)
  assert.throws(() => x.receive(echo), { code: 'STALE_SESSION' })
  assert.equal(x.c.state(device).config.version, 8)
})

test('lost B and handshake K: fresh hello, challenge expiry, echo retry and same-MQTT salt renewal', t => {
  const x = fixture(t, 42)
  const b = x.hello()
  assert.equal(x.c.state(device), null)
  assert.throws(() => x.issue(edit), { code: 'CAPABILITY_REQUIRED' })
  x.advance(31000)
  assert.throws(() => x.report(), { code: 'WRONG_CHALLENGE' })
  const retry = x.report({ challenge: null })
  assert.notDeepEqual(b.subarray(2, 18), retry.subarray(2, 18))
  x.setChallenge(retry)
  assert.equal(x.report().readUInt32LE(1), 4)
  x.advance(10001)
  assert.equal(x.report().readUInt32LE(1), 5)
  x.advance(180000)
  assert.equal(x.c.state(device).ready, false)
  x.handshake(); assert.equal(x.c.state(device).ready, true)
  x.advance(3600000)
  assert.throws(() => x.report(), { code: 'SESSION_EXPIRED' })
  x.handshake(); assert.equal(x.c.state(device).ready, true)
})

test('offline queue preserves expiry and rejects stale base after a local-only brightness edit, no plan overwrite', t => {
  const x = fixture(t, 50)
  x.handshake(); x.offline()
  const old = x.issue(edit)
  x.advance(10000)
  assert.deepEqual(x.issue(edit), old)
  assert.throws(() => x.issue({ ...edit, ttl_s: 340 }), { code: 'IDEMPOTENCY_CONFLICT' })
  assert.throws(() => x.issue(action), { code: 'DEVICE_BUSY' })
  assert.equal(x.next(), null)
  x.online(); x.handshake({ config: { version: 8, brightness: 55 } })
  assert.equal(x.next(), null)
  assert.equal(x.c.get(device, edit.request).state, 'version_conflict')
  assert.equal(x.c.state(device).config.brightness, 55)
  x.offline();x.issue(action); x.advance(30000); x.online(); x.handshake({ config: { version: 8, brightness: 55 } })
  assert.equal(x.next(), null); assert.equal(x.c.get(device, action.request).state, 'expired')
})

test('device-reported EXPIRED holds the station through terminal K; unsent queue expiry does not', t => {
  const x = fixture(t, 58)
  x.handshake(); x.issue(action); x.next()
  x.advance(30000)
  assert.equal(x.c.pending(device).state, 'unknown')
  const expired = { command_id: 101, command_op: '4', photo_count: 4, code: 9, last_command_id: 101 }
  x.report(expired)
  assert.equal(x.c.pending(device).state, 'expired')
  assert.equal(x.c.pending(device).awaiting_confirmation, true)
  const terminal = x.c.pending(device).terminal_confirmation
  assert.deepEqual([terminal.terminal_up_seq, terminal.terminal_down_seq, terminal.release_up_seq, terminal.released],
    [x.c.session(device).up, x.c.session(device).dn, null, false])
  assert.throws(() => x.issue(edit), { code: 'DEVICE_BUSY' })
  x.report({ last_command_id: 101 })
  const released = x.c.get(device, action.request).terminal_confirmation
  assert.deepEqual([released.terminal_up_seq, released.terminal_down_seq, released.release_up_seq, released.released],
    [terminal.terminal_up_seq, terminal.terminal_down_seq, x.c.session(device).up, true])
  assert.equal(x.c.pending(device), null)
  assert.equal(x.issue(edit).command_id, 102)
})

test('unsent cancellation is confirmed, audited and preserves the next command number', t => {
  const x = fixture(t, 63)
  x.handshake(); x.issue(action)
  assert.throws(() => x.c.cancelUnsent(device, action.request, 'admin', 'operator reason long enough', false, 101), { code: 'CONFIRMATION' })
  assert.throws(() => x.c.cancelUnsent(device, action.request, 'admin', 'short', true, 101), { code: 'REASON' })
  const cancelled = x.c.cancelUnsent(device, action.request, 'admin', 'operator reason long enough', true, 101)
  assert.equal(cancelled.state, 'cancelled')
  assert.equal(cancelled.pending, false)
  assert.equal(x.store.db.prepare("SELECT count(*) n FROM r2_audit WHERE request=? AND event='cancelled'").get(action.request).n, 1)
  assert.equal(x.issue({ ...action, request: 'after-cancel' }).command_id, 102)
})

test('manual timeout closure is second-confirmed, keeps tombstone and quarantines late result', t => {
  const x = fixture(t, 64)
  x.handshake(); x.issue(action); x.next(); x.advance(30000)
  assert.equal(x.c.get(device, action.request).state, 'unknown')
  assert.throws(() => x.c.closeUnknown(device, action.request, 'admin', 'operator reason long enough', false, 101), { code: 'CONFIRMATION' })
  const closed = x.c.closeUnknown(device, action.request, 'admin', 'operator reason long enough', true, 101)
  assert.equal(closed.state, 'manual_closed_unknown')
  assert.equal(closed.pending, false)
  const next = x.issue({ ...action, request: 'after-close' })
  assert.equal(next.command_id, 102)
  x.next()
  x.report({ command_id: 101, command_op: '4', code: 2, task_id: 503, photo_count: 4, saved_mask: 15, last_command_id: 101 })
  assert.equal(x.c.get(device, action.request).state, 'manual_closed_unknown')
  assert.equal(x.c.pending(device).command_id, 102)
  assert.equal(x.store.db.prepare("SELECT count(*) n FROM r2_audit WHERE request=? AND event='late_result_quarantined'").get(action.request).n, 1)
  assert.equal(x.store.db.prepare('SELECT count(*) n FROM r2_command WHERE device=? AND command_id=101').get(device).n, 1)
  x.reopen()
  assert.equal(x.c.get(device, action.request).state, 'manual_closed_unknown')
  assert.equal(x.c.pending(device).command_id, 102)
  assert.equal(x.c.device(device).next_id, 103)
})

test('fresh authenticated idle snapshot at the exact watermark releases expired unknown without claiming a result', t => {
  const x = fixture(t, 66)
  x.handshake(); x.issue(action); x.next(); x.advance(30000)
  x.handshake({ command_id: 0, last_command_id: 101 })
  const released = x.c.get(device, action.request)
  assert.equal(released.state, 'released_unknown')
  assert.equal(released.pending, false)
  assert.equal(released.code, undefined)
  assert.equal(x.issue({ ...action, request: 'after-snapshot-release' }).command_id, 102)
})

test('BUSY may repeat only fixed action, while storage_error and UNKNOWN stay query-only after expiry', t => {
  const x = fixture(t, 60)
  x.handshake();x.issue(action)
  const original = x.next()
  const frame = { command_id: 101, command_op: '4', photo_count: 4 }
  x.report({ ...frame, code: 4, reason: 8 }); x.advance(10000)
  assert.deepEqual(x.next(), original)
  x.report({ ...frame, code: 11, reason: 2, flags: 32, caps: 0 }); x.advance(10000)
  assert.equal(x.next().toString('hex'), '5165000000')
  x.report({ command_id: 101, code: 12 });x.advance(30000)
  assert.equal(x.next().toString('hex'), '5165000000')
  assert.equal(x.c.pending(device).state, 'unknown')
  assert.throws(() => x.issue(edit), { code: 'DEVICE_BUSY' })
  assert.equal(x.store.db.prepare("SELECT count(*) n FROM r2_audit WHERE event='sent'").get().n, 2)
})

test('file SQLite restart at mask 3, known terminal reissued after lost K, release only after current idle S', t => {
  const x = fixture(t, 65)
  x.handshake(); x.issue(action); x.next()
  const run = { last_command_id: 101, command_id: 101, command_op: '4', code: 8, task_id: 502, saved_mask: 3, photo_count: 4 }
  x.report(run); x.advance(45000); x.reopen()
  assert.equal(x.c.pending(device).state, 'running')
  x.handshake({ ...run, boot_id: 7 }); x.advance(11000)
  assert.equal(x.next()[0], 81)
  const done = { ...run, boot_id: 7, code: 2, saved_mask: 15 }
  x.report(done); x.advance(1000); assert.equal(x.next().toString('hex'), '5100000000')
  assert.equal(x.c.pending(device).awaiting_confirmation, true)
  assert.throws(() => x.issue(edit), { code: 'DEVICE_BUSY' })
  x.reopen(); x.handshake(done)
  x.report({ last_command_id: 101, boot_id: 7 })
  assert.equal(x.c.pending(device), null)
  assert.equal(x.issue(action).task_id, 502)
  assert.equal(x.c.list(device).length, 1)
  assert.equal(x.store.db.prepare("SELECT count(*) n FROM r2_audit WHERE event='sent'").get().n, 1)
})

test('G2.1 task 456 is mapped to 000001c8-1; local completion and final GNSS status remain distinct', t => {
  const x = fixture(t, 72)
  const event = (event_id, status) => x.store.record({ deviceId: device, clientId: 'demo', direction: 'up', receivedAt: start * 1000,
    qos: 1, topic: 'ws/test/demo/up', dup: false, payload: JSON.stringify({ v: 1, type: 'location', device_id: device, event_id,
      status, ...(status === 'fix' ? { utc: '20261215000101', lat_e6: 1000000, lon_e6: 2000000, hdop_x100: 111, sats_used: 8 } : { reason: 'timeout' }) }) })
  event('00000001-1', 'fix')
  x.handshake(); x.issue({ op: 'L', request: 'gps' }); x.next()
  x.report({ command_id: 101, last_command_id: 101, command_op: 'L', task_id: 456, code: 3, reason: 5 })
  assert.equal(x.c.pending(device).event_id, '000001c8-1')
  assert.equal(x.c.pending(device).gnss_status, null)
  event('000001c8-1', 'no_fix')
  assert.equal(x.c.pending(device).gnss_status, 'no_fix')
  assert.equal(x.store.latestLocation(device).lastFix.event_id, '00000001-1')
  x.report({ last_command_id: 101 }); x.advance(1000)
  x.issue({ op: 'L', request: 'reuse' });x.next()
  assert.equal(x.report({ command_id: 102, last_command_id: 102, command_op: 'L', task_id: 456, code: 1 }), null)
  assert.equal(x.c.state(device).blocked, 'GNSS_ID_CONFLICT')
})

test('epoch, high-water rollback, version downgrade, same-version divergence latch a persistent hold', t => {
  for (const [i, patch] of [{ state_epoch: bytes(150).toString('hex') }, { last_command_id: 99 },
    { config: { version: 6 } }, { config: { ...config, sample_s: 42 } }].entries()) {
    const x = fixture(t, 80 + i * 2)
    x.handshake(); x.issue(edit)
    assert.equal(x.handshake(patch), null)
    assert.equal(x.c.pending(device).state, 'blocked')
    x.reopen(); assert.equal(x.handshake(), null); assert.equal(x.next(), null)
    assert.equal(x.c.state(device).config.version, 7)
  }
})

test('clock trust, rollback of a failed K commit, and 32-bit counters', t => {
  const x = fixture(t, 96)
  for (const fields of [{ clock_source: 0, utc: 0 }, { clock_source: 2 }, { flags: 2 }, { utc: start - 61 }]) {
    x.handshake(fields)
    assert.throws(() => x.issue(action), { code: 'CLOCK_OR_STORAGE' })
  }
  x.handshake()
  const seq = x.c.session(device).dn
  x.store.db.exec("CREATE TRIGGER no_reply BEFORE UPDATE OF dn ON r2_session BEGIN SELECT RAISE(ABORT,'unavailable'); END")
  const change = x.make({ config: { version: 8 } })
  assert.throws(() => x.receive(change), /unavailable/)
  assert.equal(x.c.state(device).config.version, 7); assert.equal(x.c.session(device).dn, seq)
  x.store.db.exec('DROP TRIGGER no_reply')
  assert.equal(x.decode(x.receive(change)).readUInt32LE(5), 8)
  x.store.db.exec('UPDATE r2_session SET dn=4294967295')
  assert.throws(() => x.c.query(device), { code: 'COUNTER_EXHAUSTED' })
  assert.throws(() => parseStatus(statusBody().subarray(1)))
})

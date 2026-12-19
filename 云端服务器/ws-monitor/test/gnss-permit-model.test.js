import test from 'node:test'
import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import { PermitLab, op, state } from '../tools/gnss-permit-model.mjs'
import { Store } from '../lib/store.js'
import { ActionControl } from '../lib/action-control.js'
import { parseStatus, open, seal } from '../lib/a3-codec.js'
import { bytes, device, key, options, up, statusBody } from '../tools/r2-fixture.mjs'

const epoch = '11'.repeat(16), at = 1797383000, max = 0xffffffff
const request = (verb, { local = 457, cmd = 0, source = cmd ? 3 : 1, mode = 0, n = 0,
  requested = at, captured = 0, digest = Buffer.alloc(32) } = {}) => {
  const b = Buffer.alloc(73)
  b.set([71, 1, verb, mode, source]); b.write(epoch, 5, 'hex')
  for (const [i, value] of [local, cmd, n, requested, captured].entries()) b.writeUInt32LE(value, 21 + i * 4)
  b.set(digest, 41)
  return b
}
function fixture (t, cursor = 456) {
  const lab = new PermitLab()
  lab.provision(device, epoch, cursor, [456, 457, 458, 459, 460, max - 15])
  t.after(() => lab.close())
  let link = lab.connect(device, epoch, true)
  function exchange (verb, fields, now = at) {
    const reply = lab.exchange(link, link.seq + 1, request(verb, fields), now)
    assert.equal(reply.readUInt32LE(16), link.seq)
    return [reply[3], reply.readUInt32LE(12)]
  }
  return { lab, exchange, get link () { return link }, reconnect () { link = lab.connect(device, epoch, true) } }
}

test('independent G/g bytes match the device lab and fit existing envelopes, not enabled as rc1 status', t => {
  const { lab, link } = fixture(t)
  const g = request(op.reserve)
  assert.equal(g.toString('hex'), '470101000111111111111111111111111111111111c9010000000000000000000058e3216b000000000000000000000000000000000000000000000000000000000000000000000000')
  const answer = lab.exchange(link, 1, g, at)
  assert.equal(answer.toString('hex'), '67010101c901000000000000cd01000001000000')
  const salt = bytes(229)
  for (const [plain, isUp, length] of [[g, true, 149], [answer, false, 57]]) {
    const wire = seal(device, key, salt, 1, plain, isUp)
    assert.equal(wire.length, length)
    assert.deepEqual(open(device, key, wire, isUp ? null : salt).plain, plain)
  }
  assert.throws(() => parseStatus(g))
  assert.throws(() => parseStatus(statusBody({ caps: 64 })))
  assert.throws(() => parseStatus(statusBody({ command_id: 105, command_op: 'L', code: 0 })))
  const old = lab.connect(device, epoch, false)
  assert.throws(() => lab.exchange(old, 1, g, at), /NO_SESSION/)
})

test('lost grant and lost confirmation survive session changes with immutable identity and one number', t => {
  const x = fixture(t), old = x.link
  assert.deepEqual(x.exchange(op.reserve), [state.reserved, 461])
  assert.deepEqual(x.exchange(op.reserve), [state.reserved, 461])
  assert.throws(() => x.lab.exchange(old, old.seq, request(op.reserve), at), /SEQUENCE/)
  x.reconnect()
  assert.throws(() => x.lab.exchange(old, 10, request(op.query), at), /NO_SESSION/)
  assert.throws(() => x.exchange(op.reserve), /QUERY_FIRST/)
  assert.deepEqual(x.exchange(op.query), [state.reserved, 461])
  assert.throws(() => x.exchange(op.confirm, { n: 462 }), /NUMBER_MISMATCH/)
  assert.throws(() => x.exchange(op.confirm), /NO_GRANT/)
  assert.deepEqual(x.exchange(op.confirm, { n: 461 }), [state.bound, 461])
  x.reconnect()
  assert.deepEqual(x.exchange(op.query, { n: 461 }), [state.bound, 461])
  assert.deepEqual(x.exchange(op.confirm, { n: 461 }), [state.bound, 461])
  assert.throws(() => x.exchange(op.query, { requested: at + 1 }), /IDENTITY_CONFLICT/)
  assert.throws(() => x.exchange(op.query, { source: 2 }), /IDENTITY_CONFLICT/)
  assert.equal(x.lab.get('SELECT count(*) c FROM grants').c, 1)
  const other = x.lab.connect('other', epoch, true)
  x.lab.provision('other', epoch, 461)
  assert.equal(x.lab.exchange(other, 1, request(op.query), at)[3], state.absent)
  assert.equal(x.lab.exchange(other, 2, request(op.reserve), at).readUInt32LE(12), 461)
})

test('cancel arriving before reserve leaves a tombstone, spent numbers stay spent, bound cannot cancel', t => {
  const { exchange } = fixture(t)
  assert.deepEqual(exchange(op.cancel), [state.cancelled, 0])
  assert.deepEqual(exchange(op.reserve), [state.cancelled, 0])
  assert.deepEqual(exchange(op.query), [state.cancelled, 0])
  assert.deepEqual(exchange(op.reserve, { local: 458 }), [state.reserved, 461])
  assert.deepEqual(exchange(op.cancel, { local: 458 }), [state.cancelled, 461])
  assert.deepEqual(exchange(op.cancel, { local: 458, n: 461 }), [state.cancelled, 461])
  assert.throws(() => exchange(op.confirm, { local: 458, n: 461 }), /NO_GRANT/)
  assert.deepEqual(exchange(op.reserve, { local: 459 }), [state.reserved, 462])
  exchange(op.confirm, { local: 459, n: 462 })
  assert.throws(() => exchange(op.cancel, { local: 459 }), /TOO_LATE/)
})

test('offline observation is frozen before allocation, confirmed mapping survives late upload and never changes the map to the older point', t => {
  const { exchange } = fixture(t)
  const store = new Store(':memory:'); t.after(() => store.close())
  const observation = { status: 'fix', utc: '20261216010009', lat_e6: 1230000, lon_e6: -2430000, hdop_x100: 110, sats_used: 8 }
  const offline = { local: 456, mode: 1, captured: at - 200, requested: at - 200, digest: hash('sha256', JSON.stringify(observation), 'buffer') }
  for (const fields of [{ mode: 1 }, { ...offline, captured: 0 }, { ...offline, cmd: 105 }, { ...offline, mode: 0 },
    { cmd: 105, source: 1 }, { source: 3 }, { local: 0 }]) assert.throws(() => exchange(op.reserve, fields), /G_/)
  function upload (n, event) {
    const event_id = n.toString(16).padStart(8, '0') + '-1'
    assert.equal(store.record({ deviceId: device, direction: 'up', clientId: 'demo', topic: 'lab/up', qos: 1,
      dup: false, receivedAt: (at + 1200) * 1000, payload: JSON.stringify({ v: 1, device_id: device, type: 'location', event_id, ...event }) }).eventId, event_id)
  }
  exchange(op.reserve); exchange(op.confirm, { n: 461 })
  upload(461, { ...observation, utc: '20261216011009', lat_e6: 1234567 })
  assert.deepEqual(exchange(op.reserve, offline), [state.reserved, 462])
  assert.throws(() => exchange(op.query, { ...offline, digest: bytes(1, 32) }), /IDENTITY_CONFLICT/)
  assert.deepEqual(exchange(op.confirm, { ...offline, n: 462 }), [state.bound, 462])
  upload(462, observation)
  assert.equal(store.latestLocation(device).lastFix.event_id, '000001cd-1')
  assert.equal(store.latestLocation(device).latest.event_id, '000001ce-1')
})

test('ledger rollback on failed insert, uint32 exhaustion, stale epoch and unreviewed station stop allocation', t => {
  const x = fixture(t, max)
  x.lab.db.exec("CREATE TRIGGER fault BEFORE INSERT ON grants BEGIN SELECT RAISE(ABORT,'simulated failure'); END")
  assert.throws(() => x.exchange(op.reserve), /simulated failure/)
  assert.equal(x.lab.get('SELECT cursor FROM station').cursor, max)
  x.lab.db.exec('DROP TRIGGER fault')
  assert.deepEqual(x.exchange(op.reserve), [state.reserved, max])
  assert.throws(() => x.exchange(op.reserve, { local: 458 }), /EXHAUSTED/)
  assert.deepEqual(x.exchange(op.query), [state.reserved, max])
  x.lab.run('UPDATE station SET reviewed=0')
  assert.throws(() => x.exchange(op.query), /REVIEW/)
  x.lab.run('UPDATE station SET reviewed=1,epoch=?', '22'.repeat(16))
  assert.throws(() => x.exchange(op.query), /REVIEW/)
})

test('remote reservation needs an issued L, command is unique, expiry stops new binds but preserves audit and readback', t => {
  const { lab, exchange } = fixture(t)
  const remote = { cmd: 105 }
  assert.throws(() => exchange(op.reserve, remote), /NO_SENT_L/)
  lab.sentL(device, epoch, 105, at + 30)
  assert.throws(() => exchange(op.reserve, remote, at + 30), /EXPIRED/)
  assert.deepEqual(exchange(op.query, remote, at + 30), [state.absent, 0])
  lab.sentL(device, epoch, 106, at + 60)
  assert.deepEqual(exchange(op.reserve, { cmd: 106 }, at + 40), [state.reserved, 461])
  assert.throws(() => exchange(op.reserve, { cmd: 106, local: 458 }, at + 45), /COMMAND_CONFLICT/)
  assert.throws(() => exchange(op.confirm, { cmd: 106, n: 461 }, at + 60), /EXPIRED/)
  assert.deepEqual(exchange(op.query, { cmd: 106 }, at + 61), [state.reserved, 461])
  assert.deepEqual(exchange(op.cancel, { cmd: 106 }, at + 62), [state.cancelled, 461])
})

// Model only. A durable admission records the one-use start intent before any
// hardware call. A crash after it cannot safely be classified as never started.
function admit (job, now, persist) {
  if (job.phase !== 'waiting' || job.grant !== state.bound || !job.n) return false
  const phase = now >= job.expiry ? 'expired' : 'accepted'
  persist({ ...job, phase })
  return phase === 'accepted'
}

test('bound does not mean accepted: missing acknowledgement, write failure, exact TTL and restart at each boundary', t => {
  const x = fixture(t, 464), remote = { cmd: 105, local: 459 }, expiry = at + 30
  x.lab.sentL(device, epoch, remote.cmd, expiry)
  x.exchange(op.reserve, remote); x.exchange(op.confirm, { ...remote, n: 464 })
  x.reconnect(); const [grant, n] = x.exchange(op.query, remote, at + 10)
  assert.equal(grant, state.bound); assert.equal(n, 464)
  assert.throws(() => x.exchange(op.cancel, remote, expiry), /TOO_LATE/)
  assert.deepEqual(x.exchange(op.query, remote, expiry + 1), [state.bound, 464])
  for (const scenario of ['late', 'crash-before-call', 'crash-after-call', 'done']) {
    let journal = { ...remote, phase: 'waiting', expiry, n, grant }, calls = 0
    const save = j => { journal = structuredClone(j) }
    assert.throws(() => admit(journal, at + 20, () => { throw Error('storage') }), /storage/)
    assert.equal(journal.phase, 'waiting')
    if (admit(journal, scenario === 'late' ? expiry : expiry - 1, save)) {
      if (scenario !== 'crash-before-call') calls++
      if (scenario === 'done') save({ ...journal, phase: 'done' })
    }
    if (journal.phase === 'accepted') save({ ...journal, phase: 'interrupted' })
    assert.equal(admit(journal, expiry + 1, save), false)
    assert.equal(journal.phase, scenario === 'done' ? 'done' : scenario === 'late' ? 'expired' : 'interrupted')
    assert.equal(calls, ['done', 'crash-after-call'].includes(scenario) ? 1 : 0)
  }
})

test('rc1 Q during L wait uses conservative UNKNOWN; later durable result maps n, never local id', t => {
  const store = new Store(':memory:'); t.after(() => store.close())
  let now = at * 1000, seq = 0
  const c = new ActionControl(store.db, { ...options, now: () => now })
  const salt = bytes(211), owner = {}
  c.connect(device, owner)
  const send = fields => c.receive(device, up(salt, ++seq, { state_epoch: epoch, last_command_id: 104,
    utc: Math.floor(now / 1000), challenge: seq > 1 ? bytes(64).toString('hex') : null, ...fields }), owner)
  const next = () => open(device, key, c.next(device), salt).plain
  send(); send(); assert.equal(next()[0], 81); send({ command_id: max, code: 12 })
  const order = c.issue(device, { request: 'remote-L', op: 'L', ttl_s: 30 }, 'demo')
  assert.equal(next()[0], 76); assert.equal(order.command_id, 105)
  const x = fixture(t, 464), remote = { cmd: 105, local: 459 }
  x.lab.sentL(device, epoch, 105, order.expiry)
  x.exchange(op.reserve, remote)
  now += 10000; assert.equal(next().toString('hex'), '5169000000')
  send({ command_id: 105, code: 12 })
  assert.equal(c.pending(device).state, 'unknown'); assert.equal(c.pending(device).event_id, null)
  assert.throws(() => c.issue(device, { op: '1', request: 'new' }, 'demo'), { code: 'DEVICE_BUSY' })
  assert.deepEqual(x.exchange(op.confirm, { ...remote, n: 464 }, at + 11), [state.bound, 464])
  const result = { command_id: 105, command_op: 'L', last_command_id: 105, task_id: 464 }
  now += 1000; send({ ...result, code: 1 })
  assert.equal(c.pending(device).event_id, '000001d0-1')
  now += 30000; assert.equal(c.pending(device).state, 'accepted')
  send({ ...result, code: 7 }); assert.equal(c.pending(device).state, 'interrupted')
  assert.equal(c.pending(device).awaiting_confirmation, true)
  now += 800; assert.equal(next().toString('hex'), '5100000000')
  send({ last_command_id: 105 }); assert.equal(c.pending(device), null)
  assert.equal(c.one("SELECT count(*) n FROM r2_audit WHERE event='sent'").n, 1)
})

// Exercise the candidate's serial downlink queue without a broker, timer or socket.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { controlQueue } from '../lib/control-dispatch.js'
import { open, seal } from '../lib/a3-codec.js'
import { ActionControl } from '../lib/action-control.js'
import { Store } from '../lib/store.js'
import { device, key, options, statusBody } from '../tools/r2-fixture.mjs'
import { SelectionLab, confirmation } from '../tools/gnss-selection.mjs'
import { offer } from '../tools/gnss-wire-model.mjs'
import { epoch, start, order } from '../tools/gnss-selection-vectors.mjs'

function fixture (t, legacy = false) {
  const store = new Store(':memory:'), db = store.db, client = {}, down = 'demo/down'
  const policy = { migrated: true, peer: true, caps: 3, generation: 1 }
  let now = start * 1000, salt = randomBytes(16), seq = 0, challenge = null
  const opts = { ...options, now: () => now, monotonic: () => now - start * 1000 }
  const c = legacy ? new ActionControl(db, opts) : new SelectionLab(db, opts, () => policy)
  if (!legacy) c.permits.provision(device, epoch, 464)
  const sent = [], notes = []
  const q = controlQueue(c, (packet, done) => {
    assert.equal(packet.topic, down); assert.equal(packet.qos, 1); assert.equal(packet.retain, false)
    const decoded = open(device, key, packet.payload.toString(), salt)
    sent.push({ ...decoded, code: String.fromCharCode(decoded.plain[0]), done })
  }, message => notes.push(message))
  t.after(() => { q.close(); store.close() })
  q.attach(device, client, down)
  function send (body) {
    const payload = Buffer.from(seal(device, key, salt, ++seq, body, true))
    q.receive(client, device, { payload, qos: 1, retain: false })
  }
  const report = (patch = {}) => send(statusBody({ state_epoch: epoch, utc: Math.floor(now / 1000),
    last_command_id: 104, challenge, ...patch }))
  const types = () => sent.map(f => f.code).join('')
  const tick = (ms = 0) => { now += ms; q.tick(now) }
  function rotate () { salt = randomBytes(16); seq = 0; challenge = null; report() }
  report(); challenge = sent[0].plain.toString('hex', 2, 18); sent[0].done(); report()
  assert.equal(types(), 'BK')
  c.issue(device, order, 'fixture'); q.kick(device)
  assert.equal(c.pending(device).sent_at, null)
  return { c, sent, q, client, down, policy, send, report, rotate, tick, types, notes }
}

function pendingReceipt (t) {
  const x = fixture(t)
  // V arrives before the completion callback of the preceding K. The queued
  // choice has priority over Q. The following K and receipt precede L.
  x.send(offer(epoch, 3)); assert.equal(x.types(), 'BK')
  x.sent[1].done(); assert.equal(x.types(), 'BKv')
  x.sent[2].done(); assert.equal(x.types(), 'BKvQ')
  x.report({ command_id: 0xffffffff, code: 12 }); x.sent[3].done()
  assert.equal(x.types(), 'BKvQK')
  x.send(confirmation(epoch, 3, 3, 3)); x.tick()
  assert.equal(x.c.suite(device).consumed, 1); assert.equal(x.types(), 'BKvQK')
  assert.equal(x.c.pending(device).sent_at, null)
  x.sent[4].done(); assert.equal(x.types(), 'BKvQKv')
  assert.equal(x.sent[5].plain.readUInt32LE(20), 5)
  assert.equal(x.c.pending(device).sent_at, null)
  return x
}

test('ordered publish callbacks release one L only after final v, uncertain L delivery leads only to original Q', t => {
  const x = pendingReceipt(t)
  x.sent[5].done(); assert.equal(x.types(), 'BKvQKvL')
  assert.equal(x.sent[6].plain.readUInt32LE(5), 105)
  x.sent[6].done(new Error('uncertain')); x.tick(9999); assert.equal(x.types(), 'BKvQKvL')
  x.tick(1); assert.equal(x.types(), 'BKvQKvLQ')
  assert.equal(x.sent[7].plain.readUInt32LE(1), 105)
  assert.equal(x.c.one("SELECT count(*) n FROM r2_audit WHERE event='sent'").n, 1)
  assert.deepEqual(x.notes, ['R2 delivery uncertain'])
})

test('no delayed L escapes after policy change, replacement owner, expired queue, salt renewal or shutdown', t => {
  for (const mode of ['policy', 'owner', 'expiry', 'salt', 'close']) {
    const x = pendingReceipt(t)
    if (mode === 'policy') x.policy.generation++
    if (mode === 'owner') { x.q.attach(device, {}, x.down); x.q.detach(x.client) }
    if (mode === 'expiry') x.tick(30000)
    if (mode === 'salt') x.rotate()
    if (mode === 'close') x.q.close()
    x.sent[5].done(); x.tick()
    assert.equal(x.types(), mode === 'salt' ? 'BKvQKvB' : 'BKvQKv', mode)
    const result = x.c.get(device, order.request)
    assert.equal(result.sent_at, null); assert.equal(result.state, mode === 'expiry' ? 'expired' : 'queued')
    assert.equal(x.c.one("SELECT count(*) n FROM r2_audit WHERE event='sent'").n, 0)
  }
})

test('unchanged rc1 queue needs Q and never emits V/v to a legacy station', t => {
  const x = fixture(t, true)
  x.sent[1].done(); assert.equal(x.types(), 'BKQ')
  x.report({ command_id: 0xffffffff, code: 12 }); x.sent[2].done(); assert.equal(x.types(), 'BKQK')
  x.sent[3].done(); assert.equal(x.types(), 'BKQKL')
  assert.equal(x.sent[4].plain.readUInt32LE(5), 105)
})

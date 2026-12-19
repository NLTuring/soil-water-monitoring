// node --permission '--allow-fs-read=*' gnss_permit_device.mjs
// Device-side experiment for one remote L. Real rc1 ActionControl, envelopes,
// PermitLab and G2.1 Store. No MQTT, MCU, TF, real station or hardware clock.
// The JS journal, G/g routing and link negotiation assumption are fixture-only.
// R2/control_v1.c still calls A3_Locate with local numbering and the current
// A3 GPS outbox is RAM-only. Here a writable, consistent current image is
// assumed for recovery. Confirmed results may ride the rc1 handshake; the
// first G on a new link must be QUERY before admission or outbox replay.
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import * as deviceCodec from '../Bridge/codec.mjs'
import * as cloudCodec from '../../../../云端服务器/ws-monitor/lib/a3-codec.js'
import { ActionControl } from '../../../../云端服务器/ws-monitor/lib/action-control.js'
import { Store } from '../../../../云端服务器/ws-monitor/lib/store.js'
import { PermitLab, op, state } from '../../../../云端服务器/ws-monitor/tools/gnss-permit-model.mjs'
import { bytes, device, edit, epoch, key, options, statusBody } from '../../../../云端服务器/ws-monitor/tools/r2-fixture.mjs'

assert.equal(process.permission?.has('net'), false, 'run with --permission and no network access')
const origin = Date.UTC(2026, 11, 16, 1)
const probe = 0xffffffff, cmd = 105, local = 459, number = 464, event = '000001d0-1'
const order = { op: 'L', request: 'lab-remote-L', ttl_s: 30 }
const code = { accepted: 1, done: 2, interrupted: 7, expired: 9, unknown: 12 }
let sessionNo = 0

// One simulated card. The two rows form ONE recoverable commit. The journal
// includes the exact L, mapping, one-use marker, result and application outbox.
// A reboot uses a new DB handle, never the last verified JS object. This assumes
// atomic storage and a trustworthy current image, not TF sector/clone detection.
class Card {
  constructor () {
    this.db = new DatabaseSync(':memory:')
    this.db.exec(`CREATE TABLE counters(high INTEGER, next_id INTEGER);
      INSERT INTO counters VALUES(104,459);
      CREATE TABLE journal(body TEXT); INSERT INTO journal VALUES('null')`)
    this.head = this.read()
  }
  read () {
    const { high, next_id, body } = this.db.prepare('SELECT * FROM counters, journal').get()
    return { high, next_id, job: JSON.parse(body) }
  }
  failWrite () {
    // Abort the second statement after the counter update has already run.
    this.db.exec(`CREATE TEMP TRIGGER fail BEFORE UPDATE ON journal
      BEGIN SELECT RAISE(ABORT,'simulated card write'); END`)
  }
  save (job, high = this.head.high, next_id = this.head.next_id, verify = null) {
    assert(!this.locked, 'card locked')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('UPDATE counters SET high=?, next_id=?').run(high, next_id)
      this.db.prepare('UPDATE journal SET body=?').run(JSON.stringify(job))
      this.db.exec('COMMIT')
      this.beforeReadback?.()
      if (this.failReadback) throw new Error('simulated readback loss')
      const verified = this.read()
      assert.deepEqual(verified, { high, next_id, job })
      verify?.()
      this.head = verified
    } catch (err) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      this.locked = true
      throw err
    }
  }
  reboot () {
    const image = this.db.serialize()
    this.db.close()
    this.db = new DatabaseSync(':memory:')
    this.db.deserialize(image)
    assert.equal(this.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    this.head = this.read()
    this.locked = this.failReadback = false
    this.beforeReadback = null
    const { job: j, high, next_id } = this.head
    if (!j) return
    // SQLite integrity alone cannot prove a coherent latest command. In
    // particular, never resume a 'waiting' row with a spent or missing intent.
    const raw = Buffer.from(j.raw, 'hex')
    const waiting = j.phase === 'waiting', spent = ['accepted', 'interrupted', 'done'].includes(j.phase)
    this.locked = !(raw.length === 9 && raw[0] === 76 && raw.readUInt32LE(1) === j.expiry &&
      raw.readUInt32LE(5) === j.cmd && j.epoch === epoch && j.intent === spent &&
      (waiting ? high < j.cmd && !j.unconfirmed : high === j.cmd && (spent || j.phase === 'expired')) &&
      (j.local ? j.local + 1 === next_id : j.phase === 'expired' && !j.n) &&
      (j.n ? [state.reserved, state.bound].includes(j.permit) : j.permit === state.absent) &&
      (!spent || j.permit === state.bound) && (j.phase !== 'done' || j.outbox?.length === 13))
    if (!this.locked && j.phase === 'accepted') this.save({ ...j, phase: 'interrupted', unconfirmed: true })
  }
}

class Rig {
  constructor (t) {
    this.card = new Card()
    this.store = new Store(':memory:')
    this.lab = new PermitLab()
    t.after(() => { this.card.db.close(); this.store.close(); this.lab.close() })
    this.lab.provision(device, epoch, local, [459, 460, 461, 462, 463])
    this.now = origin
    this.boot = 1
    this.calls = [] // external observer, never consulted by recovery or admission
    this.rtcOffset = 0
    this.source = 1
    this.c = new ActionControl(this.store.db, { ...options, now: () => this.now, challenge: () => bytes(sessionNo + 80) })
    this.connect()
  }
  get utc () { return Math.floor(this.now / 1000) }
  get job () { return this.card.head.job }
  get task () { return this.c.get(device, order.request) }
  get sent () { return this.c.one("SELECT count(*) n FROM r2_audit WHERE event='sent'").n }
  get grant () { return this.lab.get('SELECT * FROM grants WHERE site=? AND epoch=? AND cmd=?', device, epoch, cmd) }
  // Mirror trusted_time in control_v1.c: RTC only, sticky rollback/drift,
  // and the later of RTC and the B-derived reference. now is simulated ms.
  trusted () {
    const rtc = this.utc + this.rtcOffset
    if (this.source !== 1 || !rtc) return 0
    if (!this.challenge) return rtc
    const ref = this.reference + Math.floor((this.now - this.challengeAt) / 1000)
    if (rtc < this.lastClock || Math.abs(rtc - ref) > 60) this.badClock = true
    this.lastClock = rtc
    return this.badClock ? 0 : Math.max(rtc, ref)
  }
  connect () {
    this.owner = {}
    // For the inconsistent-image test the identity and old high are still
    // readable, so let a read-only model answer Q. Real A3Link_Start currently
    // requires writable storage and can stay silent on a failed mount.
    this.c.connect(device, this.owner)
    this.salt = bytes(++sessionNo)
    this.up = this.dn = this.lastClock = 0
    this.badClock = this.ready = false
    this.challenge = this.pendingG = null
    this.mustQuery = !!this.job
    const hello = this.status()
    const b = this.down(hello.reply)
    assert.deepEqual([b.length, b[0], b[1]], [22, 66, 1])
    this.challenge = b.toString('hex', 2, 18)
    this.reference = b.readUInt32LE(18)
    this.challengeAt = this.now
    assert.equal(this.reference, this.utc)
    this.status()
    assert(this.ready && this.c.state(device).handshake_verified)
    // Only this test link assumes G/g already negotiated. No new S caps.
    this.link = this.lab.connect(device, epoch, true)
  }
  reboot () {
    this.boot++
    this.startedAt = null
    this.card.reboot()
    this.connect()
  }
  down (wire) {
    const { seq, plain } = deviceCodec.open(device, key, wire, this.salt)
    assert(seq > this.dn, 'old downlink')
    this.dn = seq
    return plain
  }
  // Q for the real command, a probe, and Q(0) all use the same status path.
  // A saved waiting record is not an accepted command and cannot raise high.
  status (query = 0, deliver = true) {
    const { job: j, high } = this.card.head
    const id = query || (j?.unconfirmed || j?.phase === 'accepted' ? j.cmd : 0)
    const known = id && !this.card.locked && j?.cmd === id && j.phase !== 'waiting'
    const b = statusBody({ boot_id: this.boot, state_epoch: epoch, challenge: this.challenge,
      utc: this.source ? this.utc + this.rtcOffset : 0, clock_source: this.source,
      flags: (this.trusted() ? 1 : 0) | (this.card.locked ? 32 : 2) | (this.startedAt ? 8 : 0),
      caps: this.card.locked ? 0 : 15, last_command_id: high, command_id: id,
      command_op: known ? 'L' : null, code: known ? code[j.phase] : id ? code.unknown : 0,
      reason: known && j.phase === 'interrupted' ? 10 : 0, gps_progress: known && j.phase === 'done' ? 12 : 0,
      task_id: known && j.intent ? j.n : 0 })
    const s = cloudCodec.parseStatus(b)
    const wire = deviceCodec.seal(device, key, this.salt, ++this.up, b, true)
    assert.equal(wire.length, 185)
    this.awaitK = { s, seq: this.up, at: this.now }
    const reply = this.c.receive(device, wire, this.owner)
    assert(reply)
    if (this.challenge && deliver) this.k(reply)
    return { ...s, reply }
  }
  k (wire) {
    const b = this.down(wire), { s, seq, at } = this.awaitK
    assert.deepEqual([b.length, b[0], b.readUInt32LE(1), b.readUInt32LE(5), b.readUInt32LE(9)],
      [13, 75, seq, s.config.version, s.command_id], 'exact K')
    assert(this.now - at < 10000, 'late K')
    this.ready = true
    this.awaitK = null
    const j = this.job
    if (j?.unconfirmed && s.command_id === j.cmd && s.code === code[j.phase] && !this.card.locked) {
      this.card.save({ ...j, unconfirmed: false })
    }
  }
  q (id, deliver = true) {
    const frame = this.c.next(device)
    assert.equal(frame?.length, 37)
    const b = this.down(frame)
    assert.deepEqual([b[0], b.readUInt32LE(1)], [81, id])
    return this.status(id, deliver)
  }
  issue () {
    this.q(probe)
    assert(this.c.state(device).action_ready)
    const issued = this.c.issue(device, order, 'fixture')
    assert.equal(issued.command_id, cmd)
    this.expiry = issued.expiry
    const frame = this.c.next(device)
    assert.equal(frame.length, 42)
    const b = cloudCodec.open(device, key, frame, this.salt).plain
    assert.deepEqual([b[0], b.readUInt32LE(1), b.readUInt32LE(5), this.sent], [76, this.expiry, cmd, 1])
    // Adapter only: PermitLab has its own in-memory order table. Populate it
    // exclusively from an L actually emitted and audited by ActionControl.
    this.lab.sentL(device, issued.state_epoch, issued.command_id, issued.expiry)
    return frame
  }
  receiveL (b) {
    assert(this.ready && b.length === 9 && b[0] === 76)
    const raw = b.toString('hex'), id = b.readUInt32LE(5)
    if (this.job) {
      assert.equal(raw, this.job.raw, 'changed L')
      return false
    }
    const requested = this.trusted(), { high, next_id } = this.card.head
    const expiry = b.readUInt32LE(1)
    assert(requested && id > high && expiry - requested <= 3600)
    const expired = requested >= expiry
    assert(expired || next_id < 0xffffffff)
    this.card.save({ raw, epoch, cmd: id, expiry, requested, local: expired ? 0 : next_id,
      n: 0, permit: state.absent, phase: expired ? 'expired' : 'waiting', intent: false, unconfirmed: expired },
    expired ? id : high, expired ? next_id : next_id + 1)
    return true
  }
  deliverL (delay = 0) {
    const frame = this.issue()
    this.now += delay
    const b = this.down(frame)
    assert(this.receiveL(b))
    return b
  }
  request (verb) {
    const j = this.job
    assert(j?.local && this.ready && !this.card.locked, 'no verified job')
    if (verb !== op.query) {
      assert(!this.mustQuery, 'query first')
      const now = this.trusted()
      assert(j.phase === 'waiting' && !j.intent && now && now < j.expiry, 'not eligible')
      assert(verb === op.reserve ? !j.n : verb === op.confirm && j.n && j.permit === state.reserved, 'grant order')
    }
    const b = Buffer.alloc(73)
    b.set([71, 1, verb, 0, 3]) // WAIT, REMOTE. No captured UTC or observation digest.
    b.write(j.epoch, 5, 'hex')
    ;[j.local, j.cmd, j.n, j.requested].forEach((v, i) => b.writeUInt32LE(v, 21 + 4 * i))
    this.pendingG = { verb, seq: ++this.up }
    this.mustQuery = true // also covers uncertain delivery in this same session
    const frame = deviceCodec.seal(device, key, this.salt, this.up, b, true)
    assert.equal(frame.length, 149)
    return frame
  }
  // rc1 receive() parses only S. This in-process adapter consumes the same
  // r2_session counters for G and g, never a second nonce stream. It does NOT
  // implement broker retransmission, atomic cross-DB commit or a live dispatcher.
  route (wire) {
    const { salt, seq, plain } = cloudCodec.open(device, key, wire)
    const link = this.c.session(device)
    assert(link.phase === 'active' && link.salt === salt.toString('hex') && seq > link.up, 'stale G')
    this.c.run('UPDATE r2_session SET up=?,last_frame=NULL,reply=NULL WHERE device=? AND salt=?', seq, device, link.salt)
    const response = this.lab.exchange(this.link, seq, plain, this.utc)
    const dn = link.dn + 1
    this.c.run('UPDATE r2_session SET dn=? WHERE device=? AND salt=?', dn, device, link.salt)
    const reply = cloudCodec.seal(device, key, salt, dn, response)
    assert.equal(reply.length, 57)
    return reply
  }
  acceptG (b) {
    const j = this.job, p = this.pendingG
    assert(p && b.length === 20 && b[0] === 103 && b[1] === 1 && b[2] === p.verb &&
      b.readUInt32LE(4) === j.local && b.readUInt32LE(8) === j.cmd && b.readUInt32LE(16) === p.seq, 'unmatched g')
    const permit = b[3], n = b.readUInt32LE(12)
    // A bound grant requires a previously verified number on this card.
    // Otherwise the prerequisite for ever sending CONFIRM is missing.
    assert((!j.n || j.n === n) && (permit !== state.bound || j.n === n) &&
      (j.permit !== state.bound || permit === state.bound) &&
      (permit === state.absent ? p.verb === op.query && !n : n && [state.reserved, state.bound].includes(permit)), 'grant mismatch')
    if (j.n !== n || j.permit !== permit) this.card.save({ ...j, n, permit })
    this.pendingG = null
    this.mustQuery = false
    return permit
  }
  exchange (verb) { return this.acceptG(this.down(this.route(this.request(verb)))) }
  bind () {
    assert.equal(this.exchange(op.reserve), state.reserved)
    assert.equal(this.card.read().job.n, number)
    assert.equal(this.exchange(op.confirm), state.bound)
    assert.equal(this.grant.status, state.bound)
  }
  admit (cutBeforeCall = false) {
    const j = this.job, now = this.trusted()
    if (!j || j.phase !== 'waiting' || j.intent || this.card.locked || !now || this.mustQuery) return false
    if (now >= j.expiry) {
      this.card.save({ ...j, phase: 'expired', unconfirmed: true }, j.cmd)
      return false
    }
    if (j.permit !== state.bound || !j.n) return false
    // If the commit consumed the last safe second, never call hardware or
    // report ACCEPTED. The committed intent is still spent on recovery.
    this.card.save({ ...j, phase: 'accepted', intent: true }, j.cmd, this.card.head.next_id, () => {
      const verifiedAt = this.trusted()
      assert(verifiedAt && verifiedAt < j.expiry, 'admission deadline during readback')
    })
    if (cutBeforeCall) return false
    this.startedAt = this.trusted()
    this.calls.push(j.n) // the only simulated GNSS start site, after commit AND readback
    return true
  }
  complete () {
    const j = this.job
    assert(this.startedAt && j.phase === 'accepted' && this.utc >= this.startedAt + 120)
    const event_id = j.n.toString(16).padStart(8, '0') + '-1'
    const base = { v: 1, device_id: device, event_id, status: 'fix', lat_e6: 1234567, lon_e6: -2430000, hdop_x100: 110, sats_used: 8 }
    const utc = i => new Date((this.startedAt + i * 10 + 9) * 1000).toISOString().slice(0, 19).replace(/\D/g, '')
    const outbox = Array.from({ length: 12 }, (_, i) => JSON.stringify({ ...base, type: 'location_sample',
      index: i + 1, elapsed_s: (i + 1) * 10, utc: utc(i) }))
    outbox.push(JSON.stringify({ ...base, type: 'location', utc: utc(0) }))
    this.card.save({ ...j, phase: 'done', outbox, acknowledged: 0, unconfirmed: true })
    this.startedAt = null
  }
  upload (loseReceipt = false) {
    const j = this.job
    assert(!this.card.locked && j.phase === 'done' && j.intent && j.permit === state.bound &&
      !this.mustQuery && j.acknowledged < 13, 'outbox not ready')
    const payload = j.outbox[j.acknowledged]
    assert(Buffer.byteLength(payload) <= 320)
    const result = this.store.record({ receivedAt: this.now, direction: 'up', deviceId: device,
      clientId: 'fixture', topic: 'lab/up', qos: 1, dup: false, payload })
    // Store's committed receipt inputs stand in for a delivered G2.1 ACK.
    assert.equal(result.eventId, event)
    assert.equal(result.index ?? 13, j.acknowledged + 1)
    if (!loseReceipt) this.card.save({ ...j, acknowledged: j.acknowledged + 1 })
    return result.kind
  }
}

function waiting (x) {
  const s = x.q(cmd)
  assert.deepEqual([s.command_id, s.command_op, s.code, s.reason, s.task_id, s.last_command_id], [cmd, null, 12, 0, 0, 104])
  assert.deepEqual([x.task.state, x.task.event_id, x.task.pending, x.sent], ['unknown', null, true, 1])
  assert.deepEqual(x.calls, [])
}
function locked (x, expected = 'DEVICE_BUSY') {
  for (const action of [edit, { op: 'L' }, { op: '1' }, { op: '4' }]) {
    assert.throws(() => x.c.issue(device, { ...action, request: 'blocked-' + action.op }, 'fixture'), { code: expected })
  }
  assert.equal(x.c.pending(device).command_id, cmd)
  assert.equal(x.sent, 1)
}
function idle (x, phase) {
  assert.equal(x.job.unconfirmed, false)
  assert(x.task.awaiting_confirmation)
  locked(x)
  x.now += 799
  assert.equal(x.c.next(device), null)
  x.now++
  const s = x.q(0)
  assert.deepEqual([s.command_id, s.code, s.last_command_id], [0, 0, cmd])
  assert.equal(x.c.pending(device), null)
  assert.deepEqual([x.task.state, x.sent], [phase, 1])
  assert.equal(x.admit(), false)
}
function expired (x) {
  assert.equal(x.admit(), false)
  assert.equal(x.card.read().job.phase, 'expired')
  const s = x.status()
  assert.deepEqual([s.command_id, s.command_op, s.code, s.task_id, s.last_command_id], [cmd, 'L', 9, 0, cmd])
  assert.equal(x.task.event_id, null)
  assert.deepEqual(x.calls, [])
  idle(x, 'expired')
}

test('unsent queue expires at original TTL without a permit or L', t => {
  const x = new Rig(t)
  x.c.issue(device, order, 'fixture')
  x.now += 30000
  x.q(probe)
  assert.deepEqual([x.task.state, x.sent, x.task.sent_at, x.job, x.grant], ['expired', 0, null, null, undefined])
})

test('Q(105) UNKNOWN keeps 104 and blocks C/L/1/4; G/S and g/K/Q share counters in the adapter', t => {
  const x = new Rig(t)
  const raw = x.deliverL(4000)
  assert.equal(x.receiveL(raw), false)
  const changed = Buffer.from(raw); changed.writeUInt32LE(x.expiry + 30, 1)
  assert.throws(() => x.receiveL(changed), /changed L/)
  assert.equal(x.admit(), false)
  const frame = x.request(op.reserve)
  assert.throws(() => x.c.receive(device, frame, x.owner), { code: 'BAD_ARGUMENT' }) // rc1 has no G route
  const grant = x.route(frame)
  assert.equal(x.acceptG(x.down(grant)), state.reserved)
  assert.equal(x.admit(), false)
  x.now += 6000
  waiting(x); locked(x)
  // action_ready describes a current proof, not availability of the slot.
  assert.equal(x.c.state(device).action_ready, true)
  assert.equal(x.c.next(device), null)
  // B, K, Q(probe), K, L, g(reserve), Q(cmd), K
  assert.deepEqual([x.up, x.dn], [5, 8])
  assert.equal(x.exchange(op.confirm), state.bound)
  assert.deepEqual([x.up, x.dn, x.c.session(device).up, x.c.session(device).dn], [6, 9, 6, 9])
  x.now += 10000
  waiting(x)
  assert.deepEqual([x.job.local, x.job.n, x.job.requested, x.job.expiry], [local, number, origin / 1000 + 4, origin / 1000 + 30])
  assert.equal(x.c.issue(device, order, 'fixture').expiry, x.expiry)
  x.now = x.expiry * 1000
  expired(x)
  assert.equal(x.grant.status, state.bound)
})

test('lost L or no durable identity cannot authorize a retry or a claimed expiry', t => {
  const x = new Rig(t)
  x.issue()
  x.now += 30000
  waiting(x)
  x.reboot()
  waiting(x); locked(x)
  assert.throws(() => x.request(op.query), /no verified job/)
  assert.equal(x.admit(), false)
  assert.equal(x.grant, undefined)
})

test('first L received exactly at expiry commits EXPIRED without spending a local ID or requesting G', t => {
  const x = new Rig(t)
  x.deliverL(30000)
  assert.deepEqual([x.card.head.high, x.card.head.next_id, x.job.phase, x.grant], [cmd, local, 'expired', undefined])
  assert.throws(() => x.request(op.reserve), /no verified job/)
  expired(x)
})

test('G request lost before delivery: only a verified waiting record plus QUERY absent can resume', t => {
  const x = new Rig(t)
  x.deliverL(3000)
  const lost = x.request(op.reserve)
  x.now += 7000
  x.reboot()
  waiting(x)
  assert.throws(() => x.route(lost), /stale G/)
  assert.throws(() => x.request(op.reserve), /query first/)
  assert.equal(x.exchange(op.query), state.absent)
  x.bind()
  assert.deepEqual([x.job.requested, x.job.expiry, x.grant.n], [origin / 1000 + 3, origin / 1000 + 30, number])
  assert(x.admit())
  assert.equal(x.status().task_id, number)
  assert.deepEqual(x.calls, [number])
})

test('inconsistent waiting snapshot locks writes and stays UNKNOWN even after expiry', t => {
  const x = new Rig(t)
  x.deliverL(); x.bind()
  x.card.db.exec("UPDATE journal SET body=json_set(body,'$.intent',json('true'))")
  x.now += 30000
  x.reboot()
  assert(x.card.locked)
  waiting(x)
  assert.equal(x.c.state(device).caps, 0)
  locked(x, 'CAPABILITY_REQUIRED') // issue() checks caps before the busy slot
  assert.throws(() => x.request(op.query), /no verified job/)
  assert.equal(x.admit(), false)
  assert.equal(x.job.phase, 'waiting')
})

test('lost reserve and confirm replies: reconnect then reboot query the same identity before one admission', t => {
  const x = new Rig(t)
  const raw = x.deliverL()
  const lost = x.route(x.request(op.reserve))
  x.now += 10000
  waiting(x)
  x.connect()
  assert(!x.c.state(device).action_ready)
  waiting(x)
  assert.throws(() => x.down(lost), { code: 'auth' })
  assert.throws(() => x.request(op.reserve), /query first/)
  assert.equal(x.exchange(op.query), state.reserved)
  const lostBind = x.route(x.request(op.confirm))
  assert.equal(x.grant.status, state.bound)
  assert.equal(x.admit(), false)
  x.reboot()
  waiting(x)
  assert.throws(() => x.down(lostBind), { code: 'auth' })
  assert.throws(() => x.request(op.confirm), /query first/)
  assert.equal(x.exchange(op.query), state.bound)
  assert.equal(x.job.requested, origin / 1000)
  assert.equal(x.receiveL(raw), false)
  assert.deepEqual([x.card.head.next_id, x.grant.n, x.sent], [460, number, 1])
  x.now = (x.expiry - 1) * 1000
  assert(x.admit())
  assert.equal(x.admit(), false)
  const s = x.status()
  assert.deepEqual([s.code, s.task_id, s.last_command_id, x.task.event_id], [1, number, cmd, event])
  x.now += 10000
  assert.equal(x.q(cmd).code, 1)
  assert.equal(x.task.state, 'accepted')
  assert.deepEqual(x.calls, [number])
})

for (const verb of [op.reserve, op.confirm]) test(`in-flight G ${verb} at exact expiry cannot allocate or bind`, t => {
  const x = new Rig(t)
  x.deliverL()
  if (verb === op.confirm) x.exchange(op.reserve)
  const late = x.request(verb)
  x.now = x.expiry * 1000
  assert.throws(() => x.route(late), /EXPIRED/)
  waiting(x)
  assert.equal(x.exchange(op.query), verb === op.confirm ? state.reserved : state.absent)
  assert.throws(() => x.request(verb), /not eligible/)
  expired(x)
  assert.equal(x.grant?.status, verb === op.confirm ? state.reserved : undefined)
})

test('bound without intent survives reboot, requires QUERY and expires on the original second', t => {
  const x = new Rig(t)
  x.deliverL(6000); x.bind()
  x.reboot()
  waiting(x)
  assert.equal(x.admit(), false)
  x.now = x.expiry * 1000
  assert.equal(x.exchange(op.query), state.bound)
  expired(x)
  assert.equal(x.job.n, number)
})

test('bound in the ledger but missing the pre-confirm card number is not proof of an unused start', t => {
  const x = new Rig(t)
  x.deliverL()
  const beforeNumber = x.card.db.serialize()
  x.bind()
  x.card.db.deserialize(beforeNumber) // divergent snapshot only, not an identical clone
  x.reboot()
  waiting(x)
  assert.throws(() => x.exchange(op.query), /grant mismatch/)
  assert.throws(() => x.request(op.reserve), /query first/)
  assert.equal(x.admit(), false)
  assert.deepEqual([x.job.n, x.grant.n, x.calls], [0, number, []])
})

test('wrong g identity, sequence, number or missing ledger cannot release a bound job', t => {
  const x = new Rig(t)
  x.deliverL()
  const before = x.lab.db.serialize()
  x.bind(); x.connect()
  const g = x.down(x.route(x.request(op.query)))
  for (const offset of [2, 4, 8, 12, 16]) {
    const bad = Buffer.from(g); bad[offset] ^= 1
    assert.throws(() => x.acceptG(bad), /unmatched g|grant mismatch/)
    assert.equal(x.admit(), false)
  }
  x.lab.db.deserialize(before) // simulate losing the grant, never repair/reallocate it
  assert.throws(() => x.exchange(op.query), /NUMBER_MISMATCH/)
  x.now += 30000
  waiting(x); locked(x)
  assert.equal(x.admit(), false)
  assert.equal(x.grant, undefined)
})

for (const fault of ['waiting', 'mapping', 'admission', 'expiry']) test(`card write rollback at ${fault}, clean restart from serialized image`, t => {
  const x = new Rig(t)
  const frame = x.issue()
  if (fault !== 'waiting') x.receiveL(x.down(frame))
  if (['admission', 'expiry'].includes(fault)) x.bind()
  if (fault === 'expiry') x.now += 30000
  const before = x.card.db.serialize()
  x.card.failWrite()
  assert.throws(() => {
    if (fault === 'waiting') x.receiveL(x.down(frame))
    else if (fault === 'mapping') x.exchange(op.reserve)
    else x.admit()
  }, /simulated card write/)
  assert.deepEqual(x.card.db.serialize(), before)
  assert.equal(x.admit(), false)
  assert.throws(() => x.request(op.confirm), /no verified job/)
  x.now += 10000
  waiting(x)
  assert.equal(x.c.state(device).flags & 34, 32)
  x.reboot()
  waiting(x)
  if (fault === 'waiting') {
    assert.deepEqual([x.job, x.card.head.next_id, x.grant], [null, local, undefined])
    return
  }
  assert.equal(x.admit(), false)
  if (fault === 'mapping') {
    assert.equal(x.job.n, 0)
    assert.equal(x.exchange(op.query), state.reserved)
    assert.equal(x.exchange(op.confirm), state.bound)
  } else assert.equal(x.exchange(op.query), state.bound)
  if (fault === 'expiry') return expired(x)
  assert(x.admit())
  assert.deepEqual([x.calls, x.card.read().high, x.card.read().job.intent, x.sent], [[number], cmd, true, 1])
})

for (const cut of ['readback', 'before-call', 'after-call']) test(`one-use intent: ${cut} power cut yields INTERRUPTED and never a second start`, t => {
  const x = new Rig(t)
  const raw = x.deliverL()
  x.bind()
  if (cut === 'readback') {
    x.card.failReadback = true
    assert.throws(() => x.admit(), /simulated readback loss/)
    assert.equal(x.card.head.high, 104)
    assert.equal(x.admit(), false)
  } else {
    assert.equal(x.admit(cut === 'before-call'), cut === 'after-call')
    if (cut === 'after-call') assert.equal(x.status().code, 1)
  }
  const committed = x.card.read()
  assert.deepEqual([committed.high, committed.job.raw, committed.job.local, committed.job.n, committed.job.intent,
    committed.job.phase], [cmd, raw.toString('hex'), local, number, true, 'accepted'])
  x.reboot()
  assert.equal(x.exchange(op.query), state.bound)
  assert.equal(x.receiveL(raw), false)
  assert.equal(x.admit(), false)
  assert.deepEqual([x.task.state, x.task.task_id, x.task.event_id], ['interrupted', number, event])
  idle(x, 'interrupted')
  x.reboot()
  assert.equal(x.admit(), false)
  assert.deepEqual(x.calls, cut === 'after-call' ? [number] : [])
})

test('slow admission readback crosses TTL: no accepted S or call, preserve committed intent on recovery', t => {
  const x = new Rig(t)
  x.deliverL(); x.bind()
  x.now = x.expiry * 1000 - 1
  x.card.beforeReadback = () => { x.now++ }
  assert.throws(() => x.admit(), /admission deadline during readback/)
  assert(x.card.locked && x.card.read().job.intent)
  waiting(x)
  x.reboot()
  assert.equal(x.exchange(op.query), state.bound)
  assert.equal(x.c.one("SELECT count(*) n FROM r2_audit WHERE event='accepted'").n, 0)
  idle(x, 'interrupted')
  assert.deepEqual(x.calls, [])
})

test('RTC absent, soft time, rollback and >60 s drift fail closed; trusted B prevents extending TTL', t => {
  const x = new Rig(t)
  x.deliverL(); x.bind()
  for (const source of [0, 2]) {
    x.source = source
    assert.equal(x.admit(), false)
    assert.equal(x.status().flags & 1, 0)
  }
  x.source = 1
  for (const offset of [-1, 61]) {
    x.rtcOffset = offset
    assert.equal(x.admit(), false)
    x.rtcOffset = 0
    assert.equal(x.admit(), false)
    x.connect()
    waiting(x)
    x.exchange(op.query)
  }
  x.now = x.expiry * 1000
  x.source = 0
  assert.equal(x.admit(), false)
  waiting(x)
  x.source = 1; x.rtcOffset = -10
  expired(x)
})

test('failed completion commit retains the spent intent, no partial result upload or second observation', t => {
  const x = new Rig(t)
  x.deliverL(); x.bind()
  assert(x.admit())
  assert.equal(x.status().code, 1)
  x.now += 120000
  x.card.failWrite()
  assert.throws(() => x.complete(), /simulated card write/)
  assert.equal(x.card.read().job.outbox, undefined)
  x.reboot()
  assert.equal(x.exchange(op.query), state.bound)
  assert.equal(x.admit(), false)
  assert.equal(x.job.phase, 'interrupted')
  assert.equal(x.store.latestLocationTask(device), null)
  assert.deepEqual(x.calls, [number])
  idle(x, 'interrupted')
})

test('complete after TTL: replay only saved G2.1 bytes, lost sample/final receipts, terminal K then idle S', t => {
  const x = new Rig(t)
  const raw = x.deliverL()
  x.bind()
  x.now = (x.expiry - 1) * 1000
  assert(x.admit())
  assert.equal(x.status().task_id, number)
  x.now += 120000
  x.complete()
  const frozen = x.job.outbox.slice()
  for (let i = 0; i < 4; i++) assert.equal(x.upload(), 'location_sample')
  assert.equal(x.upload(true), 'location_sample')
  assert.equal(x.task.state, 'accepted')
  x.reboot()
  assert.throws(() => x.upload(), /outbox not ready/)
  assert.equal(x.exchange(op.query), state.bound)
  assert.equal(x.receiveL(raw), false)
  assert.equal(x.admit(), false)
  assert.equal(x.upload(), 'location_sample_duplicate')
  while (x.job.acknowledged < 12) assert.equal(x.upload(), 'location_sample')
  assert.equal(x.upload(true), 'location')
  assert.equal(x.upload(), 'location_duplicate')
  assert.deepEqual(x.job.outbox, frozen)
  assert.deepEqual(x.store.latestMessages(device, 15).reverse().map(m => m.payload),
    [...frozen.slice(0, 5), ...frozen.slice(4), frozen[12]])
  assert.deepEqual([x.task.event_id, x.task.gnss_received, x.task.gnss_status, x.task.gps_progress], [event, 12, 'fix', 12])
  assert.equal(x.store.latestLocationTask(device).final.utc, JSON.parse(frozen[12]).utc)
  assert.deepEqual(x.calls, [number])
  idle(x, 'done')
})

test('G2.1 fix and 12 samples do not adjudicate UNKNOWN; only the committed L result and idle S release it', t => {
  const x = new Rig(t)
  x.deliverL(); x.bind()
  x.now += 10000
  waiting(x)
  assert(x.admit()) // simulate a lost ACCEPTED S
  x.now += 120000
  x.complete()
  for (let i = 0; i < 13; i++) assert.equal(x.upload(), i < 12 ? 'location_sample' : 'location')
  assert.equal(x.store.latestLocation(device).lastFix.event_id, event)
  assert.deepEqual([x.task.state, x.task.event_id], ['unknown', null])
  locked(x)
  assert.equal(x.q(cmd).code, 2)
  assert.deepEqual([x.task.event_id, x.task.gnss_received, x.task.gnss_status], [event, 12, 'fix'])
  idle(x, 'done')
  assert.deepEqual(x.calls, [number])
})

test('older and late terminal K, failed K persistence and salt change never release before current idle S', t => {
  const x = new Rig(t)
  x.deliverL(); x.bind()
  x.now += 30000
  assert.equal(x.admit(), false)
  const old = x.status(0, false).reply
  const current = x.status(0, false).reply
  assert.throws(() => x.k(old), /exact K/)
  x.now += 10000
  assert.throws(() => x.k(current), /late K/)
  assert(x.job.unconfirmed)
  assert.equal(x.q(0, false).code, 9)
  x.card.failWrite()
  assert.throws(() => x.status(), /simulated card write/)
  assert(x.card.read().job.unconfirmed)
  locked(x)
  x.reboot()
  assert.throws(() => x.down(old), { code: 'auth' })
  idle(x, 'expired')
  x.q(probe)
  assert(x.c.state(device).action_ready)
  assert.deepEqual(x.calls, [])
})

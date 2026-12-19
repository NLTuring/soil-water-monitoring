// The only transport here is stdin/stdout. The reference frames are assertions,
// never the input to the device or a substitute for a scheduler decision.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { once } from 'node:events'
import { hash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { open, parseStatus, down, seal } from '../lib/a3-codec.js'
import { device, key } from './r2-fixture.mjs'
import { FileStation, order, start } from './r2-next-fixture.mjs'

const records = new URL('../../../验证记录/', import.meta.url)
const source = readFileSync(new URL('云端_R2_第五次联调_20261216/gnss-selection-vectors.json', records))
const reference = JSON.parse(source)
const sourceHash = hash('sha256', source)
assert.equal(sourceHash, 'b02f7a9399d4af95b1a50e6907ba9ec56c7c6b2e050e3a7bc40a6961c9626750')
const deviceLog = readFileSync(new URL('A3_R2_第六次联调_20261216/control.log', records), 'utf8')
const active35 = deviceLog.match(/S35 active fixture wire=(A3\.[\w-]+)/)[1]
const original35 = open(device, key, reference.frames[34].wire).plain
const actual35 = open(device, key, active35).plain
assert.deepEqual([...actual35.keys()].filter(i => original35[i] !== actual35[i]), [5])
assert.deepEqual([original35.length, original35[5], actual35[5]], [100, 3, 11])
const finalCounts = { sent: 1, numbers: 1, reserved: 1, bound: 1, accepted: 1, confirmed: 1, review: 0 }

async function withDevice (run) {
  const host = fileURLToPath(new URL('./r2-next-host.py', import.meta.url))
  const child = spawn('python', ['-I', '-B', host], { stdio: ['pipe', 'pipe', 'inherit'] })
  const exit = once(child, 'close')
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]()
  async function ask (command) {
    if (command) child.stdin.write(command + '\n')
    const line = await lines.next()
    assert(!line.done && line.value !== 'ERR', `C driver stopped at ${command ?? 'build'}`)
    return line.value
  }
  try {
    assert.equal(await ask(), 'READY')
    await run(ask)
  } finally {
    child.stdin.end('QUIT\n')
    const [code] = await exit
    assert.equal(code, 0, 'C driver exit')
  }
}

class Joint {
  constructor (ask, name) {
    this.ask = ask; this.name = name
    this.x = new FileStation()
    this.frames = []; this.checkpoints = []; this.salts = new Set()
    this.replays = []
    this.restarts = 0
  }
  get control () { return this.x.control }
  get result () { return this.control.get(device, order.request) }
  get status () { return this.control.state(device) }
  async ok (cmd) { assert.equal(await this.ask(cmd), 'OK', cmd) }
  async stats (expected = {}) {
    const state = JSON.parse(await this.ask('STATS'))
    for (const [k, v] of Object.entries(expected)) assert.equal(state[k], v, `${this.name} #${this.frames.length} device.${k}`)
    return state
  }
  async mark (step, expected) {
    const actual = await this.stats(expected)
    const { starts, invoked, local, n, high, unconfirmed, busy, checked, permit_ok, review, generation, nextId } = actual
    const r = this.result
    this.checkpoints.push({ step, frame: this.frames.length, ms: this.x.ms, starts, invoked, local, n, high, unconfirmed,
      busy, checked, permit_ok, review, generation, nextId, command: r?.state, pending: r?.pending, permit: r?.permit,
      counts: this.x.counts(), replays: this.replays,
      revision: this.control.ledger.verify(device).revision })
  }
  async time (ms, tick = true) {
    assert(ms >= this.x.ms)
    await this.ok(`TIME ${ms}`)
    if (tick) this.x.tick(ms)
    else this.x.ms = ms
  }
  async boot (id = 1, salt = hash('sha256', `${this.name}-${id}`).slice(0, 32)) {
    await this.ok(id === 1 ? `SEED ${salt}` : `BOOT ${id} ${salt}`)
    this.x.attach()
    await this.stats({ boot: id, salt, up: 0, down: 0 })
  }
  restart () {
    const old = this.control.session(device), before = this.x.counts()
    assert(!this.x.sent.length && !this.x.errors.length)
    this.x.reopen(); this.restarts++
    assert.deepEqual(this.x.counts(), before)
    assert(!this.control.session(device) && !this.status.action_ready && !this.status.selection_confirmed)
    if (old) {
      const row = this.control.one('SELECT phase,reply FROM r2_session WHERE device=? AND salt=?', device, old.salt)
      assert(row.phase === 'retired' && row.reply === null)
    } else assert.equal(this.control.one("SELECT count(*) n FROM r2_session WHERE device=? AND phase!='retired'", device).n, 0)
    this.control.ledger.verify(device)
  }
  issue () {
    const r = this.x.issue()
    assert.deepEqual([r.command_id, r.state, r.pending], [105, 'queued', true])
    this.x.queue.kick(device)
  }
  note (wire, direction, op, lost) {
    const { salt, seq, plain } = open(device, key, wire, direction === 'down' ? this.salt : null)
    const hex = salt.toString('hex')
    if (!salt.equals(this.salt ?? Buffer.alloc(0))) {
      assert(direction === 'up' && op === 'S' && !this.salts.has(hex))
      this.salt = salt; this.salts.add(hex); this.upSeq = this.dnSeq = 0
    }
    assert.equal(seq, direction === 'up' ? ++this.upSeq : ++this.dnSeq)
    assert.equal(String.fromCharCode(plain[0]), op, `${this.name} #${this.frames.length + 1} ${direction}`)
    this.frames.push({ direction, salt: hex, seq, op, bytes: wire.length, plain_hex: plain.toString('hex'), wire,
      elapsed_ms: this.x.ms, lost })
    return plain
  }
  async up (op, lost = false) {
    const wire = await this.ask('NEXT')
    assert(wire.startsWith('A3.'), `${this.name} missing ${op} after #${this.frames.length}, got ${wire}`)
    const plain = this.note(wire, 'up', op, lost)
    if (!lost) this.x.receive(wire)
    return plain
  }
  async down (op, { lost = false, hold = false, id } = {}) {
    const packet = this.x.sent.shift()
    assert(packet, `${this.name} missing ${op} after #${this.frames.length}, ${this.x.errors}`)
    const plain = this.note(packet.wire, 'down', op, lost)
    if (id != null) assert(plain.equals(down({ op, command_id: id })))
    if (op === 'K') {
      const up = this.frames.findLast(r => r.direction === 'up')
      const s = parseStatus(Buffer.from(up.plain_hex, 'hex'))
      assert(plain.equals(down({ op, ack_up_seq: up.seq, actual_version: s.config.version, command_id: s.command_id })))
    }
    if (!lost) await this.ok(`IN ${packet.wire}`)
    if (!hold) packet.done()
    else this.complete = packet.done
    assert.deepEqual(this.x.errors, [])
    return plain
  }
  async exchange (op, reply, options) {
    const request = await this.up(op)
    const response = await this.down(reply, options)
    return { request, response }
  }
  async hello () {
    await this.exchange('S', 'B'); await this.exchange('S', 'K')
    assert(this.status.handshake_verified && !this.status.action_ready)
  }
  async query (id, options) {
    await this.down('Q', { id })
    const { request } = await this.exchange('S', 'K', options)
    const s = parseStatus(request)
    if (id) assert.deepEqual([s.command_id, s.code, s.task_id, s.last_command_id], [id, 12, 0, 104])
    return s
  }
  async initial (loseFinal = false) {
    await this.hello(); await this.exchange('V', 'v')
    this.issue(); await this.query(0xffffffff)
    assert(this.status.action_ready && !this.status.selection_confirmed && !this.x.sent.length)
    await this.exchange('V', 'v', { lost: loseFinal })
    const l = await this.down('L')
    assert.deepEqual([l.readUInt32LE(1), l.readUInt32LE(5)], [start + 30, 105])
    await this.mark('L stored', { local: 459, n: 0, nextId: 460, cmd: 105, starts: 0, high: 104, installed: +!loseFinal })
    assert.equal(await this.ask('ADMIT'), '0')
  }
  async grant (verb, state, lost = false) {
    const { request, response } = await this.exchange('G', 'g', { lost })
    assert.deepEqual([request[2], request.readUInt32LE(21), request.readUInt32LE(25)], [verb, 459, 105])
    assert.deepEqual([response[2], response[3], response.readUInt32LE(4), response.readUInt32LE(8),
      response.readUInt32LE(12), response.readUInt32LE(16)], [verb, state, 459, 105, state ? 464 : 0, this.upSeq])
  }
  async admit () {
    await this.mark('bound, not accepted', { permit_ok: 1, starts: 0, high: 104, n: 464, local: 459 })
    assert.equal(this.x.counts().accepted, 0)
    assert.equal(await this.ask('ADMIT'), '1')
    assert.equal(await this.ask('ADMIT'), '0')
    await this.exchange('S', 'K')
    assert.deepEqual([this.status.flags, this.status.gnss_busy, this.result.state, this.result.task_id], [11, true, 'accepted', 464])
    await this.mark('accepted', { busy: 1, high: 105, starts: 1, invoked: 1 })
  }
  async interrupt (lost = false) {
    await this.ok('INTERRUPT')
    await this.exchange('S', 'K', { lost })
    assert(this.result.awaiting_confirmation && this.result.state === 'interrupted')
    await this.mark(lost ? 'terminal K lost' : 'terminal K delivered', { unconfirmed: +lost, starts: 1, busy: 0 })
  }
  async release (expected = finalCounts) {
    const at = this.x.ms
    await this.time(at + 799)
    assert(!this.x.sent.length && this.result.pending)
    await this.time(at + 800)
    const s = await this.query(0, { hold: true })
    assert.deepEqual([s.command_id, s.last_command_id, this.result.pending], [0, 105, false])
    assert(!this.control.pending(device))
    await this.mark('idle S, last=105', { unconfirmed: 0, waiting: 0, high: 105, starts: expected.accepted, invoked: expected.accepted })
    assert.deepEqual(this.x.counts(), expected)
    // Stop at the idle K. Completing it could legitimately probe for a new job.
  }
  report () {
    assert.deepEqual(this.x.errors, [])
    assert.equal(this.frames.filter(f => f.op === 'L').length, this.x.counts().sent)
    return { name: this.name, serviceReopens: this.restarts, counts: this.x.counts(), checkpoints: this.checkpoints,
      replays: this.replays, audit: this.x.db.prepare('SELECT at,event,detail FROM r2_audit WHERE device=? ORDER BY id').all(device),
      observations: this.observations, frames: this.frames }
  }
}

async function baseline (j) {
  await j.boot(1, reference.frames[0].salt)
  await j.initial(true)
  assert.equal(await j.ask('NEXT'), '-')
  await j.time(701); await j.exchange('V', 'v')
  await j.grant(1, 1); await j.grant(3, 2)
  await j.time(10701); await j.query(105)
  j.restart()
  await j.boot(2, reference.frames[21].salt)
  await j.hello(); await j.query(105)
  await j.exchange('V', 'v'); await j.exchange('V', 'v'); await j.grant(2, 2)
  assert(!j.status.action_ready && j.status.selection_confirmed)
  await j.admit(); await j.interrupt(); await j.release()
  assert.equal(j.frames.length, 41)
  for (const [i, expected] of reference.frames.entries()) {
    const active = i === 34 ? { ...expected, wire: active35, plain_hex: actual35.toString('hex') } : expected
    assert.deepEqual(j.frames[i], active, `frame #${i + 1}`)
  }
}

async function recover (j, status, loseK = false) {
  await j.hello()
  await j.query(105, { lost: loseK })
  if (loseK) {
    await j.mark('Q(105) K lost', { checked: 0, waiting: 1, starts: 0, high: 104 })
    assert.equal(await j.ask('NEXT'), '-')
    await j.time(j.x.ms + 10000)
    await j.query(105)
  }
  await j.stats({ checked: 1, permit_ok: 0, prior: 105, starts: 0 })
  await j.exchange('V', 'v'); await j.exchange('V', 'v')
  assert(!j.status.action_ready)
  await j.grant(2, status)
  await j.mark(`QUERY ${['absent', 'reserved', 'bound'][status]}`, { high: 104, starts: 0, local: 459, nextId: 460 })
  if (!status) await j.grant(1, 1)
  if (status < 2) await j.grant(3, 2)
}

async function finish (j) {
  await j.admit(); await j.interrupt(); await j.release()
}

async function cold (j, status, loseK = false) {
  await j.boot(); await j.initial()
  if (status) await j.grant(1, 1, status === 1)
  if (status === 2) await j.grant(3, 2, true)
  await j.mark('before reset', { starts: 0, invoked: 0, n: status === 2 ? 464 : 0, permit_ok: 0 })
  j.restart(); await j.boot(2)
  await recover(j, status, loseK); await finish(j)
}

async function probeKLost (j) {
  // Hold the choice's completion, so P reaches the cloud before the probe.
  // The returning v is queued ahead of Q, and the device can receive L even
  // though it has not yet consumed K for its Q response.
  await j.boot(); await j.hello(); j.issue()
  await j.exchange('V', 'v', { hold: true })
  await j.up('V'); j.complete(); await j.down('v')
  await j.query(0xffffffff, { lost: true })
  await j.down('L')
  await j.mark('probe K lost, L saved and new salt', { boot: 1, ready: 0, proven: 0, installed: 0,
    cmd: 105, local: 459, prior: 105, high: 104, nextId: 460, starts: 0 })
  assert.equal(await j.ask('ADMIT'), '0')
  await recover(j, 0); await finish(j)
}

async function bound (j) {
  await j.boot(); await j.initial(); await j.grant(1, 1); await j.grant(3, 2)
}

async function lostBinding (j) {
  await j.boot(); await j.initial(); await j.grant(1, 1); await j.grant(3, 2, true)
  assert.equal(await j.ask('ADMIT'), '0')
  await j.time(9999); assert.equal(await j.ask('NEXT'), '-')
  await j.time(10000); await j.query(105); await j.grant(2, 2)
  await finish(j)
}

async function lostTerminal (j, reboot) {
  await bound(j); await j.admit(); await j.interrupt(true)
  if (reboot) {
    j.restart(); await j.boot(2); await j.hello()
    assert.equal(j.result.state, 'interrupted')
    assert.equal(await j.ask('ADMIT'), '0')
  } else {
    await j.time(800); await j.down('Q', { id: 0 })
    const { request } = await j.exchange('S', 'K')
    const s = parseStatus(request)
    assert.deepEqual([s.command_id, s.code, s.task_id], [105, 7, 464])
  }
  assert(j.result.pending && j.result.awaiting_confirmation)
  await j.mark('terminal repeated, exact K delivered', { unconfirmed: 0, starts: 1, invoked: 1 })
  await j.release()
}

async function serviceOnly (j) {
  await bound(j)
  j.restart()
  await j.ok('REKEY'); j.x.attach()
  await j.stats({ boot: 1, prior: 105, checked: 0, starts: 0 })
  await recover(j, 2); await finish(j)
}

async function intentCut (j) {
  await bound(j); await j.admit()
  j.restart(); await j.boot(2)
  await j.stats({ recent_code: 7, recent_task: 464, starts: 1, invoked: 1, unconfirmed: 1 })
  await j.hello()
  assert.equal(await j.ask('ADMIT'), '0')
  assert(j.result.state === 'interrupted' && j.result.pending)
  await j.release()
}

async function expiry (j) {
  await bound(j)
  await j.time(30000, false)
  assert.equal(await j.ask('ADMIT'), '0')
  await j.exchange('S', 'K')
  assert.deepEqual([j.result.state, j.result.task_id, j.result.pending, j.result.permit.n], ['expired', 0, true, 464])
  await j.release({ ...finalCounts, accepted: 0 })
}

async function localWait (j) {
  await j.boot(); await j.hello(); await j.exchange('V', 'v'); await j.query(0xffffffff)
  await j.exchange('V', 'v'); await j.ok('LOCAL')
  for (const [verb, state] of [[1, 1], [3, 2]]) {
    const { request, response } = await j.exchange('G', 'g')
    assert.deepEqual([request[2], request[4], request.readUInt32LE(25), response[3], response.readUInt32LE(12)], [verb, 1, 0, state, 464])
  }
  assert.equal(await j.ask('ADMIT'), '1'); assert.equal(await j.ask('ADMIT'), '0')
  await j.mark('local start, remote high unchanged', { high: 104, cmd: 0, starts: 1, invoked: 1, n: 464 })
  assert.deepEqual(j.x.counts(), { ...finalCounts, sent: 0, accepted: 0, confirmed: 0 })
}

async function lostMapping (j) {
  await j.boot(); await j.initial()
  // Deliberately roll back BOTH cloud copies. A matching old tip by itself
  // cannot reveal that loss. Here the surviving device still knows n=464.
  const old = join(j.x.dir, 'before-first-G.sqlite')
  j.x.db.prepare('VACUUM INTO ?').run(old)
  const tip = j.x.anchor.read(device)
  await j.grant(1, 1); await j.grant(3, 2)
  await j.mark('bound before simultaneous rollback', { n: 464, starts: 0, permit_ok: 1 })
  j.x.file = old; j.x.anchor.tips.set(device, tip)
  j.x.reopen(); j.restarts++
  assert.equal(j.control.ledger.review(device), null)
  await j.boot(2); await j.hello(); await j.query(105)
  await j.exchange('V', 'v'); await j.exchange('V', 'v')
  const { request, response } = await j.exchange('G', 'e')
  assert.deepEqual([request[2], request.readUInt32LE(29), response[2], response[3], response.readUInt32LE(12),
    response.readUInt32LE(16)], [2, 464, 2, 3, 464, j.upSeq])
  assert.equal(j.status.permit_review, 'NUMBER_MISMATCH')
  assert.equal(j.result.state, 'unknown'); assert(j.result.pending)
  assert.equal(await j.ask('ADMIT'), '0'); assert.equal(await j.ask('NEXT'), '-')
  await j.mark('known n missing, both ends stopped', { n: 464, review: 3, high: 104, starts: 0, invoked: 0 })
  j.restart()
  assert.equal(j.status.permit_review, 'NUMBER_MISMATCH')
  assert.deepEqual(j.x.counts(), { sent: 1, numbers: 0, reserved: 0, bound: 0, accepted: 0, confirmed: 0, review: 1 })
}

async function firstErrorLost (j, reason) {
  if (reason === 3) {
    await j.boot(1, reference.frames[0].salt)
    await j.initial()
    const old = join(j.x.dir, `before-error-${j.name}.sqlite`)
    j.x.db.prepare('VACUUM INTO ?').run(old)
    const tip = j.x.anchor.read(device)
    await j.grant(1, 1); await j.grant(3, 2)
    j.x.file = old; j.x.anchor.tips.set(device, tip)
    j.x.reopen(); j.restarts++
  } else {
    await bound(j)
    j.x.control.ledger.changePolicy(device, 8, 0)
    j.x.control.ledger.changePolicy(device, 9, 3)
    j.restart()
  }
  await j.boot(2, hash('sha256', `${j.name}-device-reset`).slice(0, 32))
  await j.hello(); await j.query(105)
  await j.exchange('V', 'v'); await j.exchange('V', 'v')
  const offered = await j.ask('NEXT')
  assert(offered.startsWith('A3.'), `expected QUERY G, got ${offered}`)
  const request = j.note(offered, 'up', 'G', false)
  assert.deepEqual([request[2], request.readUInt32LE(21), request.readUInt32LE(25), request.readUInt32LE(29)],
    [2, 459, 105, 464])
  j.x.receive(offered)
  const dropped = j.x.sent.shift()
  assert(dropped)
  const { plain: firstError, seq: errorSeq } = open(device, key, dropped.wire, j.salt)
  assert.deepEqual([firstError[0], firstError[2], firstError[3], firstError.readUInt32LE(4),
    firstError.readUInt32LE(8), firstError.readUInt32LE(12), firstError.readUInt32LE(16)],
  [101, 2, reason, 459, 105, 464, j.upSeq])
  j.note(dropped.wire, 'down', 'e', true)
  dropped.done()
  const before = j.x.counts()

  // QoS-style replay of the exact authenticated uplink returns the cached reply.
  j.x.receive(offered)
  const cached = j.x.sent.shift()
  assert(cached && cached.wire === dropped.wire)
  j.replays.push({ kind: 'same-uplink-frame', uplink: offered, firstReply: dropped.wire,
    replayReply: cached.wire, identical: true })
  cached.done()

  // Application retry uses a new shared uplink sequence but the same request.
  const retry = seal(device, key, j.salt, j.upSeq + 1, request, true)
  j.note(retry, 'up', 'G', false)
  j.x.receive(retry)
  const stable = j.x.sent.shift()
  assert(stable)
  const currentError = open(device, key, stable.wire, j.salt)
  assert.deepEqual([currentError.plain[3], currentError.plain.readUInt32LE(4),
    currentError.plain.readUInt32LE(8), currentError.plain.readUInt32LE(12), currentError.plain.readUInt32LE(16)],
  [reason, 459, 105, 464, j.upSeq])
  assert(currentError.seq > errorSeq)
  j.note(stable.wire, 'down', 'e', false)
  stable.done()
  j.replays.push({ kind: 'new-uplink-sequence', uplink: retry, reason: currentError.plain[3],
    ack_up_seq: currentError.plain.readUInt32LE(16), down_seq: currentError.seq, cipher: stable.wire })
  assert.deepEqual(j.x.counts(), before)
  assert.deepEqual(j.x.counts(), reason === 3
    ? { sent: 1, numbers: 0, reserved: 0, bound: 0, accepted: 0, confirmed: 0, review: 1 }
    : { sent: 1, numbers: 1, reserved: 1, bound: 1, accepted: 0, confirmed: 0, review: 1 })

  // Deliver only the cached error. The device must latch the hold.
  await j.ok(`IN ${cached.wire}`)
  const held = await j.stats({ boot: 2, local: 459, n: 464, high: 104, starts: 0, invoked: 0, review: reason })
  assert.equal(held.waiting, 0)
  assert.equal(j.result.state, 'unknown'); assert.equal(j.result.pending, true)
  assert.equal(await j.ask('ADMIT'), '0'); assert.equal(await j.ask('NEXT'), '-')
  await j.mark('first e delivered after same-frame replay; new-seq error captured separately',
    { local: 459, n: 464, high: 104, starts: 0, invoked: 0, review: reason })

  // Cold remount checks that no implicit business unlock was persisted.
  j.restart()
  await j.ok('REMOUNT 3')
  j.x.attach()
  const cold = await j.stats({ boot: 3, local: 459, n: 464, high: 104, starts: 0, invoked: 0, review: reason })
  assert.equal(cold.waiting, 0); assert.equal(await j.ask('NEXT'), '-'); assert.equal(await j.ask('ADMIT'), '0')
  assert.equal(j.result.state, 'unknown'); assert.equal(j.result.pending, true)
  await j.mark('cold remount remains locked', { local: 459, n: 464, high: 104, starts: 0, invoked: 0, review: reason })
}
async function firstErrorLostNumberMismatch (j) { await firstErrorLost(j, 3) }
async function firstErrorLostReview (j) { await firstErrorLost(j, 8) }

async function capture (j) {
  await bound(j); await j.admit()
  j.x.ms = Number(await j.ask('COLLECT'))
  assert.equal(j.x.ms, 120000)
  const obs = JSON.parse(await j.ask('OBS'))
  assert.deepEqual([obs.closed, obs.ack, obs.tag], [12, 0, 2])
  // Hold the terminal K completion while the separate G2.1 channel drains.
  await j.exchange('S', 'K', { hold: true })
  assert(j.result.pending && j.result.state === 'done' && j.result.gps_progress === 12)
  const records = []
  for (let index = 1; index <= 13; index++) {
    const wire = await j.ask('NEXT')
    const body = JSON.parse(wire)
    assert.equal(body.event_id, '000001d0-1')
    assert.equal(body.index, index === 13 ? undefined : index)
    const message = { receivedAt: start * 1000 + j.x.ms, direction: 'up', deviceId: device,
      clientId: 'demo', topic: 'demo/up', qos: 1, payload: wire }
    const stored = j.x.store.record(message)
    assert.equal(stored.kind, index === 13 ? 'location' : 'location_sample')
    const receipt = stored.index ? `sample_saved:${device}:${stored.eventId}:${stored.index}` : `saved:${device}:${stored.eventId}`
    records.push({ wire, receipt, lost: index === 7 })
    if (index === 7) {
      await j.time(j.x.ms + 10000, false)
      const repeat = await j.ask('NEXT')
      assert.equal(repeat, wire)
      const duplicate = j.x.store.record({ ...message, receivedAt: start * 1000 + j.x.ms, dup: true, payload: repeat })
      assert.equal(duplicate.kind, 'location_sample_duplicate')
      records.push({ wire: repeat, receipt, lost: false })
    }
    await j.ok(`ACK ${receipt}`)
    assert.equal(JSON.parse(await j.ask('OBS')).ack, index)
  }
  const waiting = j.result.observation
  assert.deepEqual([waiting.state, waiting.reason, waiting.hasFinal, waiting.sampleCount, waiting.missing],
    ['waiting', 'RESULT_REFERENCE', true, 12, []])
  assert(j.result.pending && j.result.awaiting_confirmation)
  await j.mark('G2.1 saved, still awaiting idle S', { starts: 1, high: 105, unconfirmed: 0 })
  const confirm = j.frames.find(f => f.op === 'G' && f.plain_hex.startsWith('470103')).plain_hex
  const tip = j.x.anchor.read(device)
  j.control.ledger.recordReference(device, { tip, generation: 7, confirm, expiry: start + 30, digest: obs.digest })
  const verified = j.result.observation
  assert.equal(verified.state, 'verified')
  assert.equal(verified.actual, obs.digest)
  assert(j.result.pending)
  j.observations = { records, deviceDigest: obs.digest, waiting, verified, referenceRevision: tip.revision }
  j.complete()
  const idle = await j.query(0, { hold: true })
  assert.equal(idle.command_id, 0); assert.equal(idle.last_command_id, 105)
  assert(!j.result.pending)
  await j.mark('idle S after independent reference', { starts: 1, high: 105, unconfirmed: 0 })
  j.restart()
  assert.deepEqual(j.x.counts(), finalCounts)
  assert.deepEqual(j.result.observation, verified)
}

const cases = { baseline, beforeFirstG: j => cold(j, 0), lostOriginalQueryK: j => cold(j, 0, true),
  lostProbeK: probeKLost, lostReservationAndReset: j => cold(j, 1), lostBinding,
  lostBindingAndReset: j => cold(j, 2), serviceOnly, intentCut,
  lostTerminalK: j => lostTerminal(j, false), lostTerminalKAndReset: j => lostTerminal(j, true),
  expiry, localWait, lostMapping, firstErrorLostNumberMismatch, firstErrorLostReview, capture }
await withDevice(async ask => {
  const results = []
  for (const [name, run] of Object.entries(cases)) {
    const joint = new Joint(ask, name)
    try {
      await run(joint)
      const result = joint.report()
      results.push(result)
      console.error('PASS', name, result.frames.length, 'frames', JSON.stringify(result.counts))
    } finally { joint.x.close() }
  }
  const output = JSON.stringify({ station: device, sourceHash, active35, timing: 'logical ms', transport: 'pipes + in-memory queue', results }, null, 2)
  if (process.argv[2]) writeFileSync(join(process.argv[2], 'pipe.json'), output + '\n', { flag: 'wx' })
  else console.log(output)
})

// Public device-side simulation for the cloud confirmation tests. No device
// code or transport imports. A new fixture uses fresh salts unless supplied.
import { randomBytes } from 'node:crypto'
import { Store } from '../lib/store.js'
import { open, seal, down } from '../lib/a3-codec.js'
import { device, key, options, statusBody } from './r2-fixture.mjs'
import { op, state } from './gnss-permit-model.mjs'
import { offer, grantRequest, matchExtension } from './gnss-wire-model.mjs'
import { ledgerSnapshot, restoreLedger } from './gnss-ledger-recovery.mjs'
import { SelectionLab, selectionWindowMs, confirmation } from './gnss-selection.mjs'

export const epoch = '11'.repeat(16), start = 1797383000
export const order = { op: 'L', request: 'selection-L-105', ttl_s: 30 }
const check = (ok, reason) => { if (!ok) throw new Error(reason) }

export class SelectionFixture {
  constructor (policy = {}) {
    this.policy = { migrated: true, peer: true, caps: 3, generation: 1, immediate: false, ...policy }
    this.elapsed = 0
    this.frames = []
    this.open(new Store(':memory:').db)
    this.cloud.permits.provision(device, epoch, 464)
    this.job = null
    this.starts = 0
  }
  open (db) {
    this.db = db
    this.cloud = new SelectionLab(db, { ...options, now: () => start * 1000 + this.elapsed,
      monotonic: () => this.elapsed }, () => this.policy)
  }
  close () { this.db.close() }
  restart () {
    const { image, witness } = ledgerSnapshot(this.db)
    const restored = restoreLedger(image, witness)
    this.close(); this.open(restored)
  }
  get utc () { return start + Math.floor(this.elapsed / 1000) }
  get audit () {
    return this.db.prepare('SELECT event,count(*) AS n FROM r2_audit WHERE device=? GROUP BY event ORDER BY event').all(device)
      .reduce((all, r) => ({ ...all, [r.event]: r.n }), {})
  }
  advance (ms) { this.elapsed += ms }
  connect (salt = randomBytes(16), boot = 1) {
    this.owner = {}; this.salt = salt; this.boot = boot
    this.cloud.connect(device, this.owner)
    this.up = 0; this.dn = 0; this.challenge = null
    this.proposal = null; this.installed = null; this.waiting = null; this.confirmed = false
    this.challenge = this.report().plain.toString('hex', 2, 18)
    this.report()
  }
  note (wire, direction, lost = false) {
    const { plain, seq } = open(device, key, wire, direction === 'up' ? null : this.salt)
    this.frames.push({ direction, salt: this.salt.toString('hex'), seq, op: String.fromCharCode(plain[0]),
      bytes: wire.length, plain_hex: plain.toString('hex'), wire, elapsed_ms: this.elapsed, lost })
  }
  send (body, { dropUp = false, dropDown = false } = {}) {
    const frame = seal(device, key, this.salt, ++this.up, body, true)
    this.note(frame, 'up', dropUp)
    if (dropUp) return { frame }
    const wire = this.cloud.receive(device, frame, this.owner)
    this.note(wire, 'down', dropDown)
    return { frame, wire, ...(!dropDown && this.deliver(wire)) }
  }
  deliver (wire) {
    const { plain, seq } = open(device, key, wire, this.salt)
    check(seq > this.dn, 'STALE_DOWN')
    this.dn = seq
    return { plain, seq }
  }
  report (patch = {}) {
    const body = statusBody({ state_epoch: epoch, boot_id: this.boot, utc: this.utc, last_command_id: 104,
      challenge: this.challenge, ...patch })
    const response = this.send(body)
    if (this.challenge) {
      const k = down({ op: 'K', ack_up_seq: this.up, actual_version: body.readUInt32LE(30), command_id: body.readUInt32LE(50) })
      check(response.plain.equals(k), 'WRONG_K')
    } else check(response.plain[0] === 66, 'NO_CHALLENGE')
    return response
  }
  propose (mask = 3, loss) {
    check(!this.proposal, 'REKEY')
    const body = offer(epoch, mask)
    this.proposal = { body, up: this.up + 1, started: this.elapsed }
    const selection = this.send(body, loss)
    if (selection.plain) this.install(selection)
    return selection
  }
  inWindow () {
    const age = this.elapsed - this.proposal.started
    return age >= 0 && age < selectionWindowMs
  }
  install ({ plain, seq }) {
    check(!this.installed && this.proposal && this.inWindow(), 'NO_SELECTION')
    const { caps } = matchExtension(this.proposal.body, this.proposal.up, plain)
    this.installed = { caps, dn: seq, prefix: Buffer.from(plain.subarray(0, 20)) }
  }
  evidence () {
    check(this.installed && this.inWindow(), 'REKEY')
    return confirmation(epoch, this.installed.caps, this.proposal.up, this.installed.dn)
  }
  confirm (loss) {
    check(!this.confirmed, 'ALREADY_CONFIRMED')
    const body = this.evidence()
    this.waiting = this.up + 1
    const response = this.send(body, loss)
    if (response.plain) this.accept(response.plain)
    return response
  }
  accept (plain) {
    check(this.waiting && this.installed && this.inWindow() && plain.length === 24 &&
      plain.subarray(0, 20).equals(this.installed.prefix) && plain.readUInt32LE(20) === this.waiting, 'UNMATCHED_RECEIPT')
    this.waiting = null; this.confirmed = true
  }
  query (id = 0xffffffff) {
    const wire = this.cloud.next(device)
    this.note(wire, 'down')
    const { plain } = this.deliver(wire)
    check(plain.equals(down({ op: 'Q', command_id: id })), 'WRONG_QUERY')
    return this.report(id ? { command_id: id, code: 12 } : { last_command_id: 105 })
  }
  queue () { return this.cloud.issue(device, order, 'fixture') }
  deliverL () {
    const wire = this.cloud.next(device)
    check(wire && this.installed && !this.job, 'NO_NEW_L')
    this.note(wire, 'down')
    const { plain } = this.deliver(wire)
    check(plain.length === 9 && plain[0] === 76 && plain.readUInt32LE(5) === 105, 'UNEXPECTED_L')
    this.job = { cmd: 105, local: 459, requested: this.utc, expiry: plain.readUInt32LE(1), epoch,
      n: 0, phase: 'waiting', intent: false }
    return this.job
  }
  grant (verb) {
    check(this.job && this.confirmed, 'WAIT_CONFIRMATION')
    const request = grantRequest(verb, this.job)
    const answer = matchExtension(request, this.up + 1, this.send(request).plain)
    if (!answer.error) {
      const job = this.job
      check((!job.n || job.n === answer.n) && (answer.status !== state.bound || job.n === answer.n), 'CHECK_MAPPING')
      job.n = answer.n; job.grant = answer.status; job.checked = this.salt.toString('hex')
    }
    return answer
  }
  admit () {
    const j = this.job
    check(this.confirmed && j?.phase === 'waiting' && !j.intent && j.n && j.grant === state.bound &&
      j.checked === this.salt.toString('hex') && this.utc < j.expiry, 'NO_START')
    j.intent = true; j.phase = 'accepted'; this.starts++
    this.report({ command_id: j.cmd, command_op: 'L', last_command_id: j.cmd, task_id: j.n, code: 1 })
  }
}

export function selectionVectors () {
  const x = new SelectionFixture()
  try {
    x.connect(Buffer.from('926597872fc3fe102ab91263668abc05', 'hex'))
    x.propose(); x.queue(); x.query()
    check(x.cloud.next(device) === null, 'PREMATURE_L')
    x.confirm({ dropDown: true })
    x.deliverL(); x.advance(701); x.confirm()
    x.grant(op.reserve); x.grant(op.confirm)
    x.advance(10000); x.query(105)
    x.restart(); x.connect(Buffer.from('29120b28b78333f9db7f026c76d564d5', 'hex'), 2)
    x.query(105); x.propose(); x.confirm(); x.grant(op.query)
    check(x.job.n === 464 && x.job.grant === state.bound && x.audit.sent === 1 && !x.cloud.state(device).action_ready, 'RECOVERY')
    x.admit()
    x.report({ command_id: 105, command_op: 'L', last_command_id: 105, task_id: 464, code: 7, reason: 10 })
    x.advance(800); x.query(0)
    check(!x.cloud.pending(device) && x.starts === 1 && x.audit.sent === 1, 'RELEASE')
    return { synthetic: true, transport: 'in-process', timing: 'logical test clock', station: device, epoch, start,
      local: 459, command: 105, permit: 464, expiry: x.job.expiry, starts: x.starts, audit: x.audit, frames: x.frames }
  } finally { x.close() }
}

if (import.meta.main) console.log(JSON.stringify(selectionVectors(), null, 2))

// Opt-in, isolated A3S3 path. A persisted enrollment must never silently
// fall through to legacy numbering when a service is reopened without policy.
import { ActionControl } from './action-control.js'
import { open, seal, down, requireField as check } from './a3-codec.js'
import { PermitLedger, eventId } from './permit-ledger.js'
import { auditObservation } from './gnss-observations.js'
import { selection, confirmation, selectionReply, selectionWindowMs, parseGrantRequest,
  grantReply, errorReply, reasons, op, state } from './gnss-codec.js'

const MAX = 0xffffffff
const names = ['absent', 'reserved', 'bound', 'cancelled']
const pause = new Set(['IDENTITY_CONFLICT', 'NUMBER_MISMATCH', 'COMMAND_CONFLICT', 'NO_SENT_L', 'REVIEW', 'EXHAUSTED'])

export class PermitControl extends ActionControl {
  constructor (db, options) {
    super(db, options)
    this.monotonic = options.monotonic ?? (() => performance.now())
    this.ledger = new PermitLedger(this, options.permits)
  }
  enabled (id) { return this.ledger.sites.has(id) }
  stationTx (id, fn) {
    return this.enabled(id) ? this.ledger.transact(id, fn) : super.stationTx(id, fn)
  }
  state (id) {
    const s = super.state(id)
    if (!s || !this.enabled(id)) return s
    const policy = this.ledger.station(id), review = this.ledger.review(id, policy)
    const session = this.session(id)
    const v = session && this.ledger.session(id, session.salt)
    const valid = !review && s.handshake_verified && v && v.generation === policy.generation && v.mask === policy.mask
    return { ...s, permit_enabled: true, permit_review: review, review_generation: policy?.generation,
      gnss_busy: !!(s.flags & 8), selection_confirmed: !!(valid && v.consumed),
      action_ready: !!(valid && s.action_ready) }
  }
  observation (id, epoch, local) {
    const grant = this.one('SELECT * FROM r2_permit WHERE device=? AND epoch=? AND local=?', id, epoch, local)
    if (grant?.status !== state.bound) return null
    if (grant.reference && !this.db.isTransaction) {
      try { this.ledger.verify(id) } catch { /* Show the hold below, never a stale verified group. */ }
    }
    const event = eventId(grant.n)
    const final = this.one('SELECT status,reason FROM location_events WHERE device_id=? AND event_id=?', id, event)
    const audit = auditObservation(this.db, id, event, grant.reference)
    if (this.ledger.faults.has(id)) Object.assign(audit, { state: 'review', reason: 'RECOVERY_REQUIRED' })
    return { ...audit, event_id: event, status: final?.status ?? null, final_reason: final?.reason ?? null }
  }
  public (r) {
    const result = super.public(r)
    if (!result || result.op !== 'L' || !this.enabled(r.device)) return result
    const grant = this.ledger.byCommand(r.device, r.epoch, r.command_id)
    const observed = grant?.status === state.bound && this.observation(r.device, r.epoch, grant.local)
    const review = this.ledger.review(r.device)
    result.permit = { local: grant?.local ?? null, n: grant?.n ?? null, status: names[grant?.status ?? 0], review }
    if (observed) {
      result.observation = observed
      if (r.event_id && r.event_id !== result.observation.event_id) {
        Object.assign(result.observation, { state: 'review', reason: 'RESULT_MAPPING' })
      }
    }
    return result
  }
  issue (id, p, actor) {
    if (this.enabled(id)) check(!this.ledger.review(id), 'PERMIT_REVIEW', 409)
    return super.issue(id, p, actor)
  }
  identityChanged (id, s) {
    if (!this.enabled(id)) return super.identityChanged(id, s)
    // Commit the observed identity and hold even on the very first echo,
    // before an authoritative device snapshot exists. No K is generated.
    const { state_epoch, boot_id, last_command_id } = s
    this.ledger.hold(id, 'STATION_IDENTITY', { cmd: s.command_id, n: s.task_id },
      JSON.stringify({ state_epoch, boot_id, last_command_id }))
    this.retire(id)
    if (this.device(id)) this.block(id, 'STATION_IDENTITY', state_epoch)
    return null
  }
  snapshot (id, s, link, seq, now) {
    if (this.enabled(id)) {
      const policy = this.ledger.station(id)
      if (s.state_epoch !== policy.epoch || s.last_command_id < policy.command_floor ||
          (!this.device(id) && s.last_command_id !== policy.command_floor)) return this.identityChanged(id, s)
      if (link.phase === 'hello') {
        this.run(`INSERT INTO r2_permit_session(device,salt,generation,mask) VALUES(?,?,?,?)`,
          id, link.salt, policy.generation, policy.mask)
      }
    }
    super.snapshot(id, s, link, seq, now)
  }
  canPublishReply (link, frame) {
    const id = link.device
    if (!this.enabled(id)) return true
    if (this.ledger.faults.has(id) || this.device(id)?.blocked) return false
    // Check again after waiting behind another publish. An isolated station
    // can return only the correlated error that caused the business hold.
    this.ledger.verify(id)
    const row = this.ledger.station(id)
    if (!row.mask) return false
    if (!row.review) return link.phase === 'hello' || row.epoch === link.epoch
    return frame === link.reply && open(id, this.keyFor(id), frame, Buffer.from(link.salt, 'hex')).plain[0] === 101
  }
  canDeliver (id, args, s) {
    if (!super.canDeliver(id, args, s)) return false
    if (!this.enabled(id)) return true
    const active = this.active(id)
    if (active && active.command_id === this.ledger.station(id).withdrawn_cmd) return false
    return !s.permit_review && s.handshake_verified && s.action_ready &&
      (args.op !== 'L' || (s.selection_confirmed && !s.gnss_busy))
  }
  next (id) {
    if (!this.enabled(id)) return super.next(id)
    if (this.ledger.review(id)) return null
    const s = this.state(id), active = this.active(id)
    // On an idle Next link the device offers V first. Let the selection
    // precede Q. A recovered command, however, needs Q before it can offer V.
    if (s?.handshake_verified && !this.ledger.session(id, this.session(id).salt)?.offer_up &&
        (!active || ['queued', 'busy'].includes(active.state))) {
      if (active && this.now() >= active.expiry * 1000) this.stationTx(id, () => this.expire(id))
      return null
    }
    return super.next(id)
  }
  encode (link, plain) {
    const id = link.device
    if (this.enabled(id) && plain.op === 'L') {
      const s = this.state(id), row = this.active(id)
      check(this.db.isTransaction && row?.state === 'sent' && row.epoch === link.epoch &&
        row.command_id === plain.command_id && row.expiry === plain.expiry && this.now() < plain.expiry * 1000 &&
        (s.caps & 2) && s.clock_ok && this.canDeliver(id, plain, s), 'L_NOT_NEGOTIATED', 409)
      const original = down(plain).toString('hex')
      const prior = this.one('SELECT * FROM r2_permit_order WHERE device=? AND epoch=? AND cmd=?', id, link.epoch, plain.command_id)
      if (prior) {
        check(prior.original === original && prior.generation === s.review_generation && prior.request === row.request &&
          !this.ledger.byCommand(id, link.epoch, row.command_id), 'ORDER_CONFLICT', 409)
      } else {
        this.run(`INSERT INTO r2_permit_order(device,epoch,cmd,generation,request,expiry,original,first_salt)
          VALUES(?,?,?,?,?,?,?,?)`, id, link.epoch, row.command_id,
          s.review_generation, row.request, row.expiry, original, link.salt)
      }
    }
    return super.encode(link, plain)
  }
  applyResult (id, s, link, seq, now) {
    const r = this.enabled(id) && this.active(id)
    if (r && r.command_id === s.command_id && JSON.parse(r.params).op === 'L') {
      const grant = this.ledger.byCommand(id, link.epoch, r.command_id)
      if ((s.code === 4 && grant) || ((s.task_id || [1, 2, 7, 8].includes(s.code)) &&
          (!grant || grant.status !== state.bound || grant.n !== s.task_id || [4, 9, 11, 12].includes(s.code)))) {
        this.ledger.hold(id, 'RESULT_MAPPING', { cmd: r.command_id, n: s.task_id }, JSON.stringify(s))
        this.block(id, 'RESULT_MAPPING', link.epoch)
        return
      }
    }
    super.applyResult(id, s, link, seq, now)
  }
  receive (id, frame, owner) {
    if (!this.enabled(id)) return super.receive(id, frame, owner)
    check(this.connections.has(id) && this.connections.get(id) === owner, 'DISCONNECTED', 409)
    const { salt, seq, plain } = open(id, this.keyFor(id), frame)
    if (plain[0] === 83) {
      check(!this.ledger.review(id), 'PERMIT_REVIEW', 409)
      return super.receive(id, frame, owner)
    }
    return this.stationTx(id, () => {
      const link = this.session(id), hex = salt.toString('hex')
      check(link?.phase === 'active' && link.salt === hex && this.state(id)?.handshake_verified, 'STALE_SESSION')
      const policy = this.ledger.station(id), suite = this.ledger.session(id, hex)
      check(suite && suite.generation === policy.generation && suite.mask === policy.mask && policy.mask &&
        policy.epoch === link.epoch, 'STALE_POLICY')
      if (seq === link.up) {
        check(link.last_frame === frame && link.reply, 'SEQUENCE_REUSE')
        return link.reply
      }
      check(seq > link.up && link.dn < MAX, 'SEQUENCE')
      let response
      if (plain[0] === 86) {
        check(!this.ledger.review(id), 'PERMIT_REVIEW')
        response = this.select(link, suite, plain, seq)
      } else {
        check(suite.consumed && plain[0] === 71, 'NO_SUITE')
        const req = parseGrantRequest(plain)
        check(req.epoch === link.epoch && (req.verb !== op.confirm || req.n), 'G_FIELDS')
        this.db.exec('SAVEPOINT grant_change')
        try {
          // A3S3 currently implements wait-for-network only. No automatic
          // boot or offline capture is authorized by a capability bit.
          check(!req.mode && req.source !== 2, 'REVIEW', 409)
          response = grantReply(req, this.ledger.apply(link, req, plain, this.now()), seq)
        } catch (error) {
          this.db.exec('ROLLBACK TO grant_change')
          if (!reasons.includes(error.code)) throw error
          if (pause.has(error.code) && !policy.review) this.ledger.hold(id, error.code, req, plain.toString('hex'))
          response = errorReply(error.code, req, seq)
        }
        this.db.exec('RELEASE grant_change')
      }
      const dn = link.dn + 1
      const reply = seal(id, this.keyFor(id), salt, dn, response)
      this.run('UPDATE r2_session SET up=?,dn=?,last_frame=?,reply=? WHERE device=? AND salt=?', seq, dn, frame, reply, id, hex)
      return reply
    })
  }
  select (link, suite, plain, seq) {
    const time = this.monotonic(), { device, salt, epoch } = link
    check(Number.isFinite(time) && time >= 0, 'CLOCK')
    if (plain.length === 20) {
      check(!suite.offer_up, 'SELECTION_REKEY')
      const result = selection(epoch, suite.mask, plain, seq)
      this.run(`UPDATE r2_permit_session SET offer_up=?, selection_dn=?, selected=?, issued=? WHERE device=? AND salt=?`,
        seq, link.dn + 1, result[3], time, device, salt)
      return result
    }
    check(plain.length === 28 && suite.offer_up && seq > suite.offer_up && time >= suite.issued &&
      time - suite.issued < selectionWindowMs, 'SELECTION_TIMEOUT')
    check(plain.equals(confirmation(epoch, suite.selected, suite.offer_up, suite.selection_dn)), 'WRONG_SELECTION')
    if (!suite.consumed) {
      this.run('UPDATE r2_permit_session SET consumed=1 WHERE device=? AND salt=?', device, salt)
      this.audit(device, 'device', null, 'selection_confirmed', JSON.stringify({ generation: suite.generation,
        offer: suite.offer_up, selection: suite.selection_dn, proof: seq, mask: suite.selected }))
    }
    return selectionReply(epoch, suite.selected, seq)
  }
}

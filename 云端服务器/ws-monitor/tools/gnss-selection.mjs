// Fifth-round in-memory controller. The rc1 broker does not enable this suite.
import { WireLab } from './gnss-wire-model.mjs'
import { op, confirmation, selectionReply as receipt, selectionWindowMs } from '../lib/gnss-codec.js'
export { confirmation, selectionWindowMs }

const check = (ok, message) => { if (!ok) throw new Error(message) }

// Separate from WireLab so the old 25-frame fixtures can still be replayed.
// All L orders on this path require explicit opt-in, including after a restore.
export class SelectionLab extends WireLab {
  constructor (db, options, policy) {
    super(db, options, policy)
    this.monotonic = options.monotonic ?? (() => performance.now())
    this.db.exec(`CREATE TEMP TABLE selection_policy (
      device TEXT PRIMARY KEY, salt TEXT NOT NULL, profile TEXT NOT NULL, valid INTEGER NOT NULL);
      CREATE TEMP TABLE sent_in_session (device TEXT, salt TEXT, cmd INTEGER, PRIMARY KEY(device,salt,cmd));
      CREATE TEMP TABLE original_query (device TEXT, salt TEXT, cmd INTEGER, fingerprint TEXT,
        PRIMARY KEY(device,salt,cmd))`)
  }
  observeSelection () { throw new Error('WIRE_CONFIRMATION_REQUIRED') }
  requiresGrant () { return true }

  // Policy comes from the local registry, never from a device request. A
  // generation change invalidates this salt even if the mask later changes back.
  profile (site) {
    const policy = this.policy(site)
    const station = this.one('SELECT reviewed,epoch FROM station WHERE id=?', site)
    if (!policy?.migrated || !policy.peer || ![1, 3].includes(policy.caps) || !station?.reviewed ||
        !Number.isSafeInteger(policy.generation) || policy.generation < 1) return null
    return JSON.stringify([station.epoch, policy.generation, policy.caps, !!policy.immediate])
  }
  snapshot (site, s, link, seq, now) {
    if (link.phase === 'hello') {
      const profile = this.profile(site)
      this.run('INSERT OR REPLACE INTO selection_policy VALUES(?,?,?,?)', site, link.salt, profile ?? '', Number(!!profile))
    }
    super.snapshot(site, s, link, seq, now)
  }
  currentPolicy (link) {
    if (!link) return false
    const row = this.one('SELECT profile,valid FROM selection_policy WHERE device=? AND salt=?', link.device, link.salt)
    return !!row?.valid && row.profile === this.profile(link.device) &&
      link.epoch === this.one('SELECT epoch FROM station WHERE id=?', link.device)?.epoch
  }
  invalidate (site) {
    this.run('UPDATE selection_policy SET valid=0 WHERE device=?', site)
  }
  verifyPolicy (link) {
    check(this.currentPolicy(link), 'SELECTION_REKEY')
  }
  receive (site, wire, owner) {
    // Retire a changed policy before consulting any cached extension answer.
    // Keep ordinary S/K and queries available for the old outstanding action.
    if (this.connections.has(site) && this.connections.get(site) === owner) {
      const link = this.session(site)
      if (link?.phase === 'active' && !this.currentPolicy(link)) this.invalidate(site)
    }
    return super.receive(site, wire, owner)
  }
  select (link, policy, row, body, seq) {
    const time = this.monotonic()
    check(Number.isFinite(time) && time >= 0, 'CLOCK')
    if (body.length === 20) {
      check(!row, 'SELECTION_REKEY')
      const result = super.select(link, policy, row, body, seq)
      this.run('UPDATE suite SET issued=? WHERE device=? AND salt=?', time, link.device, link.salt)
      return result
    }
    check(row && body.length === 28 && seq > row.offer_seq && row.selection_dn <= link.dn &&
      row.generation === policy.generation, 'NO_SELECTION')
    check(time >= row.issued && time - row.issued < selectionWindowMs, 'SELECTION_TIMEOUT')
    const expected = confirmation(link.epoch, row.capabilities, row.offer_seq, row.selection_dn)
    check(body.equals(expected), 'WRONG_SELECTION')
    // WireLab owns the surrounding transaction, the shared counters and cache.
    if (!row.consumed) {
      this.run('UPDATE suite SET consumed=1 WHERE device=? AND salt=?', link.device, link.salt)
      this.audit(link.device, 'device', null, 'selection_confirmed', JSON.stringify({
        offer: row.offer_seq, selection: row.selection_dn, proof: seq, mask: row.capabilities, generation: row.generation
      }))
    }
    return receipt(link.epoch, row.capabilities, seq)
  }
  applyGrant (link, request, seq, seen) {
    if (!request.cmd) return super.applyGrant(link, request, seq, seen)
    const site = link.device, key = [site, link.salt, request.cmd]
    const row = this.one(`SELECT * FROM r2_command WHERE device=? AND epoch=? AND command_id=?`, site, link.epoch, request.cmd)
    check(row?.sent_at != null && JSON.parse(row.params).op === 'L', 'NO_SENT_L')
    const issuedHere = this.one('SELECT 1 FROM sent_in_session WHERE device=? AND salt=? AND cmd=?', ...key)
    const read = this.one('SELECT fingerprint FROM original_query WHERE device=? AND salt=? AND cmd=?', ...key)
    if (!issuedHere) {
      check(request.verb === op.query || read, 'QUERY_FIRST')
      check(!read || read.fingerprint === request.fingerprint, 'IDENTITY_CONFLICT')
    }
    // A previously sent order with no G row is still a recovery, not a new
    // command. Query may recover an old row; it may never reopen a terminal.
    if (request.verb !== op.query) {
      check(row.pending && row.terminal_seq == null && ['sent', 'unknown', 'storage_error'].includes(row.state), 'REVIEW')
    }
    const response = super.applyGrant(link, request, seq, seen)
    if (!issuedHere && request.verb === op.query && !read) {
      this.run('INSERT INTO original_query VALUES(?,?,?,?)', ...key, request.fingerprint)
    }
    return response
  }
  canDeliver (site, args, status) {
    if (!super.canDeliver(site, args, status)) return false
    if (args.op !== 'L') return true
    const link = this.session(site)
    if (!this.currentPolicy(link)) { this.invalidate(site); return false }
    return status.handshake_verified && status.action_ready && !!this.suite(site)?.consumed
  }
  encode (link, plain) {
    // Recheck immediately before the durable send. A failed check rolls back
    // the task, audit, order and counter together, even on a BUSY retry.
    if (plain.op === 'L') {
      const site = link.device, s = this.state(site), row = this.active(site)
      check(this.db.isTransaction && row?.state === 'sent' && row.command_id === plain.command_id &&
        row.epoch === link.epoch && row.expiry === plain.expiry && this.now() < plain.expiry * 1000 &&
        s?.clock_ok && (s.caps & 2) && this.canDeliver(site, plain, s), 'L_NOT_NEGOTIATED')
      this.run('INSERT OR IGNORE INTO sent_in_session VALUES(?,?,?)', site, link.salt, plain.command_id)
    }
    return super.encode(link, plain)
  }
}

// In-process candidate only. No broker imports and no new rc1 dispatcher routes.
import { ActionControl } from '../lib/action-control.js'
import { open, seal, uint } from '../lib/a3-codec.js'
import { PermitLab, parseGrantRequest, op, state } from './gnss-permit-model.mjs'
import { validMask as mask, offer, selection, errorReply, reasons } from '../lib/gnss-codec.js'
export { offer, reasons }

const MAX = 0xffffffff
const check = (ok, reason) => { if (!ok) throw new Error(reason) }

export function grantRequest (verb, { epoch, local, cmd = 0, n = 0, requested, captured = 0,
  digest = Buffer.alloc(32), source = cmd ? 3 : 1, mode = captured ? 1 : 0 }) {
  check(typeof epoch === 'string' && /^[a-f0-9]{32}$/.test(epoch) && Buffer.isBuffer(digest) && digest.length === 32, 'G_FIELDS')
  const b = Buffer.alloc(73)
  b.set([71, 1, uint(verb, 1, 4), uint(mode, 0, 1), uint(source, 1, 3)])
  b.write(epoch, 5, 'hex')
  for (const [i, value] of [local, cmd, n, requested, captured].entries()) b.writeUInt32LE(uint(value), 21 + i * 4)
  b.set(digest, 41)
  parseGrantRequest(b)
  check(verb !== op.confirm || n, 'G_FIELDS')
  return b
}

// Check the plaintext only after the device has authenticated this direction,
// station and salt and checked its downlink high-water mark.
export function matchExtension (request, seq, reply) {
  uint(seq, 1)
  if (request[0] === 86) {
    check(reply.length === 24 && reply.equals(selection(request.toString('hex', 4), reply[3], request, seq)), 'UNMATCHED_V')
    return { caps: reply[3] }
  }
  const req = parseGrantRequest(request)
  check(reply.length === 20 && reply[1] === 1 && reply[2] === req.verb && reply.readUInt32LE(4) === req.local &&
    reply.readUInt32LE(8) === req.cmd && reply.readUInt32LE(16) === seq, 'UNMATCHED_G')
  const n = reply.readUInt32LE(12), status = reply[3]
  if (reply[0] === 101) {
    check(n === req.n && status >= 1 && status <= reasons.length, 'INVALID_E')
    return { error: reasons[status - 1] }
  }
  const allowed = [[], [1, 2, 3], [0, 1, 2, 3], [2], [3]]
  check(reply[0] === 103 && allowed[req.verb].includes(status) && (!req.n || req.n === n) &&
    (status === state.absent ? !n : status === state.cancelled || n) && (req.verb !== op.confirm || req.n), 'INVALID_G')
  return { status, n }
}

// The lab shares one in-memory SQLite connection for ledger, control and both
// sequence counters. The only negotiated policy is injected by the fixture.
export class WireLab extends ActionControl {
  constructor (db, options, policy) {
    check(db.prepare('PRAGMA database_list').all().every(row => !row.file), 'LAB_MEMORY_ONLY')
    super(db, options)
    this.permits = new PermitLab(db)
    this.policy = policy
    this.clock = options.clock ?? (() => Math.floor(this.now() / 1000))
    db.exec(`CREATE TEMP TABLE suite (device TEXT, salt TEXT, capabilities INTEGER, offer_seq INTEGER,
      consumed INTEGER DEFAULT 0, selection_dn INTEGER, issued INTEGER, generation INTEGER, PRIMARY KEY(device,salt));
      CREATE TEMP TABLE seen_grant (device TEXT, salt TEXT, local INTEGER, PRIMARY KEY(device,salt,local));`)
  }
  suite (site) {
    return this.one(`SELECT v.* FROM suite v JOIN r2_session s USING(device,salt)
      WHERE v.device=? AND s.phase='active'`, site)
  }
  // This is an explicit *test observation* of delivery. Sending v alone gives
  // the server no evidence that the device matched it. No extra rc1 ACK exists.
  observeSelection (site, wire) {
    const row = this.suite(site)
    check(row && this.state(site).handshake_verified && this.session(site).reply === wire, 'UNMATCHED_V')
    const reply = open(site, this.keyFor(site), wire, Buffer.from(row.salt, 'hex')).plain
    const caps = matchExtension(offer(this.device(site).epoch, row.capabilities), row.offer_seq, reply).caps
    check(caps === row.capabilities, 'UNMATCHED_V')
    this.run('UPDATE suite SET consumed=1 WHERE device=? AND salt=?', site, row.salt)
  }
  // The original 25-frame fixture retains its callback and byte sequence.
  select (link, policy, suite, plain, seq) {
    const response = selection(link.epoch, policy.caps, plain, seq)
    check(!suite || suite.capabilities === response[3], 'CHANGE_REQUIRES_NEW_SALT')
    this.run(`INSERT OR REPLACE INTO suite(device,salt,capabilities,offer_seq,selection_dn,issued,generation)
      VALUES(?,?,?,?,?,?,?)`, link.device, link.salt, response[3], seq, link.dn + 1, this.now(), policy.generation ?? 0)
    return response
  }
  verifyPolicy (link, policy, station, suite) {}
  applyGrant (link, request, seq, seen) {
    return this.permits.apply(link.device, link.epoch, request, seq, this.clock(), seen)
  }
  receive (site, frame, owner) {
    check(this.connections.has(site) && this.connections.get(site) === owner, 'DISCONNECTED')
    const { salt, seq, plain } = open(site, this.keyFor(site), frame)
    if (plain[0] === 83) return super.receive(site, frame, owner)
    const policy = this.policy(site)
    check(policy?.migrated && policy.peer && mask(policy.caps), 'NO_SUITE')
    return this.tx(() => {
      const link = this.session(site), hex = salt.toString('hex')
      check(link?.phase === 'active' && link.salt === hex && this.state(site)?.handshake_verified, 'NO_SESSION')
      const station = this.one('SELECT * FROM station WHERE id=?', site)
      check(station && link.epoch === station.epoch, 'NO_SUITE')
      const suite = this.suite(site)
      this.verifyPolicy(link, policy, station, suite)
      if (seq === link.up) {
        check(link.last_frame === frame && link.reply, 'SEQUENCE_REUSE')
        return link.reply
      }
      check(seq > link.up && link.dn < MAX, 'SEQUENCE')
      let response
      if (plain[0] === 86) {
        check(station.reviewed, 'NO_SUITE')
        response = this.select(link, policy, suite, plain, seq)
      } else {
        check(suite?.consumed, 'NO_SUITE')
        const request = parseGrantRequest(plain)
        check(request.epoch === link.epoch && (request.verb !== op.confirm || request.n), 'G_FIELDS')
        check(request.mode === 0 || (suite.capabilities === 3 && policy.immediate), 'NO_IMMEDIATE')
        const args = [site, hex, request.local]
        const seen = this.one('SELECT 1 FROM seen_grant WHERE device=? AND salt=? AND local=?', ...args)
        this.db.exec('SAVEPOINT grant_change')
        try {
          response = this.applyGrant(link, request, seq, !!seen)
          this.run('INSERT OR IGNORE INTO seen_grant VALUES(?,?,?)', ...args)
        } catch (error) {
          this.db.exec('ROLLBACK TO grant_change')
          if (!reasons.includes(error.message)) throw error
          response = errorReply(error.message, request, seq)
        }
        this.db.exec('RELEASE grant_change')
      }
      const dn = link.dn + 1
      this.run('UPDATE r2_session SET dn=? WHERE device=? AND salt=?', dn, site, hex)
      const reply = seal(site, this.keyFor(site), salt, dn, response)
      this.run('UPDATE r2_session SET up=?,last_frame=?,reply=? WHERE device=? AND salt=?', seq, frame, reply, site, hex)
      return reply
    })
  }
  encode (link, plain) {
    if (plain.op === 'L' && this.policy(link.device)?.migrated) {
      const station = this.one('SELECT epoch,reviewed FROM station WHERE id=?', link.device)
      check(this.policy(link.device).peer && station?.reviewed && station.epoch === link.epoch &&
        this.suite(link.device)?.consumed && this.state(link.device)?.action_ready, 'L_NOT_NEGOTIATED')
      const order = this.one('SELECT expiry FROM orders WHERE site=? AND epoch=? AND cmd=?', link.device, link.epoch, plain.command_id)
      if (order) check(order.expiry === plain.expiry, 'L_MISMATCH')
      else this.permits.sentL(link.device, link.epoch, plain.command_id, plain.expiry)
    }
    return super.encode(link, plain)
  }
  requiresGrant (site) { return !!this.policy(site)?.migrated }
  applyResult (site, s, link, seq, now) {
    const active = this.active(site)
    if (this.requiresGrant(site) && active && active.command_id === s.command_id && JSON.parse(active.params).op === 'L') {
      const grant = this.one('SELECT n,status FROM grants WHERE site=? AND epoch=? AND cmd=?', site, link.epoch, active.command_id)
      if (grant && s.code === 4) throw new Error('L_MISMATCH')
      if (s.task_id || [1, 2, 7, 8].includes(s.code)) {
        check(grant?.status === state.bound && s.task_id === grant.n && ![4, 9, 11, 12].includes(s.code), 'L_MISMATCH')
      }
    }
    super.applyResult(site, s, link, seq, now)
  }
}

// One writer per candidate service. The independent authority is supplied by
// the isolated caller. Never rebuild it from a restored copy of this database.
import { createHash } from 'node:crypto'
import { requireField as check, uint } from './a3-codec.js'
import { validMask, op, state, parseGrantRequest, reasons } from './gnss-codec.js'

const MAX = 0xffffffff
export const eventId = n => n.toString(16).padStart(8, '0') + '-1'
const schema = `
CREATE TABLE IF NOT EXISTS r2_permit_station (
  device TEXT PRIMARY KEY, epoch TEXT NOT NULL, generation INTEGER NOT NULL CHECK(generation BETWEEN 1 AND 4294967295),
  mask INTEGER NOT NULL CHECK(mask IN (0,1,3)), command_floor INTEGER NOT NULL, cursor INTEGER NOT NULL CHECK(cursor BETWEEN 1 AND 4294967296),
  review TEXT, withdrawn_cmd INTEGER, revision INTEGER NOT NULL DEFAULT 0, digest TEXT, UNIQUE(device,epoch)
) STRICT;
CREATE TABLE IF NOT EXISTS r2_permit_number (
  device TEXT NOT NULL REFERENCES r2_permit_station(device), n INTEGER NOT NULL CHECK(n BETWEEN 1 AND 4294967295),
  origin TEXT NOT NULL CHECK(origin IN ('history','permit')), PRIMARY KEY(device,n)
) STRICT;
CREATE TABLE IF NOT EXISTS r2_permit_order (
  device TEXT NOT NULL, epoch TEXT NOT NULL, cmd INTEGER NOT NULL, generation INTEGER NOT NULL,
  request TEXT NOT NULL, expiry INTEGER NOT NULL, original TEXT NOT NULL, first_salt TEXT NOT NULL,
  local INTEGER, fingerprint TEXT, CHECK((local IS NULL)=(fingerprint IS NULL)),
  PRIMARY KEY(device,epoch,cmd), UNIQUE(device,request), UNIQUE(device,epoch,local),
  FOREIGN KEY(device,epoch,cmd) REFERENCES r2_command(device,epoch,command_id),
  FOREIGN KEY(device,epoch) REFERENCES r2_permit_station(device,epoch)
) STRICT;
CREATE TABLE IF NOT EXISTS r2_permit (
  device TEXT NOT NULL, epoch TEXT NOT NULL, local INTEGER NOT NULL CHECK(local BETWEEN 1 AND 4294967294),
  cmd INTEGER, n INTEGER, generation INTEGER NOT NULL, status INTEGER NOT NULL CHECK(status IN (1,2,3)),
  fingerprint TEXT NOT NULL, original TEXT NOT NULL, created_at INTEGER NOT NULL, bound_at INTEGER, confirmation TEXT, reference TEXT,
  PRIMARY KEY(device,epoch,local), UNIQUE(device,epoch,cmd), UNIQUE(device,n),
  FOREIGN KEY(device,epoch) REFERENCES r2_permit_station(device,epoch),
  FOREIGN KEY(device,epoch,cmd) REFERENCES r2_permit_order(device,epoch,cmd),
  FOREIGN KEY(device,n) REFERENCES r2_permit_number(device,n),
  CHECK(n IS NOT NULL OR status=3), CHECK((status=2)=(bound_at IS NOT NULL)),
  CHECK((status=2)=(confirmation IS NOT NULL)), CHECK(reference IS NULL OR status=2)
) STRICT;
CREATE TABLE IF NOT EXISTS r2_permit_session (
  device TEXT NOT NULL, salt TEXT NOT NULL, generation INTEGER NOT NULL, mask INTEGER NOT NULL,
  offer_up INTEGER, selection_dn INTEGER, selected INTEGER, issued REAL, consumed INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(device,salt), FOREIGN KEY(device,salt) REFERENCES r2_session(device,salt)
) STRICT;
CREATE TABLE IF NOT EXISTS r2_permit_seen (
  device TEXT NOT NULL, salt TEXT NOT NULL, local INTEGER NOT NULL, cmd INTEGER, fingerprint TEXT NOT NULL,
  PRIMARY KEY(device,salt,local), UNIQUE(device,salt,cmd),
  FOREIGN KEY(device,salt) REFERENCES r2_permit_session(device,salt)
) STRICT;
CREATE TABLE IF NOT EXISTS r2_permit_conflict (
  id INTEGER PRIMARY KEY, device TEXT NOT NULL, observed_at INTEGER NOT NULL, reason TEXT NOT NULL,
  epoch TEXT NOT NULL, local INTEGER, cmd INTEGER, n INTEGER, fingerprint TEXT, original TEXT
) STRICT;`

// Session retirement during startup discards the cache and never makes the
// old nonce space usable again. Those transient fields are deliberately omitted.
const protectedRows = [
  'SELECT device,epoch,generation,mask,command_floor,cursor,review,withdrawn_cmd FROM r2_permit_station WHERE device=?',
  'SELECT * FROM r2_device WHERE device=?',
  'SELECT * FROM r2_command WHERE device=? ORDER BY epoch,command_id',
  'SELECT * FROM r2_config WHERE device=? ORDER BY epoch,version',
  "SELECT * FROM r2_audit WHERE device=? AND event!='rejected' ORDER BY id",
  'SELECT device,salt,challenge,started,up,dn,boot,epoch FROM r2_session WHERE device=? ORDER BY salt',
  'SELECT * FROM r2_probe WHERE device=?',
  'SELECT * FROM r2_permit_number WHERE device=? ORDER BY n',
  'SELECT * FROM r2_permit_order WHERE device=? ORDER BY epoch,cmd',
  'SELECT * FROM r2_permit WHERE device=? ORDER BY epoch,local',
  'SELECT * FROM r2_permit_session WHERE device=? ORDER BY salt',
  'SELECT * FROM r2_permit_seen WHERE device=? ORDER BY salt,local',
  'SELECT * FROM r2_permit_conflict WHERE device=? ORDER BY id',
  'SELECT * FROM location_tasks WHERE device_id=? ORDER BY event_id',
  'SELECT * FROM location_events WHERE device_id=? ORDER BY event_id',
  'SELECT * FROM location_samples WHERE device_id=? ORDER BY event_id,sample_index',
  'SELECT * FROM gnss_observation_conflicts WHERE device_id=? ORDER BY event_id,sample_index,original_payload,conflict_payload'
]
const sameTip = (a, b) => a && b && a.revision === b.revision && a.digest === b.digest

// The read-only startup check must hash exactly the rows used by the writer.
function digestRows (statements, id) {
  const h = createHash('sha256').update('r2-permit/1')
  for (const stmt of statements) {
    h.update('\n[')
    for (const row of stmt.iterate(id)) h.update(JSON.stringify(row)).update('\n')
    h.update(']')
  }
  return h.digest('hex')
}

export function readPermitDigest (db, id) {
  return digestRows(protectedRows.map(sql => db.prepare(sql)), id)
}

export class PermitLedger {
  constructor (control, { anchor, sites = [] } = {}) {
    this.c = control
    this.anchor = anchor
    this.sites = new Set(sites)
    this.faults = new Map()
    control.tx(() => control.db.exec(schema))
    this.statements = protectedRows.map(sql => control.db.prepare(sql))
    for (const { device } of control.db.prepare('SELECT device FROM r2_permit_station').all()) this.sites.add(device)
    for (const id of this.sites) {
      try {
        if (this.station(id)) this.verify(id)
        else if (this.anchor?.read(id) != null) this.faults.set(id, 'RECOVERY_REQUIRED')
      } catch { this.faults.set(id, 'RECOVERY_REQUIRED') }
    }
  }
  station (id) { return this.c.one('SELECT * FROM r2_permit_station WHERE device=?', id) }
  session (id, salt) { return this.c.one('SELECT * FROM r2_permit_session WHERE device=? AND salt=?', id, salt) }
  byCommand (id, epoch, cmd) { return this.c.one('SELECT * FROM r2_permit WHERE device=? AND epoch=? AND cmd=?', id, epoch, cmd) }
  review (id, row = this.station(id)) {
    return this.faults.get(id) ?? (!row ? 'NOT_ENROLLED' : row.review ?? (row.mask ? null : 'REVOKED'))
  }
  stableError (id, req) {
    const row = this.c.one(`SELECT reason FROM r2_permit_conflict
      WHERE device=? AND local IS ? AND cmd IS ? AND n IS ? AND (fingerprint IS NULL OR fingerprint=?)
      ORDER BY id DESC LIMIT 1`, id, req.local ?? null, req.cmd || null, req.n || null, req.fingerprint ?? null)
    return row?.reason
  }
  digest (id) { return digestRows(this.statements, id) }
  verify (id) {
    try {
      const row = this.station(id)
      check(!this.faults.has(id) && row && sameTip(row, this.anchor?.read(id)) &&
        row.digest === this.digest(id), 'RECOVERY_REQUIRED', 409)
      return { revision: row.revision, digest: row.digest }
    } catch {
      this.faults.set(id, 'RECOVERY_REQUIRED')
      check(false, 'RECOVERY_REQUIRED', 409)
    }
  }
  // COMMIT precedes publication to the independent authority. If either CAS
  // or readback is uncertain, withhold the frame and quarantine this station.
  transact (id, fn, create = false) {
    let before, after
    const result = this.c.tx(() => {
      if (create) {
        check(!this.faults.has(id) && !this.station(id) && this.anchor?.read(id) === null, 'ALREADY_ENROLLED', 409)
        before = null
      } else before = this.verify(id)
      const value = fn()
      const digest = this.digest(id)
      if (digest !== before?.digest) {
        after = { revision: (before?.revision ?? 0) + 1, digest }
        check(Number.isSafeInteger(after.revision), 'COUNTER_EXHAUSTED')
        check(this.c.run('UPDATE r2_permit_station SET revision=?,digest=? WHERE device=?', after.revision, digest, id).changes === 1, 'RECOVERY_REQUIRED')
      }
      return value
    })
    if (after) {
      try {
        check(this.anchor.compareAndSet(id, before, after) === true && sameTip(after, this.anchor.read(id)), 'ANCHOR')
      } catch {
        this.faults.set(id, 'RECOVERY_REQUIRED')
        check(false, 'RECOVERY_REQUIRED', 409)
      }
    }
    return result
  }
  enroll (id, { epoch, generation, mask, high, highestN, excluded = [] }) {
    check(this.sites.has(id) && /^[a-f0-9]{32}$/.test(epoch) && !/^0+$/.test(epoch) && validMask(mask), 'INVALID_ENROLLMENT')
    uint(generation, 1); uint(high); uint(highestN)
    return this.transact(id, () => {
      const c = this.c, current = c.device(id)
      check(!c.active(id) && !c.session(id) && (!current || (current.epoch === epoch && !current.blocked &&
        JSON.parse(current.snapshot).last_command_id === high)), 'REVIEW', 409)
      c.run('INSERT INTO r2_permit_station(device,epoch,generation,mask,command_floor,cursor) VALUES(?,?,?,?,?,?)',
        id, epoch, generation, mask, high, highestN + 1)
      const take = n => c.run("INSERT OR IGNORE INTO r2_permit_number VALUES(?,?,'history')", id, uint(n, 1))
      for (const n of excluded) take(n)
      for (const table of ['location_tasks', 'location_samples', 'location_events', 'r2_command']) {
        const column = table === 'r2_command' ? 'device' : 'device_id'
        for (const { event_id: name } of c.db.prepare(`SELECT DISTINCT event_id FROM ${table} WHERE ${column}=? AND event_id IS NOT NULL`).iterate(id)) {
          if (/^[0-9a-f]{8}-1$/.test(name) && name !== '00000000-1') take(parseInt(name, 16))
        }
      }
      c.audit(id, 'server', null, 'permit_enrolled', JSON.stringify({ generation, mask, high, highestN }))
    }, true)
  }
  // Isolated, trusted review input only. Never obtain the reference from the
  // received samples, the website or the all-zero digest of a wait-mode G.
  recordReference (id, { tip, generation, confirm, expiry, digest }) {
    check(typeof confirm === 'string' && /^[0-9a-f]{146}$/.test(confirm) &&
      typeof digest === 'string' && /^[0-9a-f]{64}$/.test(digest) && !/^0+$/.test(digest), 'INVALID_REFERENCE')
    const req = parseGrantRequest(Buffer.from(confirm, 'hex'))
    return this.transact(id, () => {
      const station = this.station(id)
      check(!this.review(id, station) && sameTip(station, tip), 'STALE_REFERENCE', 409)
      const row = this.c.one(`SELECT p.*,o.expiry FROM r2_permit p LEFT JOIN r2_permit_order o
        USING(device,epoch,cmd) WHERE p.device=? AND p.epoch=? AND p.local=?`, id, req.epoch, req.local)
      check(req.verb === op.confirm && row?.status === state.bound && row.confirmation === confirm &&
        row.fingerprint === req.fingerprint && row.n === req.n && (row.cmd ?? 0) === req.cmd &&
        (row.expiry ?? 0) === expiry && row.generation === generation && station.generation === generation,
      'REFERENCE_BINDING', 409)
      check(!row.reference || row.reference === digest, 'REFERENCE_CONFLICT', 409)
      if (!row.reference) {
        this.c.run('UPDATE r2_permit SET reference=? WHERE device=? AND n=?', digest, id, row.n)
        this.c.audit(id, 'server', null, 'result_reference', JSON.stringify({ n: row.n, revision: tip.revision }))
      }
    })
  }
  changePolicy (id, generation, mask) {
    uint(generation, 1); check(mask === 0 || validMask(mask), 'INVALID_MASK')
    return this.transact(id, () => {
      const row = this.station(id)
      check(generation > row.generation, 'STALE_POLICY', 409)
      this.c.run('UPDATE r2_permit_station SET generation=?,mask=? WHERE device=?', generation, mask, id)
      const pending = this.c.active(id)
      if (pending && ['queued', 'busy'].includes(pending.state)) {
        // These have either never been sent or received a definite refusal.
        // Do not carry their permission across a policy replacement.
        this.c.run('UPDATE r2_permit_station SET withdrawn_cmd=? WHERE device=?', pending.command_id, id)
        this.c.audit(id, 'server', pending.request, 'policy_withdrawn')
      }
      this.c.retire(id)
      this.c.audit(id, 'server', null, 'permit_policy', JSON.stringify({ generation, mask }))
    })
  }
  hold (id, reason, req = {}, original = null) {
    const c = this.c, row = this.station(id)
    c.run(`INSERT INTO r2_permit_conflict(device,observed_at,reason,epoch,local,cmd,n,fingerprint,original)
      VALUES(?,?,?,?,?,?,?,?,?)`, id, c.now(), reason, row.epoch, req.local ?? null, req.cmd ?? null, req.n ?? null, req.fingerprint ?? null, original)
    c.run('UPDATE r2_permit_station SET review=coalesce(review,?) WHERE device=?', reason, id)
    c.audit(id, 'server', c.active(id)?.request ?? null, 'permit_review', reason)
  }
  reserve (id, cursor) {
    const c = this.c
    let n = cursor
    while (n <= MAX) {
      if (!c.one('SELECT 1 FROM r2_permit_number WHERE device=? AND n=?', id, n) &&
          !c.one('SELECT 1 FROM location_tasks WHERE device_id=? AND event_id=?', id, eventId(n)) &&
          !c.one('SELECT 1 FROM r2_command WHERE device=? AND event_id=?', id, eventId(n))) break
      n++
    }
    check(n <= MAX, 'EXHAUSTED', 409)
    c.run("INSERT INTO r2_permit_number VALUES(?,?,'permit')", id, n)
    c.run('UPDATE r2_permit_station SET cursor=? WHERE device=?', n + 1, id)
    return n
  }
  apply (link, req, plain, now) {
    const { device: id, salt, epoch } = link, c = this.c
    const { verb, local, cmd, n, fingerprint } = req
    const station = this.station(id), generation = station.generation
    const find = () => c.one('SELECT * FROM r2_permit WHERE device=? AND epoch=? AND local=?', id, epoch, local)
    const row = find()
    const held = this.review(id, station)
    if (held) {
      const stable = this.stableError(id, req)
      check(false, stable && reasons.includes(stable) ? stable : held, 409)
    }
    check(c.db.isTransaction && station.epoch === epoch && !held, 'REVIEW', 409)
    check(!row || row.fingerprint === fingerprint, 'IDENTITY_CONFLICT', 409)
    check(!n || row?.n === n, 'NUMBER_MISMATCH', 409)
    const seen = c.one('SELECT * FROM r2_permit_seen WHERE device=? AND salt=? AND (local=? OR cmd=?)', id, salt, local, cmd || null)
    check(!seen || seen.fingerprint === fingerprint, 'IDENTITY_CONFLICT', 409)
    const prior = c.one('SELECT cmd FROM r2_permit_order WHERE device=? AND epoch=? AND local=?', id, epoch, local)
    check(!prior || prior.cmd === cmd, 'COMMAND_CONFLICT', 409)
    let order
    if (cmd) {
      order = c.one(`SELECT o.*,a.sent_at,a.pending,a.terminal_seq,a.state FROM r2_permit_order o
        JOIN r2_command a ON a.device=o.device AND a.epoch=o.epoch AND a.command_id=o.cmd AND a.request=o.request AND a.expiry=o.expiry
        WHERE o.device=? AND o.epoch=? AND o.cmd=? AND o.first_salt IS NOT NULL`, id, epoch, cmd)
      check(order?.sent_at != null, 'NO_SENT_L', 409)
      check(order.local == null || order.local === local, 'COMMAND_CONFLICT', 409)
      check(order.fingerprint == null || order.fingerprint === fingerprint, 'IDENTITY_CONFLICT', 409)
      // A bound reply can enable the device's first start. Preserve the old
      // grant for inspection, but never reauthorize it under a new policy.
      check(order.generation === generation, 'REVIEW', 409)
      if (verb !== op.query) {
        check(order.pending && !order.terminal_seq &&
          ['sent', 'unknown', 'storage_error'].includes(order.state) && verb !== op.cancel, 'REVIEW', 409)
      }
    }
    check(verb === op.query || seen || (!row && (!cmd || order.first_salt === salt)), 'QUERY_FIRST', 409)
    check(!row || row.generation === generation, 'REVIEW', 409)
    // An absent QUERY pins the original business identity across further
    // restarts without consuming a permit number or implying acceptance.
    if (order && order.local == null) {
      c.run('UPDATE r2_permit_order SET local=?,fingerprint=? WHERE device=? AND epoch=? AND cmd=?',
        local, fingerprint, id, epoch, cmd)
    }
    const creating = verb === op.reserve && !row, binding = verb === op.confirm && row?.status === state.reserved
    if (creating || binding) {
      const s = c.state(id)
      check(s.clock_ok && Number.isSafeInteger(now) && now > 0 && now < (MAX + 1) * 1000, 'CLOCK', 409)
      check((s.flags & 2) && !(s.flags & 32) && (s.caps & 2), 'REVIEW', 409)
      check(!order || now < order.expiry * 1000, 'EXPIRED', 409)
    }
    if (creating || (!row && verb === op.cancel)) {
      const assigned = creating ? this.reserve(id, station.cursor) : null
      c.run(`INSERT INTO r2_permit(device,epoch,local,cmd,n,generation,status,fingerprint,original,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?)`, id, epoch, local, cmd || null, assigned, generation,
      creating ? state.reserved : state.cancelled, fingerprint, plain.toString('hex'), now)
      c.audit(id, 'device', order?.request ?? null, creating ? 'permit_reserved' : 'permit_cancelled', JSON.stringify({ local, n: assigned }))
    } else if (verb === op.confirm) {
      check(n && row && row.status !== state.cancelled, 'NO_GRANT', 409)
      if (binding) {
        c.run('UPDATE r2_permit SET status=?,bound_at=?,confirmation=? WHERE device=? AND epoch=? AND local=?',
          state.bound, now, plain.toString('hex'), id, epoch, local)
        c.audit(id, 'device', order?.request ?? null, 'permit_bound', JSON.stringify({ local, n }))
      }
    } else if (verb === op.cancel) {
      check(row.status !== state.bound, 'TOO_LATE', 409)
      if (row.status !== state.cancelled) {
        c.run('UPDATE r2_permit SET status=? WHERE device=? AND epoch=? AND local=?', state.cancelled, id, epoch, local)
        c.audit(id, 'device', null, 'permit_cancelled', JSON.stringify({ local, n: row.n }))
      }
    }
    if (!seen) c.run('INSERT INTO r2_permit_seen VALUES(?,?,?,?,?)', id, salt, local, cmd || null, fingerprint)
    return find()
  }
}

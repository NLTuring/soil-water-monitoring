import { randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { capabilities, states, down, open, seal, parseStatus, plan, uint, requireField as check } from './a3-codec.js'

const ZERO = '0'.repeat(32)
const UMAX = 0xffffffff
const schema = `
CREATE TABLE IF NOT EXISTS r2_device (
  device TEXT PRIMARY KEY, epoch TEXT NOT NULL, snapshot TEXT NOT NULL, next_id INTEGER NOT NULL,
  blocked TEXT, observed_epoch TEXT
);
CREATE TABLE IF NOT EXISTS r2_session (
  device TEXT NOT NULL, salt TEXT NOT NULL, phase TEXT NOT NULL, challenge TEXT NOT NULL,
  started INTEGER NOT NULL, up INTEGER NOT NULL, dn INTEGER NOT NULL, last_frame TEXT, reply TEXT,
  boot INTEGER NOT NULL, epoch TEXT NOT NULL, PRIMARY KEY(device,salt)
);
CREATE UNIQUE INDEX IF NOT EXISTS r2_current ON r2_session(device) WHERE phase!='retired';
CREATE TABLE IF NOT EXISTS r2_config (
  device TEXT NOT NULL, epoch TEXT NOT NULL, version INTEGER NOT NULL, received_at INTEGER NOT NULL,
  config TEXT NOT NULL, PRIMARY KEY(device,epoch,version)
);
CREATE TABLE IF NOT EXISTS r2_command (
  device TEXT NOT NULL, request TEXT NOT NULL, epoch TEXT NOT NULL, command_id INTEGER NOT NULL,
  actor TEXT NOT NULL, params TEXT NOT NULL, created_at INTEGER NOT NULL, expiry INTEGER NOT NULL,
  state TEXT NOT NULL, pending INTEGER NOT NULL, sent_at INTEGER, due INTEGER NOT NULL,
  retries INTEGER NOT NULL DEFAULT 0, result TEXT, terminal_seq INTEGER, terminal_salt TEXT, terminal_k_seq INTEGER,
  event_id TEXT, group_no INTEGER, PRIMARY KEY(device,request), UNIQUE(device,epoch,command_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS r2_one ON r2_command(device) WHERE pending=1;
CREATE INDEX IF NOT EXISTS r2_history ON r2_command(device,created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS r2_gps ON r2_command(device,event_id) WHERE event_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS r2_group ON r2_command(device,epoch,group_no) WHERE group_no IS NOT NULL;
CREATE TABLE IF NOT EXISTS r2_audit (
  id INTEGER PRIMARY KEY, device TEXT NOT NULL, at INTEGER NOT NULL, actor TEXT NOT NULL,
  request TEXT, event TEXT NOT NULL, detail TEXT
);`

function normalize (p) {
  check(p && typeof p.request === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(p.request))
  check(typeof p.op === 'string' && Object.hasOwn(capabilities, p.op))
  const args = { op: p.op, ttl_s: uint(p.ttl_s ?? 300, 30, 3600) }
  if (p.op === 'C') {
    check(p.config && Object.keys(p.config).sort().join(',') === 'minute,sample_s,upload_min')
    args.config = plan(p.config)
    args.base_version = uint(p.base_version, 1, UMAX - 1)
  } else check(p.config == null && p.base_version == null)
  return args
}

// A single instance owns delivery. Every outbound nonce is reserved before
// publish. On process restart only fresh device salts are eligible.
export class Control {
  constructor (db, { keyFor, now = Date.now, challenge = () => randomBytes(16) }) {
    this.db = db
    this.keyFor = keyFor
    this.now = now
    this.challenge = challenge
    this.connections = new Map()
    check(db.prepare('PRAGMA synchronous').get().synchronous >= 2, 'DURABILITY')
    this.tx(() => {
      db.exec(schema)
      const columns = new Set(db.prepare('PRAGMA table_info(r2_command)').all().map(row => row.name))
      if (!columns.has('terminal_k_seq')) db.exec('ALTER TABLE r2_command ADD COLUMN terminal_k_seq INTEGER')
      db.exec("UPDATE r2_session SET phase='retired',reply=NULL,last_frame=NULL WHERE phase!='retired'")
    })
  }
  tx (fn) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (e) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw e
    }
  }
  stationTx (id, fn) { return this.tx(fn) }
  one (sql, ...args) { return this.db.prepare(sql).get(...args) }
  run (sql, ...args) { return this.db.prepare(sql).run(...args) }
  audit (device, actor, request, event, detail = null) {
    this.run('INSERT INTO r2_audit(device,at,actor,request,event,detail) VALUES(?,?,?,?,?,?)', device, this.now(), actor, request, event, detail)
  }
  device (id) { return this.one('SELECT * FROM r2_device WHERE device=?', id) }
  session (id) { return this.one("SELECT * FROM r2_session WHERE device=? AND phase!='retired'", id) }
  active (id) { return this.one('SELECT * FROM r2_command WHERE device=? AND pending=1', id) }
  retire (id) { this.run("UPDATE r2_session SET phase='retired',reply=NULL,last_frame=NULL WHERE device=? AND phase!='retired'", id) }
  connect (id, owner) {
    this.retire(id)
    this.connections.set(id, owner)
  }
  disconnect (id, owner) {
    if (this.connections.get(id) !== owner) return
    this.connections.delete(id)
    this.retire(id)
  }
  state (id) {
    const d = this.device(id)
    if (!d) return null
    const s = JSON.parse(d.snapshot), link = this.session(id), now = this.now()
    const stale = now - s.received_at >= 180000 || now < s.received_at
    const online = this.connections.has(id)
    const ready = online && !d.blocked && link?.phase === 'active' && now - link.started < 3600000 && !stale
    const clock_ok = s.clock_source === 1 && !!(s.flags & 1) && Math.abs(s.utc - Math.floor(s.received_at / 1000)) <= 60
    return { ...s, online, ready, stale, clock_ok, blocked: d.blocked, observed_epoch: d.observed_epoch }
  }
  public (r) {
    if (!r) return null
    const result = JSON.parse(r.result ?? '{}'), args = JSON.parse(r.params)
    const expired = this.now() >= r.expiry * 1000
    const state = expired && ['queued', 'busy'].includes(r.state) ? 'expired' : expired && r.state === 'sent' ? 'unknown' : r.state
    const out = { ...args, ...result, device: r.device, state_epoch: r.epoch, request: r.request, command_id: r.command_id,
      actor: r.actor, created_at: r.created_at, expiry: r.expiry, sent_at: r.sent_at, state, event_id: r.event_id,
      pending: !!r.pending && (state !== 'expired' || r.terminal_seq != null),
      awaiting_confirmation: r.terminal_seq != null && !!r.pending }
    if (r.terminal_seq != null) {
      const confirmed = this.one("SELECT detail FROM r2_audit WHERE device=? AND request=? AND event='confirmed' ORDER BY id DESC LIMIT 1",
        r.device, r.request)
      let releaseSeq = null
      if (confirmed?.detail) {
        try { releaseSeq = JSON.parse(confirmed.detail).release_up_seq ?? null } catch {}
      }
      out.terminal_confirmation = { terminal_up_seq: r.terminal_seq,
        terminal_down_seq: r.terminal_k_seq ?? null, release_up_seq: releaseSeq,
        released: r.terminal_k_seq != null && releaseSeq != null }
    }
    if (['cancelled', 'manual_closed_unknown', 'released_unknown'].includes(r.state)) {
      const event = r.state === 'cancelled' ? 'cancelled' : r.state === 'manual_closed_unknown' ? 'manual_closed_unknown' : 'unknown_released_by_snapshot'
      const closure = this.one('SELECT at,actor,detail FROM r2_audit WHERE device=? AND request=? AND event=? ORDER BY id DESC LIMIT 1',
        r.device, r.request, event)
      if (closure) {
        let reason = null
        try { reason = JSON.parse(closure.detail ?? '{}').reason ?? null } catch {}
        out.closure = { at: closure.at, actor: closure.actor, reason }
      }
    }
    if (r.event_id) {
      const event = this.one('SELECT status,reason,received_at FROM location_events WHERE device_id=? AND event_id=?', r.device, r.event_id)
      out.gnss_status = event?.status ?? null
      out.gnss_reason = event?.reason ?? null
      out.gnss_received = this.one('SELECT count(*) n FROM location_samples WHERE device_id=? AND event_id=?', r.device, r.event_id).n
    }
    return out
  }
  get (id, request) { return this.public(this.one('SELECT * FROM r2_command WHERE device=? AND request=?', id, request)) }
  list (id, limit = 40) {
    return this.db.prepare('SELECT * FROM r2_command WHERE device=? ORDER BY created_at DESC,rowid DESC LIMIT ?').all(id, uint(limit, 1, 100)).map(r => this.public(r))
  }
  pending (id) {
    const r = this.public(this.active(id))
    return r?.pending ? r : null
  }
  expire (id) {
    const r = this.one('SELECT * FROM r2_command WHERE device=? AND pending=1', id)
    if (!r || this.now() < r.expiry * 1000 || !['queued', 'busy', 'sent'].includes(r.state)) return
    const uncertain = r.state === 'sent'
    const name = uncertain ? 'unknown' : 'expired'
    this.run('UPDATE r2_command SET state=?,pending=? WHERE device=? AND request=? AND pending=1', name, +uncertain, id, r.request)
    this.audit(id, 'server', r.request, name)
  }
  // Operator closure preserves the command identity and watermark. The caller must
  // separately authorize this action and collect explicit confirmation and reason.
  closeUnknown (id, request, actor, reason, confirm, expectedCommandId) {
    check(typeof actor === 'string' && actor.length > 0 && actor.length <= 64, 'ACTOR')
    check(typeof reason === 'string' && reason.trim().length >= 8 && reason.trim().length <= 500, 'REASON')
    check(confirm === true, 'CONFIRMATION')
    return this.stationTx(id, () => {
      this.expire(id)
      const r = this.one('SELECT * FROM r2_command WHERE device=? AND request=?', id, request)
      check(r && r.command_id === expectedCommandId && r.pending && r.state === 'unknown' && r.sent_at != null && this.now() >= r.expiry * 1000, 'NOT_CLOSABLE', 409)
      this.run("UPDATE r2_command SET state='manual_closed_unknown',pending=0 WHERE device=? AND request=? AND pending=1 AND state='unknown' AND command_id=?", id, request, expectedCommandId)
      check(this.db.prepare('SELECT changes() n').get().n === 1, 'STALE_TASK', 409)
      this.audit(id, actor, request, 'manual_closed_unknown', JSON.stringify({ command_id: expectedCommandId, reason: reason.trim(), confirmation: true }))
      return this.get(id, request)
    })
  }
  cancelUnsent (id, request, actor, reason, confirm, expectedCommandId) {
    check(typeof actor === 'string' && actor.length > 0 && actor.length <= 64, 'ACTOR')
    check(typeof reason === 'string' && reason.trim().length >= 8 && reason.trim().length <= 500, 'REASON')
    check(confirm === true, 'CONFIRMATION')
    return this.stationTx(id, () => {
      this.expire(id)
      const r = this.one('SELECT * FROM r2_command WHERE device=? AND request=?', id, request)
      check(r && r.command_id === expectedCommandId && r.pending && ['queued', 'busy'].includes(r.state) && r.sent_at == null, 'NOT_CANCELLABLE', 409)
      this.run("UPDATE r2_command SET state='cancelled',pending=0 WHERE device=? AND request=? AND pending=1 AND sent_at IS NULL AND command_id=?", id, request, expectedCommandId)
      check(this.db.prepare('SELECT changes() n').get().n === 1, 'STALE_TASK', 409)
      this.audit(id, actor, request, 'cancelled', JSON.stringify({ command_id: expectedCommandId, reason: reason.trim(), confirmation: true }))
      return this.get(id, request)
    })
  }
  // A late report for a closed or automatically released historical ID is quarantined before active lookup.
  quarantineClosedResult (id, s) {
    if (!s.command_id) return false
    const r = this.one("SELECT * FROM r2_command WHERE device=? AND epoch=? AND command_id=? AND state IN ('manual_closed_unknown','released_unknown')", id, s.state_epoch, s.command_id)
    if (!r) return false
    this.audit(id, 'device', r.request, 'late_result_quarantined', JSON.stringify({ code: s.code, last_command_id: s.last_command_id }))
    return true
  }
  // An authenticated same-epoch snapshot proves the old ID is no longer active
  // only when both active ID is zero and the device watermark exactly matches.
  releaseUnknownFromSnapshot (id, s) {
    if (s.command_id !== 0) return
    const r = this.one("SELECT * FROM r2_command WHERE device=? AND epoch=? AND state='unknown' AND pending=1 AND command_id=?", id, s.state_epoch, s.last_command_id)
    if (!r) return
    this.run("UPDATE r2_command SET state='released_unknown',pending=0 WHERE device=? AND request=? AND pending=1 AND state='unknown'", id, r.request)
    this.audit(id, 'device', r.request, 'unknown_released_by_snapshot', JSON.stringify({ command_id: r.command_id, last_command_id: s.last_command_id }))
  }
  commandLimit (id) { return UMAX }
  issue (id, p, actor) {
    try {
      check(typeof actor === 'string' && actor.length > 0 && actor.length <= 64, 'ACTOR')
      const args = normalize(p), params = JSON.stringify(args)
      return this.stationTx(id, () => {
        this.expire(id)
        const old = this.one('SELECT * FROM r2_command WHERE device=? AND request=?', id, p.request)
        if (old) {
          check(old.params === params && old.actor === actor, 'IDEMPOTENCY_CONFLICT', 409)
          return this.public(old)
        }
        const s = this.state(id), d = this.device(id)
        check(s && !s.blocked && this.keyFor(id) && (s.caps & capabilities[p.op]), 'CAPABILITY_REQUIRED', 409)
        check(!this.active(id), 'DEVICE_BUSY', 409)
        check(s.clock_ok && (s.flags & 2) && !(s.flags & 32), 'CLOCK_OR_STORAGE', 409)
        if (p.op === 'C') check(args.base_version === s.config.version, 'VERSION_CONFLICT', 409)
        check(d.next_id <= this.commandLimit(id), 'COUNTER_EXHAUSTED', 409)
        const now = this.now(), expiry = uint(Math.floor(now / 1000) + args.ttl_s, 1)
        this.run(`INSERT INTO r2_command(device,request,epoch,command_id,actor,params,created_at,expiry,state,pending,due)
          VALUES(?,?,?,?,?,?,?,?,'queued',1,?)`, id, p.request, d.epoch, d.next_id, actor, params, now, expiry, now)
        this.run('UPDATE r2_device SET next_id=next_id+1 WHERE device=?', id)
        this.audit(id, actor, p.request, 'queued', params)
        return this.get(id, p.request)
      })
    } catch (e) {
      if (e.statusCode) this.audit(id, String(actor).slice(0, 64), typeof p?.request === 'string' ? p.request.slice(0, 64) : null, 'rejected', e.code)
      throw e
    }
  }
  block (id, reason, epoch) {
    this.run('UPDATE r2_device SET blocked=?, observed_epoch=? WHERE device=?', reason, epoch, id)
    this.run("UPDATE r2_command SET state='blocked' WHERE device=? AND pending=1", id)
    this.audit(id, 'server', null, reason, epoch)
  }
  // The K for an observed terminal is not a K-of-K. Keep the single-command
  // slot until a later current snapshot no longer advertises that terminal.
  applyResult (id, s, session, seq, now) {
    if (this.quarantineClosedResult(id, s)) return
    const r = this.active(id)
    if (!r) return
    const args = JSON.parse(r.params)
    const match = s.command_id === r.command_id
    if (!match) {
      if (r.terminal_seq && !s.command_id && s.last_command_id === r.command_id) {
        this.run('UPDATE r2_command SET pending=0 WHERE device=? AND request=?', id, r.request)
        const release = { terminal_up_seq: r.terminal_seq, terminal_down_seq: r.terminal_k_seq ?? null,
          release_up_seq: seq, state_epoch: s.state_epoch, last_command_id: s.last_command_id }
        this.audit(id, 'device', r.request, 'confirmed', JSON.stringify(release))
      } else if (r.state === 'queued' && args.op === 'C' && args.base_version !== s.config.version) {
        this.run("UPDATE r2_command SET pending=0,state='version_conflict' WHERE device=? AND request=?", id, r.request)
        this.audit(id, 'server', r.request, 'version_conflict')
      }
      return
    }
    check(r.sent_at != null && (s.command_op === args.op || (s.code === 12 && !s.command_op)), 'RESULT_MISMATCH')
    if (r.terminal_seq && (s.code === 12 || s.code === 11 || s.code === 4)) return
    // Only a definite refusal of a still outstanding first delivery permits retry.
    if (s.code === 4 && (!['sent', 'busy'].includes(r.state) || now >= r.expiry * 1000 || s.last_command_id >= r.command_id)) return
    const previous = JSON.parse(r.result ?? '{}')
    if (previous.task_id) check(s.task_id === previous.task_id || [11, 12].includes(s.code), 'TASK_MISMATCH')
    if (s.code === 2 && args.op === 'C') {
      check(s.applied_version === args.base_version + 1, 'APPLIED_VERSION')
      if (s.config.version === s.applied_version) check(isDeepStrictEqual(plan(s.config), args.config), 'APPLIED_PLAN')
    }
    let event = r.event_id, group = r.group_no
    if (s.task_id && args.op === 'L') {
      event = s.task_id.toString(16).padStart(8, '0') + '-1'
      if (!r.event_id && (this.one('SELECT 1 FROM r2_command WHERE device=? AND event_id=?', id, event) ||
        this.one('SELECT 1 FROM location_tasks WHERE device_id=? AND event_id=? AND first_received_at<?', id, event, r.sent_at))) {
        this.block(id, 'GNSS_ID_CONFLICT', s.state_epoch); return
      }
    } else if (s.task_id && ['1', '4'].includes(args.op)) {
      group = s.task_id
      if (!r.group_no && this.one('SELECT 1 FROM r2_command WHERE device=? AND epoch=? AND group_no=?', id, r.epoch, group)) {
        this.block(id, 'GROUP_CONFLICT', s.state_epoch); return
      }
    }
    const transient = [4, 11, 12].includes(s.code)
    const terminal = !transient && ![1, 8].includes(s.code)
    if (!transient) check(s.last_command_id === s.command_id, 'WATERMARK')
    const result = { code: s.code, reason: s.reason, task_id: s.task_id || previous.task_id || 0,
      applied_version: s.applied_version, photo_count: s.photo_count || previous.photo_count || 0,
      saved_mask: transient ? previous.saved_mask ?? 0 : s.saved_mask, gps_progress: transient ? previous.gps_progress ?? 0 : s.gps_progress }
    if (r.terminal_seq) check(isDeepStrictEqual(result, previous), 'TERMINAL_MISMATCH')
    if (!transient) check(((previous.saved_mask ?? 0) & ~s.saved_mask) === 0, 'PHOTO_REGRESSION')
    const name = states[s.code]
    const delay = s.code === 4 ? 10000 : terminal ? 800 : 10000
    this.run(`UPDATE r2_command SET result=?,state=?,event_id=?,group_no=?,due=?,terminal_seq=?,terminal_salt=?
      WHERE device=? AND request=?`, JSON.stringify(result), name, event, group, now + delay,
    terminal ? seq : null, terminal ? session.salt : null, id, r.request)
    if (name !== r.state || !isDeepStrictEqual(previous, result)) this.audit(id, 'device', r.request, name, JSON.stringify(result))
  }
  snapshot (id, s, link, seq, now, isProbe = false) {
    const prev = this.device(id)
    if (prev) {
      const last = JSON.parse(prev.snapshot)
      if (prev.blocked) return
      if (prev.epoch !== s.state_epoch) return this.block(id, 'EPOCH_CHANGED', s.state_epoch)
      if (s.last_command_id < last.last_command_id || s.last_command_id >= prev.next_id || s.config.version < last.config.version) return this.block(id, 'COUNTER_ROLLBACK_OR_UNKNOWN', s.state_epoch)
      if (s.config.version === last.config.version && !isDeepStrictEqual(s.config, last.config)) return this.block(id, 'VERSION_DIVERGED', s.state_epoch)
    }
    const { challenge, ...publicStatus } = s
    if (isProbe) {
      const prior = JSON.parse(prev.snapshot)
      for (const field of ['command_id', 'command_op', 'code', 'reason', 'task_id', 'applied_version', 'photo_count', 'saved_mask', 'gps_progress']) {
        publicStatus[field] = prior[field]
      }
    }
    const snapshot = JSON.stringify({ ...publicStatus, received_at: now })
    this.run(`INSERT INTO r2_device(device,epoch,snapshot,next_id) VALUES(?,?,?,?)
      ON CONFLICT(device) DO UPDATE SET snapshot=excluded.snapshot`, id, s.state_epoch, snapshot, s.last_command_id + 1)
    this.run('INSERT OR IGNORE INTO r2_config VALUES(?,?,?,?,?)', id, s.state_epoch, s.config.version, now, JSON.stringify(s.config))
    if (!isProbe) {
      this.expire(id)
      this.releaseUnknownFromSnapshot(id, s)
      this.applyResult(id, s, link, seq, now)
    }
  }
  encode (link, plain) {
    check(link.dn < UMAX, 'COUNTER_EXHAUSTED', 409)
    const seq = ++link.dn
    this.run('UPDATE r2_session SET dn=? WHERE device=? AND salt=?', seq, link.device, link.salt)
    const wire = seal(link.device, this.keyFor(link.device), Buffer.from(link.salt, 'hex'), seq, down(plain))
    if (plain.op === 'K' && plain.command_id) {
      const row = this.one('SELECT * FROM r2_command WHERE device=? AND epoch=? AND command_id=?',
        link.device, link.epoch, plain.command_id)
      if (row?.terminal_seq === plain.ack_up_seq && row.terminal_salt === link.salt && row.pending) {
        this.run('UPDATE r2_command SET terminal_k_seq=? WHERE device=? AND request=?', seq, link.device, row.request)
        this.audit(link.device, 'server', row.request, 'terminal_k', JSON.stringify({
          terminal_up_seq: row.terminal_seq, terminal_down_seq: seq, salt: link.salt
        }))
      }
    }
    return wire
  }
  identityChanged (id, s) { check(false, 'CURRENT_IDENTITY_CHANGED') }
  receive (id, frame, owner) {
    check(this.connections.has(id) && this.connections.get(id) === owner, 'DISCONNECTED', 409)
    const { salt, seq, plain } = open(id, this.keyFor(id), frame)
    const s = parseStatus(plain), hex = salt.toString('hex'), now = this.now()
    return this.stationTx(id, () => {
      let link = this.one('SELECT * FROM r2_session WHERE device=? AND salt=?', id, hex)
      if (!link) {
        check(s.challenge === ZERO, 'HELLO_REQUIRED')
        this.retire(id)
        const challenge = this.challenge().toString('hex')
        this.run(`INSERT INTO r2_session(device,salt,phase,challenge,started,up,dn,boot,epoch)
          VALUES(?,?,'hello',?,?,0,0,?,?)`, id, hex, challenge, now, s.boot_id, s.state_epoch)
        link = this.session(id)
        this.audit(id, 'device', null, 'hello')
      }
      check(link.phase !== 'retired' && seq >= link.up, 'STALE_SESSION')
      if (link.epoch !== s.state_epoch || link.boot !== s.boot_id) return this.identityChanged(id, s)
      const age = now - link.started
      check(age >= 0 && age < 3600000, 'SESSION_EXPIRED')
      if (seq === link.up) {
        check(frame === link.last_frame, 'SEQUENCE_REUSE')
        if (link.phase !== 'hello' || age < 30000) return link.reply
      }
      let response
      if (s.challenge === ZERO) {
        check(link.phase === 'hello', 'STALE_HELLO')
        // A lost B is retried against the latest hello. A timed-out echo
        // needs a new salt, never resurrect an established/retired session.
        if (age >= 30000) link.challenge = this.challenge().toString('hex')
        this.run('UPDATE r2_session SET started=?,challenge=? WHERE device=? AND salt=?', now, link.challenge, id, hex)
        response = { op: 'B', challenge: Buffer.from(link.challenge, 'hex'), server_utc: Math.floor(now / 1000) }
      } else {
        check(link.challenge === s.challenge && (link.phase === 'active' || age < 30000), 'WRONG_CHALLENGE')
        if (link.phase === 'hello') {
          this.run("UPDATE r2_session SET phase='active' WHERE device=? AND salt=?", id, hex)
          this.run('UPDATE r2_command SET due=? WHERE device=? AND pending=1', now, id)
        }
        this.snapshot(id, s, link, seq, now)
        const current = this.device(id)
        if (!current || current.blocked) return null
        response = { op: 'K', ack_up_seq: seq, actual_version: s.config.version, command_id: s.command_id }
      }
      const reply = this.encode(link, response)
      this.run('UPDATE r2_session SET up=?,last_frame=?,reply=? WHERE device=? AND salt=?', seq, frame, reply, id, hex)
      return reply
    })
  }
  query (id, commandId = 0) {
    return this.stationTx(id, () => {
      const link = this.session(id)
      check(link?.phase === 'active' && !this.device(id)?.blocked && this.now() - link.started < 3600000, 'NOT_READY', 409)
      return this.encode(link, { op: 'Q', command_id: commandId })
    })
  }
  canDeliver (id, args, status) { return status.action_ready !== false }
  next (id) {
    return this.stationTx(id, () => {
      this.expire(id)
      const r = this.active(id), s = this.state(id)
      if (!r || !s?.ready || r.due > this.now() || !this.keyFor(id)) return null
      const args = JSON.parse(r.params), now = this.now()
      const retry = r.state === 'busy' && s.last_command_id < r.command_id
      if (r.state === 'queued' || retry) {
        if (args.op === 'C' && s.config.version !== args.base_version) {
          this.run("UPDATE r2_command SET state='version_conflict',pending=0 WHERE device=? AND request=?", id, r.request)
          this.audit(id, 'server', r.request, 'version_conflict'); return null
        }
        if (!s.clock_ok || !(s.flags & 2) || (s.flags & 32) || !(s.caps & capabilities[args.op]) || s.last_command_id >= r.command_id) return null
        if (!this.canDeliver(id, args, s) || this.now() >= r.expiry * 1000) return null
        const body = { ...args, command_id: r.command_id, expiry: r.expiry }
        this.run(`UPDATE r2_command SET state='sent',sent_at=coalesce(sent_at,?),due=?,retries=retries+1 WHERE device=? AND request=?`, now, now + 10000, id, r.request)
        this.audit(id, 'server', r.request, 'sent')
        return this.encode(this.session(id), body)
      }
      const delay = Math.min(60000, 10000 * 2 ** Math.min(3, r.retries))
      this.run('UPDATE r2_command SET due=?,retries=retries+1 WHERE device=? AND request=?', now + delay, id, r.request)
      this.audit(id, 'server', r.request, 'query')
      return this.encode(this.session(id), { op: 'Q', command_id: r.terminal_seq ? 0 : r.command_id })
    })
  }
}

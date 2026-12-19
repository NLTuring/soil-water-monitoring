import { Control } from './control.js'
import { requireField as check, uint } from './a3-codec.js'

const MAX = 0xffffffff
const writable = s => !!(s.flags & 2) && !(s.flags & 32)
const inWindow = (now, since, duration) => now >= since && now - since < duration

// Only this scheduler owns MQTT delivery. Raw Control also serves the original
// deterministic rc1 codec fixtures, whose downlink sequence must not change.
export class ActionControl extends Control {
  constructor (db, options) {
    super(db, options)
    db.exec(`CREATE TABLE IF NOT EXISTS r2_probe (
      device TEXT PRIMARY KEY, salt TEXT NOT NULL, probe INTEGER NOT NULL,
      after_seq INTEGER NOT NULL, issued INTEGER NOT NULL, verified INTEGER
    )`)
  }
  proof (id) {
    return this.one(`SELECT p.* FROM r2_probe p JOIN r2_session s USING(device,salt)
      WHERE p.device=? AND s.phase='active'`, id)
  }
  commandLimit (id) {
    // Reserve all probe IDs already used with this salt, even after expiry.
    const p = this.proof(id)
    return p ? p.probe - 1 : MAX - 1
  }
  state (id) {
    const s = super.state(id)
    if (!s) return null
    const now = this.now(), p = this.proof(id), link = this.session(id)
    const handshake = s.ready && now >= link.started
    const verified = handshake && p?.verified != null && now >= p.verified
    return { ...s, handshake_verified: handshake, action_ready: !!(verified && writable(s) && (s.caps & 15)),
      probe_pending: !!(handshake && p && p.verified == null && inWindow(now, p.issued, 10000)) }
  }
  receive (id, frame, owner) {
    try { return super.receive(id, frame, owner) } catch (err) {
      // A delayed frame from a different salt cannot revoke a live session.
      if (err.code === 'CURRENT_IDENTITY_CHANGED') this.retire(id)
      throw err
    }
  }
  snapshot (id, s, link, seq, now) {
    const p = this.proof(id)
    const reserved = p && s.command_id >= p.probe
    const previous = this.device(id)
    const stale = previous && !inWindow(now, JSON.parse(previous.snapshot).received_at, 180000)
    if (p && (stale || !writable(s) || !(s.caps & 15))) {
      this.run('UPDATE r2_probe SET verified=NULL,issued=-10000 WHERE device=?', id)
    }
    const active = this.active(id)
    super.snapshot(id, s, link, seq, now, reserved)
    if (this.device(id).blocked) return
    // A restored cloud must not silently acknowledge an unowned device job.
    if (!reserved && s.command_id && s.command_id === s.last_command_id && ![4, 11, 12].includes(s.code) &&
        active?.command_id !== s.command_id && !this.one(`SELECT 1 FROM r2_command WHERE device=? AND epoch=?
          AND command_id=? AND terminal_seq IS NOT NULL`, id, s.state_epoch, s.command_id)) {
      return this.block(id, 'UNTRACKED_DEVICE_TASK', s.state_epoch)
    }
    if (!reserved || p.verified != null || stale) return
    if (s.command_id !== p.probe || seq <= p.after_seq || !inWindow(now, p.issued, 10000) ||
        s.command_op !== null || s.code !== 12 || s.reason || s.task_id || s.last_command_id >= p.probe ||
        !writable(s) || !(s.caps & 15)) return
    this.run('UPDATE r2_probe SET verified=? WHERE device=?', now, id)
    this.audit(id, 'device', null, 'action_ready')
  }
  query (id, commandId = 0) {
    // A normal read may address only the current state or a real, sent task.
    if (uint(commandId)) check(this.one(`SELECT 1 FROM r2_command WHERE device=? AND epoch=?
      AND command_id=? AND sent_at IS NOT NULL`, id, this.device(id)?.epoch ?? '', commandId), 'UNKNOWN_QUERY', 409)
    return super.query(id, commandId)
  }
  next (id) {
    const state = this.state(id), r = this.active(id)
    // Resolve old deliveries first. A probe must never mask a running job or
    // the current-status reply that releases an acknowledged terminal.
    if (!state?.handshake_verified || state.action_ready || (r && !['queued', 'busy'].includes(r.state))) {
      return super.next(id)
    }
    return this.stationTx(id, () => {
      this.expire(id)
      const s = this.state(id), now = this.now(), link = this.session(id)
      if (!s?.handshake_verified || s.probe_pending || !writable(s) || !(s.caps & 15) || !this.keyFor(id)) return null
      const probe = this.proof(id) ? this.commandLimit(id) : MAX
      if (probe < this.device(id).next_id || probe <= s.last_command_id) {
        this.block(id, 'PROBE_EXHAUSTED', link.epoch)
        return null
      }
      this.run(`INSERT OR REPLACE INTO r2_probe(device,salt,probe,after_seq,issued,verified)
        VALUES(?,?,?,?,?,NULL)`, id, link.salt, probe, link.up, now)
      return this.encode(link, { op: 'Q', command_id: probe })
    })
  }
}

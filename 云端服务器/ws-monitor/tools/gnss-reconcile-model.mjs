// Offline audit of a committed in-memory PermitLab + Store image. No delivery,
// execution, acknowledgement or writes to the source. Recompute on every read.
import { hash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { Store } from '../lib/store.js'
import { ledgerSnapshot, restoreLedger } from './gnss-ledger-recovery.mjs'
import { parseGrantRequest, op, state } from './gnss-permit-model.mjs'
import { storedObservation } from './gnss-observation.mjs'

const format = 'gnss-reconcile-lab/1'
const check = (ok, reason) => { if (!ok) throw new Error(`REVIEW_${reason}`) }
const validGeneration = value => Number.isSafeInteger(value) && value > 0
const validDigest = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value) && !/^0+$/.test(value)

// References are synthetic immutable inputs, outside G2.1. Each carries the
// original G CONFIRM (hex), site, original L expiry (0 for local), and optional
// result digest. The manifest covers them and the entire committed image.
export function reconciliationSnapshot (store, generation, references) {
  check(validGeneration(generation) && Array.isArray(references), 'MANIFEST')
  const { image, witness } = ledgerSnapshot(store.db)
  return { image, manifest: JSON.stringify({ format, generation, witness, references }) }
}

function lookup (db, references, key) {
  const grant = db.prepare(`SELECT g.status, g.n, g.cmd, g.fingerprint, o.expiry FROM grants g
    JOIN station s ON s.id=g.site AND s.epoch=g.epoch
    LEFT JOIN orders o ON o.site=g.site AND o.epoch=g.epoch AND o.cmd=g.cmd
    WHERE g.site=? AND g.epoch=? AND g.local=?`)
  const seen = new Set()
  let match
  for (const ref of references) {
    check(ref && typeof ref.site === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(ref.site) &&
      typeof ref.confirm === 'string' && /^[0-9a-f]{146}$/.test(ref.confirm) &&
      (ref.digest === null || validDigest(ref.digest)), 'REFERENCE')
    const body = Buffer.from(ref.confirm, 'hex')
    const { verb, epoch, local, cmd, n, mode, fingerprint } = parseGrantRequest(body)
    const row = grant.get(ref.site, epoch, local)
    check(verb === op.confirm && n && row?.status === state.bound && row.n === n &&
      (row.cmd ?? 0) === cmd && (row.expiry ?? 0) === ref.expiry && row.fingerprint === fingerprint, 'BINDING')
    const number = `${ref.site}/${n}`
    check(!seen.has(number), 'DUPLICATE_REFERENCE')
    seen.add(number)
    // Immediate G already commits to A3O1. A wait-mode G (including remote L)
    // contains zeros. Its independent result reference is a lab assumption.
    const digest = mode ? body.toString('hex', 41) : ref.digest
    check(!mode || ref.digest === null || ref.digest === digest, 'REFERENCE_DIGEST')
    const identity = { site: ref.site, state_epoch: epoch, local, n, command_id: cmd }
    if (isDeepStrictEqual(key, identity)) match = { site: ref.site, eventId: n.toString(16).padStart(8, '0') + '-1', digest }
  }
  check(match, 'IDENTITY')
  return match
}

function rows (db, site, eventId) {
  const where = 'WHERE device_id=? AND event_id=?'
  return {
    task: db.prepare(`SELECT first_received_at FROM location_tasks ${where}`).get(site, eventId),
    final: db.prepare(`SELECT * FROM location_events ${where}`).get(site, eventId),
    samples: db.prepare(`SELECT * FROM location_samples ${where} ORDER BY sample_index`).all(site, eventId)
  }
}

// Store preserves the first valid row even after a conflict. Re-run its actual
// validation on a disposable copy of the event's uplinks to recover conflicts,
// including ones arriving after a successful check. Assumes full G2-enabled raw
// history in this fixture. No map pointer is used as observation evidence.
function historyProblem (db, site, eventId, group) {
  const replay = new Store(':memory:')
  try {
    const messages = db.prepare(`SELECT received_at AS receivedAt, device_id AS deviceId, client_id AS clientId,
      direction, topic, qos, dup, payload FROM messages WHERE device_id=? AND direction='up' ORDER BY id`)
    for (const message of messages.iterate(site)) {
      let frame
      try { frame = JSON.parse(message.payload) } catch { continue }
      if (frame?.event_id !== eventId || !['location', 'location_sample'].includes(frame.type)) continue
      const result = replay.record(message)
      if (result === 'location_conflict' || result === 'location_sample_conflict') return 'CONFLICT'
    }
    if (!isDeepStrictEqual(group, rows(replay.db, site, eventId))) return 'HISTORY'
  } finally { replay.close() }
}

function inspect (db, { site, eventId, digest }) {
  const group = rows(db, site, eventId)
  const { final, samples } = group
  const base = { eventId, sampleCount: samples.length, hasFinal: !!final }
  const problem = historyProblem(db, site, eventId, group)
  if (problem) return { ...base, state: 'review', reason: problem }
  const unopened = ['timeout', 'gnss_error'].includes(final?.reason)
  if (unopened && samples.length) return { ...base, state: 'review', reason: 'WINDOW' }
  if (!final || (!unopened && samples.length < 12)) {
    const indices = new Set(samples.map(row => row.sample_index))
    const missing = !final && !samples.length ? null : Array.from({ length: 12 }, (_, i) => i + 1).filter(i => !indices.has(i))
    return { ...base, state: 'waiting', reason: 'INCOMPLETE', missing }
  }
  let actual
  try { actual = storedObservation({ db }, site, eventId).digest.toString('hex') } catch (err) {
    return { ...base, state: 'review', reason: 'OBSERVATION', detail: err.message }
  }
  if (!digest) return { ...base, state: 'waiting', reason: 'RESULT_REFERENCE' }
  if (actual !== digest) return { ...base, state: 'review', reason: 'DIGEST', expected: digest, actual }
  return { ...base, state: 'verified', digest: actual }
}

// latest = { generation, digest: SHA256(manifest UTF-8) } must be supplied from
// outside the snapshot. Rolling both back together is undetectable here. This
// model provides neither a trust anchor nor an atomic checkpoint protocol.
export function reconcile (snapshot, latest, key) {
  check(validGeneration(latest?.generation) && validDigest(latest.digest) &&
    typeof snapshot?.manifest === 'string' && hash('sha256', snapshot.manifest) === latest.digest, 'LATEST')
  const manifest = JSON.parse(snapshot.manifest)
  check(manifest?.format === format && manifest.generation === latest.generation &&
    Array.isArray(manifest.references), 'MANIFEST')
  const db = restoreLedger(snapshot.image, manifest.witness)
  try { return inspect(db, lookup(db, manifest.references, key)) } finally { db.close() }
}

// A3O1 covers one G2.1 observation, independently of transport and permit IDs.
import { createHash } from 'node:crypto'

const fields = ['utc', 'lat_e6', 'lon_e6', 'hdop_x100', 'sats_used']
const within = (n, lo, hi) => Number.isSafeInteger(n) && n >= lo && n <= hi
function check (ok, reason) { if (!ok) throw new Error(reason) }

function writeFix (buffer, offset, point) {
  const { utc, lat_e6: lat, lon_e6: lon, hdop_x100: hdop, sats_used: sats } = point
  check(typeof utc === 'string' && /^[0-9]{14}$/.test(utc) && !utc.startsWith('0000'), 'UTC')
  const iso = `${utc.slice(0, 4)}-${utc.slice(4, 6)}-${utc.slice(6, 8)}T${utc.slice(8, 10)}:${utc.slice(10, 12)}:${utc.slice(12)}Z`
  const date = new Date(iso)
  check(Number.isFinite(date.getTime()) && date.toISOString().slice(0, 19) + 'Z' === iso, 'UTC')
  check(within(lat, -90000000, 90000000) && within(lon, -180000000, 180000000) &&
    within(hdop, 1, 9990) && within(sats, 4, 99), 'QUALITY')
  buffer[offset + 2] = 2
  buffer.write(utc, offset + 3, 14, 'ascii')
  buffer.writeInt32LE(lat, offset + 17)
  buffer.writeInt32LE(lon, offset + 21)
  buffer.writeUInt16LE(hdop, offset + 25)
  buffer[offset + 27] = sats
}

const turn = 360000000
const median = sorted => (sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2
function representative (points) {
  const ordered = field => points.map(p => p[field]).sort((a, b) => a - b)
  const lat = median(ordered('lat_e6')), longitudes = ordered('lon_e6')
  // Cut at the largest empty arc, preferring the wrap gap on ties as in G2.1.
  let gap = turn + longitudes[0] - longitudes.at(-1), start = 0
  for (let i = 1; i < longitudes.length; i++) {
    const current = longitudes[i] - longitudes[i - 1]
    if (current > gap) { gap = current; start = i }
  }
  const lon = median([...longitudes.slice(start), ...longitudes.slice(0, start).map(x => x + turn)])
  const scale = Math.abs(lat) === 90000000 ? 0 : Math.cos(lat * (Math.PI / 180000000))
  let winner, best
  for (const p of points) {
    const delta = Math.abs(p.lon_e6 - lon) % turn
    const dx = Math.min(delta, turn - delta) * scale, dy = p.lat_e6 - lat
    const d = dx * dx + dy * dy
    const tol = (best + d) * 4 * Number.EPSILON
    if (!winner || best - d > tol || (Math.abs(d - best) <= tol && p.hdop_x100 < winner.hdop_x100)) {
      winner = p; best = d
    }
  }
  return winner
}

function checkShape (point, final) {
  const expected = ['status', ...(final ? [] : ['index', 'elapsed_s']),
    ...(point.status === 'fix' ? fields : final ? ['reason'] : [])]
  check(Object.keys(point).length === expected.length && expected.every(k => Object.hasOwn(point, k)), 'FIELDS')
}

export function observation (samples, final) {
  check(Array.isArray(samples) && final && (samples.length === 0 || samples.length === 12), 'INCOMPLETE')
  const closed = samples.length === 12
  const slots = samples
  const data = Buffer.alloc(368), valid = []
  data.write('A3O1', 0, 'ascii')
  for (let i = 1; i <= 12; i++) {
    const offset = 4 + (i - 1) * 28
    data[offset] = i; data[offset + 1] = i * 10
    if (!closed) continue
    const slot = slots[i - 1]
    check(slot?.index === i && slot.elapsed_s === i * 10 && slot.reason == null, 'SLOT')
    checkShape(slot, false)
    if (slot.status === 'fix') {
      writeFix(data, offset, slot)
      check(!valid.length || valid.at(-1).utc < slot.utc, 'UTC_ORDER')
      valid.push(slot)
    } else {
      check(slot.status === 'no_fix' && fields.every(k => slot[k] == null), 'EMPTY_SLOT')
      data[offset + 2] = 1
    }
  }
  const offset = 4 + 12 * 28
  checkShape(final, true)
  if (valid.length >= 6) {
    const chosen = representative(valid)
    check(final.status === 'fix' && final.reason == null && fields.every(k => chosen[k] === final[k]), 'REPRESENTATIVE')
    writeFix(data, offset, final)
  } else {
    const tag = { timeout: 3, gnss_error: 4, insufficient_samples: 5 }[final.reason]
    check(final.status === 'no_fix' && fields.every(k => final[k] == null) &&
      (closed ? tag === 5 : tag === 3 || tag === 4), 'FINAL_REASON')
    data[offset + 2] = tag
  }
  return { data, digest: createHash('sha256').update(data).digest() }
}

// One SQLite statement gives the final, ordered slots and conflict flag the same
// snapshot, including inside a caller-owned transaction. The first row (NULL
// index) is present even when the final hasn't arrived. Older G2.1 stores can
// still use storedObservation without the conflict table.
function readGroup (db, site, eventId, audit = false) {
  const key = 'device_id=:site AND event_id=:eventId'
  const conflict = audit ? `EXISTS (SELECT 1 FROM gnss_observation_conflicts WHERE ${key})` : '0'
  const [{ hasConflict, ...end }, ...samples] = db.prepare(`
    SELECT ${conflict} AS hasConflict, NULL AS "index", NULL AS elapsed_s, status, reason, ${fields.join(',')}
      FROM (SELECT 1) LEFT JOIN location_events ON ${key}
    UNION ALL
    SELECT NULL, sample_index, elapsed_s, status, NULL, ${fields.join(',')}
      FROM location_samples WHERE ${key}
    ORDER BY "index"`).all({ site, eventId })
  const nonNull = row => Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null))
  return { samples: samples.map(nonNull), final: end.status == null ? null : nonNull(end), hasConflict }
}

export function storedObservation (store, site, eventId) {
  const { samples, final } = readGroup(store.db, site, eventId)
  return observation(samples, final)
}

// The caller authenticates the independent reference and its permit binding.
// A digest recomputed here alone cannot establish agreement with the device.
export function auditObservation (db, site, eventId, expectedDigest = null) {
  const { samples, final, hasConflict } = readGroup(db, site, eventId, true)
  const unopened = ['timeout', 'gnss_error'].includes(final?.reason)
  const indices = new Set(samples.map(s => s.index))
  const missing = !final && !samples.length ? null : unopened ? [] :
    Array.from({ length: 12 }, (_, i) => i + 1).filter(i => !indices.has(i))
  const base = { sampleCount: samples.length, hasFinal: !!final, missing, actual: null }
  if (hasConflict) return { ...base, state: 'review', reason: 'CONFLICT' }
  if (unopened && samples.length) return { ...base, state: 'review', reason: 'WINDOW' }
  if (samples.some(s => !within(s.index, 1, 12))) return { ...base, state: 'review', reason: 'RECOMPUTE' }
  if (!final || missing.length) return { ...base, state: 'waiting', reason: 'INCOMPLETE' }
  try {
    base.actual = observation(samples, final).digest.toString('hex')
  } catch {
    return { ...base, state: 'review', reason: 'RECOMPUTE' }
  }
  if (expectedDigest === null) return { ...base, state: 'waiting', reason: 'RESULT_REFERENCE' }
  const expected = expectedDigest instanceof Uint8Array ? Buffer.from(expectedDigest).toString('hex') : expectedDigest
  if (base.actual !== expected) return { ...base, state: 'review', reason: 'DIGEST' }
  return { ...base, state: 'verified', reason: null }
}

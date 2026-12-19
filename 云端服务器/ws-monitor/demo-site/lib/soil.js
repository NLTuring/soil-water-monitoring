// S1: one frozen sample per publish. A query, not MQTT PUBACK, confirms
// the slots which actually committed. No dependency on retained raw messages.
const METRICS = ['temperature_c', 'moisture_pct', 'ec_us_cm', 'ph']
const MARKERS = ['batch', 'slot', 'total', 'sampled_at', 'time_valid']
const BASE = ['v', 'device_id']
const SAMPLE = new Set([...BASE, ...MARKERS, ...METRICS, 'boot_id', 'seq', 'valid', 'error',
  'uptime_ms', 'reset', 'sample', 'sample_age_ms'])
const uint = n => Number.isInteger(n) && n >= 0 && n <= 0xffffffff
const between = (value, low, high) => Number.isFinite(value) && value >= low && value <= high
const text = (s, limit) => typeof s === 'string' && s.trim().length > 0 && s.length <= limit && !/[\x00-\x1f\x7f]/.test(s)
export const isBatchId = id => typeof id === 'string' && /^[a-f0-9]{16}$/.test(id)

export function isSoilFrame (m) {
  return m && typeof m === 'object' && (m.type === 'soil_cap' || m.type === 'soil_end' || MARKERS.some(k => Object.hasOwn(m, k)))
}

// All S1 frames are flat. Reject repeated JSON keys, even if escaped, rather
// than accepting only the last value returned by JSON.parse.
export function validSoilFrame (m, id, payload) {
  if (Buffer.byteLength(payload) > 320 || m.device_id !== id || m.v !== 1) return false
  const keys = Object.keys(m)
  let count = 0
  for (const [, colon] of payload.matchAll(/"(?:\\.|[^"\\])*"\s*(:)?/g)) if (colon) count++
  if (count !== keys.length) return false
  if (m.type === 'soil_cap') return keys.length === 3
  if (!isBatchId(m.batch) || !uint(m.total) || m.total < 1 || m.total > 40) return false
  if (m.type === 'soil_end') return keys.length === 5
  if (!keys.every(k => SAMPLE.has(k)) || typeof m.boot_id !== 'string' || !/^[a-f0-9]{8}$/.test(m.boot_id) ||
      !uint(m.seq) || !m.seq || !uint(m.slot) || m.slot >= m.total || !uint(m.sampled_at)) return false
  if (m.time_valid !== undefined && m.time_valid !== (m.sampled_at !== 0)) return false
  if (!m.sampled_at && !uint(m.uptime_ms)) return false
  for (const k of ['uptime_ms', 'sample', 'sample_age_ms']) if (Object.hasOwn(m, k) && !uint(m[k])) return false
  if (m.reset !== undefined && !text(m.reset, 16)) return false
  if (m.valid === false) return text(m.error, 64) && METRICS.every(k => m[k] == null)
  // Temperature uses the signed 16-bit tenths field on the A1 card. These
  // are representation/quantity bounds, not calibration or alarm thresholds.
  return m.valid === true && m.error == null && between(m.temperature_c, -3276.8, 3276.7) &&
    between(m.moisture_pct, 0, 100) && uint(m.ec_us_cm) && m.ec_us_cm <= 65535 && between(m.ph, 0, 14)
}

// A side index leaves the original readings table, row IDs and old INSERTs
// intact. Old writers (including a rolled-back app) get receipt time only.
// New S1 records replace that index entry inside the SAME transaction.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS soil_batches (
  device_id TEXT NOT NULL, batch TEXT NOT NULL, total INTEGER NOT NULL CHECK (total BETWEEN 1 AND 40),
  first_received_at INTEGER NOT NULL, conflict INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (device_id, batch)
);
CREATE INDEX IF NOT EXISTS soil_batch_time ON soil_batches(device_id, first_received_at DESC, batch DESC);
CREATE TABLE IF NOT EXISTS soil_index (
  reading_id INTEGER PRIMARY KEY REFERENCES readings(id) ON DELETE CASCADE,
  device_id TEXT NOT NULL, batch TEXT, slot INTEGER, observed_at INTEGER,
  CHECK ((batch IS NULL AND slot IS NULL AND observed_at IS NOT NULL) OR
    (batch IS NOT NULL AND slot IS NOT NULL AND slot BETWEEN 0 AND 39)),
  UNIQUE (device_id, batch, slot),
  FOREIGN KEY (device_id, batch) REFERENCES soil_batches(device_id, batch)
);
CREATE INDEX IF NOT EXISTS soil_observation_time ON soil_index(device_id, observed_at, reading_id);
CREATE TRIGGER IF NOT EXISTS soil_reading_added AFTER INSERT ON readings BEGIN
  INSERT INTO soil_index(reading_id,device_id,observed_at) VALUES(NEW.id,NEW.device_id,NEW.received_at);
END;
CREATE VIEW IF NOT EXISTS soil_history AS
  SELECT r.*, i.batch, i.slot, b.total, i.observed_at,
    CASE WHEN i.batch IS NOT NULL THEN i.observed_at / 1000 END AS sampled_at,
    CASE WHEN i.batch IS NOT NULL THEN i.observed_at IS NOT NULL END AS time_valid,
    CASE WHEN i.batch IS NULL THEN 'legacy' WHEN i.observed_at IS NULL THEN 'unset' ELSE 'sampled' END AS time_source
  FROM soil_index i JOIN readings r ON r.id=i.reading_id AND r.device_id=i.device_id
  LEFT JOIN soil_batches b ON b.device_id=i.device_id AND b.batch=i.batch;
`

export function initSoil (db) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const existing = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='soil_index'").get()
    db.exec(SCHEMA)
    if (!existing) db.exec(`INSERT INTO soil_index(reading_id,device_id,observed_at)
      SELECT id,device_id,received_at FROM readings`)
    db.exec('COMMIT')
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw err
  }
}

export function batchStatus (db, deviceId, batch) {
  const header = db.prepare(`SELECT batch,total,first_received_at,conflict FROM soil_batches
    WHERE device_id=? AND batch=?`).get(deviceId, batch)
  if (!header) return null
  const rows = db.prepare(`SELECT i.slot,r.valid,r.error,i.observed_at FROM soil_index i
    JOIN readings r ON r.id=i.reading_id AND r.device_id=i.device_id WHERE i.device_id=? AND i.batch=? ORDER BY i.slot`)
    .all(deviceId, batch)
  let bits = 0n
  const faults = []
  for (const r of rows) {
    bits |= 1n << BigInt(r.slot)
    if (!r.valid) faults.push({ slot: r.slot, error: r.error })
  }
  const missing = []
  for (let i = 0; i < header.total; i++) if (!(bits & (1n << BigInt(i)))) missing.push(i)
  const valid = rows.length - faults.length
  const threshold = Math.ceil(header.total * 95 / 100)
  return { ...header, conflict: Boolean(header.conflict), saved: rows.length, valid, threshold,
    enough: valid >= threshold, bitmap: bits.toString(16).padStart(10, '0'), missing, faults,
    unset: rows.filter(r => r.observed_at == null).length }
}

// Called inside the raw message transaction. Never overwrite the first
// observation, nor report a reused slot as proof of a different sample.
export function recordSoil (store, id, receivedAt, m, reading) {
  if (m.type === 'soil_cap') return { kind: m.type, receipt: `S1_CAP:${id}:40:320` }
  const db = store.db
  const keys = [id, m.batch]
  db.prepare(`INSERT INTO soil_batches(device_id,batch,total,first_received_at) VALUES(?,?,?,?)
    ON CONFLICT(device_id,batch) DO NOTHING`).run(...keys, m.total, receivedAt)
  const header = db.prepare('SELECT total,conflict FROM soil_batches WHERE device_id=? AND batch=?').get(...keys)
  if (header.total !== m.total) return 'soil_conflict'
  if (m.type === 'soil_end') {
    if (header.conflict) return 'soil_conflict'
    const s = batchStatus(db, ...keys)
    return { kind: m.type, receipt: `S1:${s.batch}:${s.total}:${s.saved}:${s.valid}:${s.bitmap}` }
  }
  const prior = db.prepare('SELECT * FROM soil_history WHERE device_id=? AND batch=? AND slot=?').get(...keys, m.slot)
  const observed = m.sampled_at === 0 ? null : m.sampled_at * 1000
  if (prior && prior.observed_at === observed && Object.keys(reading).every(k => prior[k] === reading[k])) return 'duplicate'
  if (!prior) {
    const result = store._reading.run({ ...reading, received_at: receivedAt, device_id: id })
    if (result.changes === 1) {
      const update = db.prepare(`UPDATE soil_index SET batch=?,slot=?,observed_at=?
        WHERE reading_id=? AND device_id=? AND batch IS NULL`).run(m.batch, m.slot, observed, result.lastInsertRowid, id)
      if (update.changes !== 1) throw new Error('missing soil index')
      return 'reading'
    }
  }
  db.prepare('UPDATE soil_batches SET conflict=1 WHERE device_id=? AND batch=?').run(...keys)
  return 'soil_conflict'
}

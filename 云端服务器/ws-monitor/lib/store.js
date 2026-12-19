// SQLite storage. `messages` keeps every MQTT message as received (both
// directions, retransmissions included). `readings` keeps one parsed row per
// probe report; a firmware retry repeats the same boot_id + seq and is
// ignored there.
import { DatabaseSync } from 'node:sqlite'
import { initSoil, isSoilFrame, validSoilFrame, recordSoil, batchStatus } from './soil.js'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  received_at INTEGER NOT NULL,
  direction TEXT NOT NULL,
  device_id TEXT NOT NULL,
  client_id TEXT,
  topic TEXT NOT NULL,
  qos INTEGER NOT NULL,
  dup INTEGER NOT NULL,
  payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_device_time ON messages (device_id, received_at);
CREATE TABLE IF NOT EXISTS readings (
  id INTEGER PRIMARY KEY,
  received_at INTEGER NOT NULL,
  device_id TEXT NOT NULL,
  boot_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  uptime_ms INTEGER,
  reset TEXT,
  valid INTEGER NOT NULL,
  error TEXT,
  sample INTEGER,
  sample_age_ms INTEGER,
  temperature_c REAL,
  moisture_pct REAL,
  ec_us_cm REAL,
  ph REAL,
  UNIQUE (device_id, boot_id, seq)
);
CREATE INDEX IF NOT EXISTS readings_device_time ON readings (device_id, received_at);
CREATE TABLE IF NOT EXISTS location_events (
  device_id TEXT NOT NULL, event_id TEXT NOT NULL, received_at INTEGER NOT NULL,
  status TEXT NOT NULL, reason TEXT, utc TEXT, lat_e6 INTEGER, lon_e6 INTEGER,
  hdop_x100 INTEGER, sats_used INTEGER,
  PRIMARY KEY (device_id, event_id)
);
-- Only validated final fixes can supply a map point. Equal UTC keeps the first final.
CREATE INDEX IF NOT EXISTS location_fix_time ON location_events (device_id, utc DESC) WHERE status='fix';
-- Boot IDs are opaque. Assign task order on first committed sample OR final,
-- never on retries or late arrivals for an already known task.
CREATE TABLE IF NOT EXISTS location_tasks (
  id INTEGER PRIMARY KEY, device_id TEXT NOT NULL, event_id TEXT NOT NULL,
  first_received_at INTEGER NOT NULL, UNIQUE (device_id, event_id)
);
CREATE INDEX IF NOT EXISTS location_tasks_latest ON location_tasks (device_id, id DESC);
INSERT INTO location_tasks (device_id, event_id, first_received_at)
  SELECT e.device_id, e.event_id, e.received_at FROM location_events e
  WHERE NOT EXISTS (SELECT 1 FROM location_tasks t WHERE t.device_id=e.device_id AND t.event_id=e.event_id)
  ORDER BY e.rowid;
CREATE TABLE IF NOT EXISTS location_samples (
  device_id TEXT NOT NULL, event_id TEXT NOT NULL, sample_index INTEGER NOT NULL,
  elapsed_s INTEGER NOT NULL, received_at INTEGER NOT NULL, status TEXT NOT NULL,
  utc TEXT, lat_e6 INTEGER, lon_e6 INTEGER, hdop_x100 INTEGER, sats_used INTEGER,
  PRIMARY KEY (device_id, event_id, sample_index),
  FOREIGN KEY (device_id, event_id) REFERENCES location_tasks (device_id, event_id)
);
CREATE TABLE IF NOT EXISTS location_status (
  device_id TEXT PRIMARY KEY, latest_event_id TEXT NOT NULL, last_fix_event_id TEXT,
  FOREIGN KEY (device_id, latest_event_id) REFERENCES location_events (device_id, event_id),
  FOREIGN KEY (device_id, last_fix_event_id) REFERENCES location_events (device_id, event_id)
);
-- Keep each distinct pair of validated G2.1 contents independently of raw
-- message retention. Slot 0 is the final. Replays preserve both first times.
CREATE TABLE IF NOT EXISTS gnss_observation_conflicts (
  device_id TEXT NOT NULL, event_id TEXT NOT NULL,
  sample_index INTEGER NOT NULL CHECK (sample_index BETWEEN 0 AND 12),
  original_received_at INTEGER NOT NULL, conflict_received_at INTEGER NOT NULL,
  original_payload TEXT NOT NULL, conflict_payload TEXT NOT NULL,
  PRIMARY KEY (device_id, event_id, sample_index, original_payload, conflict_payload)
);
`

function num (v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function int (v) {
  return Number.isSafeInteger(v) ? v : null
}

function str (v, max = 64) {
  return typeof v === 'string' ? v.slice(0, max) : null
}

// Returns the reading row for a probe report, or null for anything else
// (pong receipts, hello_seq text, malformed JSON).
function decode (payload) {
  try { return JSON.parse(payload) } catch { return null }
}

function inRange (n, min, max) {
  return Number.isSafeInteger(n) && n >= min && n <= max
}

function utcMillis (utc) {
  if (typeof utc !== 'string' || utc.length !== 14 || !/^\d{14}$/.test(utc) || utc.startsWith('0000')) return NaN
  const iso = `${utc.slice(0, 4)}-${utc.slice(4, 6)}-${utc.slice(6, 8)}T${utc.slice(8, 10)}:${utc.slice(10, 12)}:${utc.slice(12)}.000Z`
  const t = Date.parse(iso)
  return Number.isFinite(t) && new Date(t).toISOString() === iso ? t : NaN
}

function validFix ({ utc, lat_e6, lon_e6, hdop_x100, sats_used }) {
  return Number.isFinite(utcMillis(utc)) && inRange(lat_e6, -90000000, 90000000) && inRange(lon_e6, -180000000, 180000000) &&
    inRange(hdop_x100, 1, 9990) && inRange(sats_used, 4, 99)
}

const FIX_FIELDS = ['utc', 'lat_e6', 'lon_e6', 'hdop_x100', 'sats_used']
const BASE_FIELDS = ['v', 'type', 'device_id', 'event_id', 'status']
const EVENT_FIELDS = ['status', 'reason', ...FIX_FIELDS]
const SAMPLE_FIELDS = ['elapsed_s', 'status', ...FIX_FIELDS]

// Both sides have the same validated identity. Rebuild the complete business
// payload in fixed field order even if the first raw message is already gone.
function locationContent (m, fields, row) {
  const body = { v: 1, type: m.type, device_id: m.device_id, event_id: m.event_id }
  if (m.index != null) body.index = m.index
  for (const name of fields) if (row[name] != null) body[name] = row[name]
  return JSON.stringify(body)
}

// The source of deviceId is the authenticated account's exact uplink ACL,
// never a client-supplied station ID. No coercion, truncation or extra fields.
function validLocation (m, deviceId, payload) {
  if (m.v !== 1 || m.device_id !== deviceId || typeof m.event_id !== 'string' ||
      m.event_id.length !== 10 || !/^[0-9a-f]{8}-1$/.test(m.event_id)) return false
  const sample = m.type === 'location_sample'
  if (!sample && m.type !== 'location') return false
  if (sample && (!inRange(m.index, 1, 12) || m.elapsed_s !== 10 * m.index)) return false
  const fix = m.status === 'fix'
  const fields = [...BASE_FIELDS, ...(sample ? ['index', 'elapsed_s'] : []), ...(fix ? FIX_FIELDS : sample ? [] : ['reason'])]
  if (Object.keys(m).length !== fields.length || !fields.every(k => Object.hasOwn(m, k))) return false
  // JSON.parse silently keeps the last of duplicate keys. Both schemas are
  // flat, so count member names in the already syntactically valid JSON.
  const tokens = payload.matchAll(/"(?:\\.|[^"\\])*"\s*(:)?/g)
  let members = 0
  for (const [, colon] of tokens) if (colon) members++
  if (members !== fields.length) return false
  if (!fix) return m.status === 'no_fix' && (sample || ['timeout', 'gnss_error', 'insufficient_samples'].includes(m.reason))
  return validFix(m)
}

// Use the original receive time, even after retries and restores. A valid but
// implausibly future-dated fix gets its receipt and stays in history only.
export function mapEligible (event) {
  return event.status === 'fix' && validFix(event) && Number.isSafeInteger(event.received_at) &&
    utcMillis(event.utc) <= event.received_at + 60000
}

export function parseReport (payload) {
  const m = decode(payload)
  if (isSoilFrame(m) && (typeof m.device_id !== 'string' || !validSoilFrame(m, m.device_id, payload))) return null
  return readingRow(m)
}

function readingRow (m) {
  if (m === null || typeof m !== 'object' || m.v !== 1 || m.type !== undefined) return null
  if (typeof m.boot_id !== 'string' || !Number.isSafeInteger(m.seq) || typeof m.valid !== 'boolean') return null
  return {
    boot_id: str(m.boot_id, 16),
    seq: m.seq,
    uptime_ms: int(m.uptime_ms),
    reset: str(m.reset, 16),
    valid: m.valid ? 1 : 0,
    error: str(m.error),
    sample: int(m.sample),
    sample_age_ms: int(m.sample_age_ms),
    temperature_c: num(m.temperature_c),
    moisture_pct: num(m.moisture_pct),
    ec_us_cm: num(m.ec_us_cm),
    ph: num(m.ph)
  }
}

export class Store {
  constructor (path) {
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 2000;')
    this.db.exec(SCHEMA)
    initSoil(this.db)
    this._message = this.db.prepare(`INSERT INTO messages
      (received_at, direction, device_id, client_id, topic, qos, dup, payload)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    this._task = this.db.prepare(`INSERT INTO location_tasks (device_id, event_id, first_received_at)
      VALUES (?, ?, ?) ON CONFLICT(device_id, event_id) DO NOTHING`)
    this._sample = this.db.prepare('SELECT * FROM location_samples WHERE device_id = ? AND event_id = ? AND sample_index = ?')
    this._newSample = this.db.prepare(`INSERT INTO location_samples (device_id, event_id, sample_index, received_at, ${SAMPLE_FIELDS.join(', ')})
      VALUES (?, ?, ?, ?, ${SAMPLE_FIELDS.map(() => '?').join(', ')})`)
    this._event = this.db.prepare('SELECT * FROM location_events WHERE device_id = ? AND event_id = ?')
    this._newEvent = this.db.prepare(`INSERT INTO location_events (device_id, event_id, received_at, ${EVENT_FIELDS.join(', ')})
      VALUES (?, ?, ?, ${EVENT_FIELDS.map(() => '?').join(', ')})`)
    this._conflict = this.db.prepare(`INSERT INTO gnss_observation_conflicts
      (device_id, event_id, sample_index, original_received_at, conflict_received_at, original_payload, conflict_payload)
      VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
    this._setStatus = this.db.prepare(`INSERT INTO location_status (device_id, latest_event_id, last_fix_event_id)
      VALUES (?, ?, ?) ON CONFLICT(device_id) DO UPDATE SET latest_event_id = excluded.latest_event_id,
      last_fix_event_id = excluded.last_fix_event_id`)
    this._status = this.db.prepare('SELECT latest_event_id, last_fix_event_id FROM location_status WHERE device_id = ?')
    this._fixes = this.db.prepare(`SELECT * FROM location_events WHERE device_id=? AND status='fix'
      ORDER BY utc DESC, rowid ASC`)
    this._repairPositions()
    this._reading = this.db.prepare(`INSERT OR IGNORE INTO readings
      (received_at, device_id, boot_id, seq, uptime_ms, reset, valid, error, sample,
       sample_age_ms, temperature_c, moisture_pct, ec_us_cm, ph)
      VALUES (:received_at, :device_id, :boot_id, :seq, :uptime_ms, :reset, :valid, :error,
       :sample, :sample_age_ms, :temperature_c, :moisture_pct, :ec_us_cm, :ph)`)
  }

  _currentFixId (deviceId) {
    for (const event of this._fixes.iterate(deviceId)) {
      if (mapEligible(event)) return event.event_id
    }
    return null
  }

  // Older versions persisted the last arriving fix. Repair only the derived
  // pointer, preserving the original events and the order of final arrivals.
  _repairPositions () {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const stations = this.db.prepare('SELECT device_id, last_fix_event_id FROM location_status').all()
      const update = this.db.prepare('UPDATE location_status SET last_fix_event_id=? WHERE device_id=?')
      for (const row of stations) {
        const current = this._currentFixId(row.device_id)
        if (current !== row.last_fix_event_id) update.run(current, row.device_id)
      }
      this.db.exec('COMMIT')
    } catch (err) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw err
    }
  }

  soilBatch (deviceId, batch) {
    return batchStatus(this.db, deviceId, batch)
  }

  // String results never trigger an application receipt. The broker receives
  // an event ID or S1 response only after the transaction has committed.
  // A migrated station also publishes its recovery tip before returning an
  // application receipt. Unrelated stations and S1 retain local transactions.
  locationTransaction (deviceId, write) {
    if (this.permitLedger?.sites.has(deviceId)) return this.permitLedger.transact(deviceId, write)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = write()
      this.db.exec('COMMIT')
      return result
    } catch (err) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw err
    }
  }

  record ({ receivedAt, direction, deviceId, clientId, topic, qos, dup, payload, g2 = true }) {
    const m = direction === 'up' ? decode(payload) : null
    const addRaw = () => this._message.run(receivedAt, direction, deviceId, clientId, topic, qos, dup ? 1 : 0, payload)
    if (isSoilFrame(m)) {
      // An incomplete S1 packet must never fall through to the legacy parser.
      if (!g2 || !validSoilFrame(m, deviceId, payload)) {
        addRaw()
        return 'raw'
      }
      this.db.exec('BEGIN IMMEDIATE')
      try {
        addRaw()
        const result = recordSoil(this, deviceId, receivedAt, m, readingRow(m))
        this.db.exec('COMMIT')
        return result
      } catch (err) {
        if (this.db.isTransaction) this.db.exec('ROLLBACK')
        throw err
      }
    }
    if (g2 && m && validLocation(m, deviceId, payload)) {
      return this.locationTransaction(deviceId, () => {
        addRaw()
        const sample = m.type === 'location_sample'
        const fields = sample ? SAMPLE_FIELDS : EVENT_FIELDS
        const keys = sample ? [deviceId, m.event_id, m.index] : [deviceId, m.event_id]
        const original = (sample ? this._sample : this._event).get(...keys)
        let result = { kind: m.type, eventId: m.event_id, ...(sample ? { index: m.index } : {}) }
        if (original) {
          // Same validated content, independent of whitespace and member order.
          if (fields.every(k => original[k] === (m[k] ?? null))) result.kind += '_duplicate'
          else {
            this._conflict.run(deviceId, m.event_id, m.index ?? 0, original.received_at, receivedAt,
              locationContent(m, fields, original), locationContent(m, fields, m))
            result = `${m.type}_conflict`
          }
        } else {
          this._task.run(deviceId, m.event_id, receivedAt)
          const insert = sample ? this._newSample : this._newEvent
          insert.run(...keys, receivedAt, ...fields.map(k => m[k] ?? null))
          if (!sample) this._setStatus.run(deviceId, m.event_id, this._currentFixId(deviceId))
        }
        return result
      })
    }
    addRaw()
    const r = readingRow(m)
    if (!r) return 'raw'
    const res = this._reading.run({ ...r, received_at: receivedAt, device_id: deviceId })
    return res.changes === 1 ? 'reading' : 'duplicate'
  }

  latestLocation (deviceId) {
    const ids = this._status.get(deviceId)
    if (!ids) return null
    const latest = this._event.get(deviceId, ids.latest_event_id)
    const lastFix = ids.last_fix_event_id === ids.latest_event_id ? latest :
      ids.last_fix_event_id ? this._event.get(deviceId, ids.last_fix_event_id) : null
    return { latest, lastFix }
  }

  latestLocationTask (deviceId) {
    const task = this.db.prepare(`SELECT event_id, first_received_at FROM location_tasks
      WHERE device_id = ? ORDER BY id DESC LIMIT 1`).get(deviceId)
    if (!task) return null
    const samples = this.db.prepare(`SELECT sample_index AS "index", elapsed_s, received_at, status, ${FIX_FIELDS.join(', ')}
      FROM location_samples WHERE device_id = ? AND event_id = ? ORDER BY sample_index`).all(deviceId, task.event_id)
    return { ...task, received_count: samples.length, valid_count: samples.filter(s => s.status === 'fix').length,
      samples, final: this._event.get(deviceId, task.event_id) ?? null }
  }

  latestReadings (deviceId, limit) {
    return this.db.prepare(`SELECT * FROM readings WHERE device_id = ?
      ORDER BY received_at DESC, id DESC LIMIT ?`).all(deviceId, limit)
  }

  latestMessages (deviceId, limit) {
    return this.db.prepare(`SELECT id, received_at, direction, topic, qos, dup, payload
      FROM messages WHERE device_id = ? ORDER BY id DESC LIMIT ?`).all(deviceId, limit)
  }

  counts (deviceId) {
    return {
      messages: this.db.prepare('SELECT count(*) AS n FROM messages WHERE device_id = ?').get(deviceId).n,
      readings: this.db.prepare('SELECT count(*) AS n FROM readings WHERE device_id = ?').get(deviceId).n
    }
  }

  close () {
    this.db.close()
  }
}

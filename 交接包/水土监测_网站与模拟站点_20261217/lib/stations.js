import { ackTopic } from './config.js'
import { buildAccounts, hashPassword, randomPassword } from './auth.js'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS station_metadata (
  id TEXT PRIMARY KEY COLLATE NOCASE NOT NULL,
  name TEXT NOT NULL, region TEXT NOT NULL, note TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS station_accounts (
  suffix TEXT PRIMARY KEY COLLATE NOCASE NOT NULL,
  id TEXT UNIQUE COLLATE NOCASE NOT NULL REFERENCES station_metadata(id),
  password_hash TEXT NOT NULL
);`

export class StationError extends Error {
  constructor (statusCode, message) {
    super(message)
    this.statusCode = statusCode
  }
}

const LIMITS = { name: 80, region: 120, note: 500 }
const collision = () => new StationError(409, '站点编号、账号、客户端标识或主题已被占用。')
const validSuffix = id => typeof id === 'string' && /^[a-z0-9]{1,12}$/.test(id)

function fields (input, create) {
  const allowed = Object.keys(LIMITS)
  if (create) allowed.push('id')
  if (!input || typeof input !== 'object' || Array.isArray(input) ||
      Object.keys(input).some(k => !allowed.includes(k))) throw new StationError(400, '站点字段无效。')
  const result = {}
  for (const [k, max] of Object.entries(LIMITS)) {
    if (!Object.hasOwn(input, k)) continue
    const v = input[k]
    if (typeof v !== 'string' || v.includes('\0') || v.length > max || (k === 'name' && !v.trim())) {
      throw new StationError(400, '站点名称、区域或备注无效。')
    }
    result[k] = v.trim()
  }
  return result
}

function device (suffix, passwordHash) {
  const id = `ws_dev_${suffix}`
  return { id, username: id, passwordHash, clientId: `ws_air_${suffix}`, up: `ws/test/${suffix}/up`, down: `ws/test/${suffix}/down` }
}

function summary (d, meta) {
  const g2 = d.g2 !== false
  return { id: d.id, name: meta?.name ?? d.name ?? d.id, region: meta?.region ?? d.region ?? '', note: meta?.note ?? d.note ?? '',
    clientId: d.clientId, up: d.up, down: d.down, ack: g2 ? ackTopic(d.up) : null, g2 }
}

// One registry per running broker, shared with the web tier via broker.stations.
// Static accounts remain in config. Only generated account hashes are stored;
// metadata is independently editable without rotating any MQTT credentials.
export class StationRegistry {
  #config
  #db
  #state

  constructor (config, store) {
    this.#config = config
    this.#db = store.db
    this.#state = this.#transaction(() => {
      this.#db.exec(SCHEMA)
      return this.#load()
    })
  }

  #transaction (fn) {
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.#db.exec('COMMIT')
      return result
    } catch (e) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK')
      throw e
    }
  }

  #load () {
    const devices = [...this.#config.devices]
    for (const row of this.#db.prepare('SELECT suffix, id, password_hash FROM station_accounts ORDER BY rowid').all()) {
      const d = device(row.suffix, row.password_hash)
      if (!validSuffix(row.suffix) || row.id !== d.id) throw new Error('invalid persisted station identity')
      devices.push(d)
    }
    // Never widen observer scopes to include newly provisioned stations.
    const accounts = buildAccounts({ devices, observers: this.#config.observers })
    const metadata = new Map(this.#db.prepare('SELECT * FROM station_metadata').all().map(m => [m.id, m]))
    const stations = new Map(devices.map(d => [d.id, summary(d, metadata.get(d.id))]))
    return { accounts, stations }
  }

  list () { return [...this.#state.stations.values()].map(s => ({ ...s })) }

  // Internal broker interface; never serialize an account into a web response.
  mqttAccount (username) { return this.#state.accounts.get(username) }

  create (input) {
    const meta = fields(input, true)
    const suffix = input.id
    if (!validSuffix(suffix)) throw new StationError(400, '站点编号须为 1–12 位小写字母或数字。')
    const password = randomPassword()
    const d = device(suffix, hashPassword(password))
    // Construct/validate the full next ACL before commit. Readers can see only
    // the previous snapshot or the committed one (no awaits between steps).
    const next = this.#transaction(() => {
      if (this.#config.devices.some(s => [suffix, d.id].includes(s.id.toLowerCase())) ||
          this.#db.prepare('SELECT 1 FROM station_metadata WHERE id = ? OR id = ?').get(d.id, suffix)) throw collision()
      this.#db.prepare('INSERT INTO station_metadata (id, name, region, note) VALUES (?, ?, ?, ?)')
        .run(d.id, meta.name ?? d.id, meta.region ?? '', meta.note ?? '')
      this.#db.prepare('INSERT INTO station_accounts (suffix, id, password_hash) VALUES (?, ?, ?)').run(suffix, d.id, d.passwordHash)
      try { return this.#load() } catch (e) {
        if (e.message.startsWith('config:')) throw collision()
        throw e
      }
    })
    this.#state = next
    const station = { ...next.stations.get(d.id) }
    return { station, credentials: { suffix, username: d.username, password, clientId: d.clientId,
      up: d.up, down: d.down, ack: station.ack, device_id: d.id } }
  }

  edit (stationId, patch) {
    const meta = fields(patch, false)
    const next = this.#transaction(() => {
      const state = this.#load()
      const station = state.stations.get(stationId)
      if (!station) throw new StationError(404, '站点不存在。')
      const edited = { ...station, ...meta }
      this.#db.prepare(`INSERT INTO station_metadata (id, name, region, note) VALUES (?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, region=excluded.region, note=excluded.note`)
        .run(stationId, edited.name, edited.region, edited.note)
      state.stations.set(stationId, edited)
      return state
    })
    this.#state = next
    return { ...next.stations.get(stationId) }
  }
}

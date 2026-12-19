import { randomUUID } from 'node:crypto'

const schema = `
CREATE TABLE IF NOT EXISTS sim_device_config (
  station_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  sample_s INTEGER NOT NULL CHECK(sample_s BETWEEN 5 AND 86400),
  upload_min INTEGER NOT NULL CHECK(upload_min BETWEEN 1 AND 1440),
  photo_plan TEXT NOT NULL,
  updated_at INTEGER NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS sim_device_task (
  id INTEGER PRIMARY KEY,
  request_id TEXT UNIQUE NOT NULL,
  station_id TEXT NOT NULL,
  operation TEXT NOT NULL CHECK(operation IN ('C','1','4','L')),
  state TEXT NOT NULL CHECK(state IN ('queued','accepted','running','done','failed')),
  params TEXT NOT NULL,
  result TEXT,
  created_at INTEGER NOT NULL,
  changed_at INTEGER NOT NULL,
  FOREIGN KEY(station_id) REFERENCES sim_device_config(station_id)
) STRICT;`

const fail = (message, statusCode = 400) => { throw Object.assign(new Error(message), { statusCode }) }
const safeJson = value => JSON.stringify(value).replace(/</g, '\\u003c')
const parseJson = value => { try { return JSON.parse(value) } catch { return null } }
const validMinute = value => Number.isInteger(value) && value >= 0 && value < 1440
const validPlan = value => Array.isArray(value) && value.length <= 4 && value.every(validMinute) && new Set(value).size === value.length
const configView = row => ({ station_id: row.station_id, version: row.version, sample_s: row.sample_s,
  upload_min: row.upload_min, photo_plan: parseJson(row.photo_plan), updated_at: row.updated_at,
  simulation: true, sample_clock: 'accelerated demo clock' })
const taskView = row => ({ ...row, params: parseJson(row.params), result: parseJson(row.result), simulation: true })

export function createVirtualControls (store, stations, { now = Date.now } = {}) {
  const ids = new Set(stations.map(s => s.id))
  store.db.exec(schema)
  const byId = new Map(stations.map(s => [s.id, s]))
  const ensure = id => {
    if (!ids.has(id)) fail('找不到模拟站点', 404)
    const row = store.db.prepare('SELECT * FROM sim_device_config WHERE station_id=?').get(id)
    if (row) return row
    const t = now()
    store.db.prepare(`INSERT INTO sim_device_config(station_id,version,sample_s,upload_min,photo_plan,updated_at)
      VALUES(?,1,30,20,'[]',?)`).run(id, t)
    return store.db.prepare('SELECT * FROM sim_device_config WHERE station_id=?').get(id)
  }
  for (const id of ids) ensure(id)

  function config (id) { return configView(ensure(id)) }
  function sampleIntervalMs (id) {
    const row = config(id)
    // Accelerate the demo clock while preserving relative sample/upload pacing.
    return Math.max(1000, row.sample_s * 1000 / 6, row.upload_min * 100)
  }
  function tasks (id, limit = 10) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) fail('任务条数无效')
    ensure(id)
    return store.db.prepare('SELECT * FROM sim_device_task WHERE station_id=? ORDER BY id DESC LIMIT ?')
      .all(id, limit).map(taskView)
  }
  function submitConfig (id, values) {
    const current = ensure(id), version = Number(values.base_version)
    if (!Number.isInteger(version) || version < 1) fail('配置版本无效')
    if (version !== current.version) fail('模拟设备配置版本冲突，请读取当前配置后重试', 409)
    const sample_s = Number(values.sample_s), upload_min = Number(values.upload_min)
    if (!Number.isInteger(sample_s) || sample_s < 5 || sample_s > 86400) fail('采样间隔须为 5–86400 秒')
    if (!Number.isInteger(upload_min) || upload_min < 1 || upload_min > 1440) fail('上报间隔须为 1–1440 分钟')
    const rawPlan = values.photo_plan == null || values.photo_plan === '' ? [] :
      Array.isArray(values.photo_plan) ? values.photo_plan.map(Number) : String(values.photo_plan).split(',').filter(Boolean).map(Number)
    if (!validPlan(rawPlan)) fail('定时拍照计划须为最多四个不重复的北京时间分钟值（0–1439）')
    const photo_plan = [...rawPlan].sort((a, b) => a - b)
    const request_id = randomUUID()
    const t = now()
    const params = { sample_s, upload_min, photo_plan, base_version: version }
    store.db.prepare(`INSERT INTO sim_device_task(request_id,station_id,operation,state,params,created_at,changed_at)
      VALUES(?,?,'C','queued',?,?,?)`).run(request_id, id, safeJson(params), t, t)
    return taskView(store.db.prepare('SELECT * FROM sim_device_task WHERE request_id=?').get(request_id))
  }
  function submitAction (id, operation) {
    ensure(id)
    if (!['1', '4', 'L'].includes(operation)) fail('模拟操作无效')
    const request_id = randomUUID(), t = now()
    const params = operation === 'L' ? { mode: 'simulated_gnss', source: 'virtual station coordinates' } :
      { photo_count: operation === '4' ? 4 : 1, storage: 'simulated TF' }
    store.db.prepare(`INSERT INTO sim_device_task(request_id,station_id,operation,state,params,created_at,changed_at)
      VALUES(?,?,?,'queued',?,?,?)`).run(request_id, id, operation, safeJson(params), t, t)
    return taskView(store.db.prepare('SELECT * FROM sim_device_task WHERE request_id=?').get(request_id))
  }
  function advance (at = now()) {
    if (!Number.isSafeInteger(at)) throw new TypeError('simulation time must be epoch milliseconds')
    const due = store.db.prepare("SELECT * FROM sim_device_task WHERE state NOT IN ('done','failed') ORDER BY id").all()
    for (const row of due) {
      const age = at - row.created_at
      if (row.state === 'queued') {
        if (age >= 200) store.db.prepare("UPDATE sim_device_task SET state='accepted',changed_at=? WHERE id=? AND state='queued'").run(at, row.id)
        continue
      }
      if (row.state === 'accepted') {
        if (at - row.changed_at >= 300) store.db.prepare("UPDATE sim_device_task SET state='running',changed_at=? WHERE id=? AND state='accepted'").run(at, row.id)
        continue
      }
      if (row.state !== 'running' || at - row.changed_at < 500) continue
      const station = byId.get(row.station_id), params = parseJson(row.params)
      let result
      if (row.operation === 'C') {
        const current = ensure(row.station_id)
        if (current.version !== params.base_version) {
          store.db.prepare("UPDATE sim_device_task SET state='failed',result=?,changed_at=? WHERE id=?")
            .run(safeJson({ reason: 'VERSION_CONFLICT', current: configView(current), simulation: true }), at, row.id)
          continue
        }
        store.db.prepare(`UPDATE sim_device_config SET version=version+1,sample_s=?,upload_min=?,photo_plan=?,updated_at=?
          WHERE station_id=? AND version=?`).run(params.sample_s, params.upload_min, safeJson(params.photo_plan), at, row.station_id, params.base_version)
        const applied = config(row.station_id)
        result = { code: 'CONFIG_APPLIED', config: applied, device_response: '模拟设备已持久化并回读配置', simulation: true }
      } else if (row.operation === 'L') {
        result = { code: 'LOCATION_FIX', status: 'fix', lat: station.lat, lon: station.lon,
          utc: new Date(at).toISOString(), source: 'simulated GNSS', simulation: true }
        const eventId = `${(row.id >>> 0).toString(16).padStart(8, '0')}-1`
        store.record({ receivedAt: at, deviceId: station.id, clientId: station.clientId, topic: station.up,
          direction: 'up', qos: 1, dup: false, payload: JSON.stringify({ v: 1, type: 'location', device_id: station.id,
            event_id: eventId, status: 'fix', utc: new Date(at).toISOString().slice(0, 19).replace(/\D/g, ''),
            lat_e6: Math.round(station.lat * 1e6), lon_e6: Math.round(station.lon * 1e6), hdop_x100: 100, sats_used: 8 }) })
      } else {
        const count = row.operation === '4' ? 4 : 1
        result = { code: 'PHOTO_SAVED', requested: count, saved: count, failed: 0,
          storage: 'simulated TF', device_response: `模拟设备已完成 ${count} 张照片并回报保存结果`, simulation: true }
      }
      store.db.prepare("UPDATE sim_device_task SET state='done',result=?,changed_at=? WHERE id=?")
        .run(safeJson(result), at, row.id)
    }
  }
  return { hasStation: id => ids.has(id), stations: () => stations.map(s => ({ ...s, simulated: true })),
    store, config, tasks, sampleIntervalMs, submitConfig, submitAction, advance }
}

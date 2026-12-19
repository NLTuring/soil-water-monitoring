// Station history uses UTC milliseconds internally. HTML datetime-local
// values have no zone, so always interpret them as China Standard Time.
import { isBatchId } from './soil.js'
import { mapEligible } from './store.js'

function invalid (message, statusCode = 400) {
  throw Object.assign(new Error(message), { statusCode })
}

function integer (s, fallback, min, max) {
  if (s == null) return fallback
  const n = Number(s)
  if (!/^\d+$/.test(s) || !Number.isSafeInteger(n) || n < min || n > max) invalid('分页参数不正确')
  return n
}

export function localInput (ms) {
  return ms == null ? '' : new Date(ms + 8 * 3600000).toISOString().slice(0, 19)
}

function parseTime (s) {
  if (!s) return null
  if (/^\d{1,10}$/.test(s)) return Number(s) * 1000
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?)?$/.test(s)) invalid('请输入北京时间或 UTC 秒')
  const full = s.length === 10 ? s + 'T00:00:00' : s.length === 16 ? s + ':00' : s
  const ms = Date.parse(full + '+08:00')
  if (!Number.isFinite(ms) || localInput(ms) !== full) invalid('日期或时间不存在')
  return ms
}

export function latestObservations (store, id, limit) {
  return store.db.prepare(`SELECT * FROM soil_history WHERE device_id=? AND observed_at IS NOT NULL
    ORDER BY observed_at DESC, id DESC LIMIT ?`).all(id, limit)
}

// The upper reading ID is carried between pages. Late fills can change the
// chronological order but won't move rows between pages of the same query.
export function stationHistory (store, id, params) {
  for (const key of ['device', 'from', 'to', 'scope', 'batch', 'page', 'limit', 'snapshot']) {
    if (params.getAll(key).length > 1) invalid('查询字段重复')
  }
  const from = parseTime(params.get('from'))
  const to = parseTime(params.get('to'))
  const batch = params.get('batch') || null
  const scope = params.get('scope') || (batch ? 'batch' : 'timed')
  if (!['timed', 'unset', 'batch'].includes(scope) || (scope === 'batch') !== Boolean(batch)) invalid('请选择时间范围、未校时记录或单个批次')
  if (batch && !isBatchId(batch)) invalid('批号须为 16 位小写十六进制')
  if (scope !== 'timed' && (from != null || to != null)) invalid('整批或未校时查询不使用日期过滤')
  if (from != null && to != null && from >= to) invalid('结束时间必须晚于开始时间')
  const page = integer(params.get('page'), 1, 1, 100000000)
  const limit = integer(params.get('limit'), 40, 1, 100)
  const db = store.db
  const maxId = db.prepare('SELECT coalesce(max(id),0) AS n FROM readings').get().n
  const snapshot = integer(params.get('snapshot'), maxId, 0, maxId)
  const batchInfo = batch ? store.soilBatch(id, batch) : null
  if (batch && !batchInfo) invalid('本站没有这个批次', 404)
  const where = ['i.device_id=?', 'i.reading_id<=?']
  const args = [id, snapshot]
  if (batch) {
    where.push('i.batch=?'); args.push(batch)
  } else {
    where.push(scope === 'unset' ? 'i.observed_at IS NULL' : 'i.observed_at IS NOT NULL')
    if (from != null) { where.push('i.observed_at>=?'); args.push(from) }
    if (to != null) { where.push('i.observed_at<?'); args.push(to) }
  }
  const condition = where.join(' AND ')
  const total = db.prepare(`SELECT count(*) AS n FROM soil_index i WHERE ${condition}`).get(...args).n
  const pages = Math.max(1, Math.ceil(total / limit))
  if (page > pages) invalid('页码超过当前查询范围')
  const order = batch ? 'i.slot' : 'i.observed_at DESC,i.reading_id DESC'
  const rows = db.prepare(`SELECT h.* FROM soil_index i JOIN soil_history h ON h.id=i.reading_id
    WHERE ${condition} ORDER BY ${order} LIMIT ? OFFSET ?`).all(...args, limit, (page - 1) * limit)
  return { device: id, scope, from, to, batch: batchInfo, page, pages, limit, snapshot, total, rows }
}

// Freeze task membership across pages. Samples, finals and the current map
// marker can still arrive for those tasks while an operator reviews the list.
export function locationHistory (store, id, params) {
  for (const k of ['id', 'gpsPage', 'gpsSnapshot']) {
    if (params.getAll(k).length > 1) invalid('查询字段重复')
  }
  const db = store.db, limit = 10
  const latest = db.prepare('SELECT coalesce(max(id),0) AS n FROM location_tasks WHERE device_id=?').get(id).n
  const snapshot = integer(params.get('gpsSnapshot'), latest, 0, latest)
  const page = integer(params.get('gpsPage'), 1, 1, 100000000)
  const total = db.prepare('SELECT count(*) AS n FROM location_tasks WHERE device_id=? AND id<=?').get(id, snapshot).n
  const pages = Math.max(1, Math.ceil(total / limit))
  if (page > pages) invalid('定位历史页码超过当前范围')
  const rows = db.prepare(`SELECT t.event_id, t.first_received_at, e.status, e.reason, e.received_at,
      e.utc, e.lat_e6, e.lon_e6, e.hdop_x100, e.sats_used,
      (SELECT count(*) FROM location_samples s WHERE s.device_id=t.device_id AND s.event_id=t.event_id) AS samples
    FROM location_tasks t LEFT JOIN location_events e ON e.device_id=t.device_id AND e.event_id=t.event_id
    WHERE t.device_id=? AND t.id<=? ORDER BY t.id DESC LIMIT ? OFFSET ?`).all(id, snapshot, limit, (page - 1) * limit)
  return { page, pages, snapshot, total, rows: rows.map(r => ({ ...r, eligible: mapEligible(r) })) }
}

export function stationBatches (store, id, params) {
  for (const key of ['device', 'batch', 'bp']) if (params.getAll(key).length > 1) invalid('查询字段重复')
  const batch = params.get('batch')
  if (batch != null) {
    if (!isBatchId(batch)) invalid('批号须为 16 位小写十六进制')
    const info = store.soilBatch(id, batch)
    if (!info) invalid('本站没有这个批次', 404)
    return { device: id, page: 1, pages: 1, rows: [info] }
  }
  const page = integer(params.get('bp'), 1, 1, 100000000)
  const count = store.db.prepare('SELECT count(*) AS n FROM soil_batches WHERE device_id=?').get(id).n
  const pages = Math.max(1, Math.ceil(count / 10))
  if (page > pages) invalid('批次页码超过当前范围')
  const headers = store.db.prepare(`SELECT batch FROM soil_batches WHERE device_id=?
    ORDER BY first_received_at DESC,batch DESC LIMIT 10 OFFSET ?`).all(id, (page - 1) * 10)
  return { device: id, page, pages, rows: headers.map(row => store.soilBatch(id, row.batch)) }
}

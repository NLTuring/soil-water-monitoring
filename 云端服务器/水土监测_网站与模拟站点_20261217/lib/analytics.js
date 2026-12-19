import { DEFAULT_LIMITS } from './broker.js'

const HOUR = 3600000
const DAY = 24 * HOUR
const PERIODS = { '24h': [24, HOUR], '7d': [7, DAY], '30d': [30, DAY] }
const METRICS = ['temperature_c', 'moisture_pct', 'ec_us_cm', 'ph']
const perMetric = value => Object.fromEntries(METRICS.map(m => [m, value]))

function checkTime (now) {
  if (!Number.isSafeInteger(now)) throw new TypeError('now must be epoch milliseconds')
}

// S1: original observation time; legacy: explicitly identified receipt-time
// fallback. NULL (unset clock) is never attributed to a wall-clock bucket.
const stationBucketSql = `SELECT count(*) AS n,
  ${METRICS.map(m => `avg(${m}) AS ${m}, count(${m}) AS n_${m}`).join(', ')}
  FROM (SELECT ${METRICS.map(m => `CASE WHEN typeof(${m}) IN ('real', 'integer') THEN ${m} END AS ${m}`).join(', ')}
    FROM soil_history WHERE device_id = ? AND observed_at >= ? AND observed_at <= ? AND valid = 1)
  WHERE ${METRICS.map(m => `${m} IS NOT NULL`).join(' OR ')}`

// Window starts at now - period. Interiors are [start, nextStart); the last
// bucket includes now. Station weighting is independent for every metric.
export function regionTrend (store, stationIds, period, now = Date.now()) {
  checkTime(now)
  if (!Object.hasOwn(PERIODS, period)) throw new RangeError('period must be 24h, 7d or 30d')
  if (!Array.isArray(stationIds) || stationIds.some(id => typeof id !== 'string' || !id)) {
    throw new TypeError('stationIds must be an array of station ID strings')
  }
  const ids = new Set(stationIds)
  const stationCounts = new Map([...ids].map(id => [id, { stationId: id, count: 0 }]))
  const [size, width] = PERIODS[period]
  const start = now - size * width
  const stmt = ids.size ? store.db.prepare(stationBucketSql) : null
  const buckets = Array.from({ length: size }, (_, i) => {
    const at = start + i * width
    const end = i === size - 1 ? now : at + width - 1
    const bucket = { at, coverage: 0, count: 0, ...perMetric(null), metricCounts: perMetric(0), metricCoverage: perMetric(0) }
    const sums = perMetric(0)
    for (const id of ids) {
      const row = stmt.get(id, at, end)
      if (!row.n) continue
      bucket.count += row.n
      stationCounts.get(id).count += row.n
      bucket.coverage++
      for (const m of METRICS) {
        if (!row[`n_${m}`]) continue
        bucket.metricCounts[m] += row[`n_${m}`]
        bucket.metricCoverage[m]++
        sums[m] += row[m]
      }
    }
    for (const m of METRICS) {
      if (bucket.metricCoverage[m]) bucket[m] = sums[m] / bucket.metricCoverage[m]
    }
    return bucket
  })
  return { period, stationCount: ids.size, buckets, stationCounts: [...stationCounts.values()] }
}

// messages_device_time supports seeking to one station's newest traffic.
export function lastUplinkAt (store, id) {
  return store.db.prepare(`SELECT received_at FROM messages WHERE device_id = ? AND direction = 'up'
    ORDER BY received_at DESC LIMIT 1`).get(id)?.received_at ?? null
}

const TABLE_TIMES = {
  messages: 'received_at', readings: 'received_at', location_events: 'received_at',
  location_samples: 'received_at', location_tasks: 'first_received_at', location_status: null
}
const LABELS = ['0-3', '3-7', '7-30', '30-365', '>365']
const BOUNDS = ['now', 'd3', 'd7', 'd30', 'd365']

// One read statement gives all six tables the same SQLite snapshot. Each
// aggregate scans its table/index once, returning no historical records to JS.
const snapshotSql = Object.entries(TABLE_TIMES).map(([name, time]) => {
  const tiers = LABELS.map((_, i) => {
    if (!time) return `NULL AS tier${i}`
    const lower = BOUNDS[i + 1] ? ` AND ${time} >= :${BOUNDS[i + 1]}` : ''
    return `count(*) FILTER (WHERE ${time} ${i === 0 ? '<=' : '<'} :${BOUNDS[i]}${lower}) AS tier${i}`
  })
  return `SELECT '${name}' AS name, count(*) AS count, ${time ? `min(${time})` : 'NULL'} AS oldestAt,
    ${time ? `max(${time})` : 'NULL'} AS newestAt, ${tiers.join(', ')} FROM ${name}`
}).join(' UNION ALL ')

// Tier preview only: [0,3], (3,7], (7,30], (30,365], >365 days old.
// Future rows are in table totals, not age tiers. Status is an untimed latest
// pointer. Only raw messages have an active age-based pruning policy.
export function operationsSnapshot (store, config, now = Date.now()) {
  checkTime(now)
  const rawRetentionDays = config.rawRetentionDays ?? 30
  const tables = {}
  const tierPreview = LABELS.map(label => ({ label, counts: {} }))
  const rows = store.db.prepare(snapshotSql).all({ now, d3: now - 3 * DAY, d7: now - 7 * DAY, d30: now - 30 * DAY, d365: now - 365 * DAY })
  for (const { name, count, oldestAt, newestAt, ...tiers } of rows) {
    tables[name] = { count, oldestAt, newestAt, retentionDays: name === 'messages' ? rawRetentionDays : null }
    if (TABLE_TIMES[name]) tierPreview.forEach((tier, i) => { tier.counts[name] = tiers[`tier${i}`] })
  }
  const overrides = config.limits ?? {}
  const limits = Object.fromEntries(Object.entries(DEFAULT_LIMITS).map(([key, fallback]) =>
    [key, Object.hasOwn(overrides, key) ? overrides[key] : fallback]))
  return { asOf: now, retention: { rawRetentionDays, tieringApplied: false }, tables, tierPreview, limits }
}

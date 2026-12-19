import assert from 'node:assert/strict'
import test from 'node:test'
import { Store } from '../lib/store.js'
import { regionTrend, operationsSnapshot, lastUplinkAt } from '../lib/analytics.js'

const HOUR = 3600000
const DAY = 24 * HOUR
const NOW = Date.UTC(2026, 11, 2, 10, 27, 33, 123)

function fixture (t) {
  const store = new Store(':memory:')
  t.after(() => store.close())
  let seq = 0
  const write = (deviceId, receivedAt, payload, direction = 'up') => store.record({ receivedAt, deviceId, direction,
    clientId: 'test', topic: `station/test/${direction}`, qos: 1, dup: false, payload: JSON.stringify(payload) })
  const reading = (id, at, data) => write(id, at, { v: 1, boot_id: 'one', seq: ++seq, valid: true, ...data })
  return { store, write, reading }
}

test('regional trend weights each reporting station once per available metric', t => {
  const { store, reading } = fixture(t)
  const a = "a' OR 1=1 --"
  reading(a, NOW - 1, { temperature_c: 10, ph: 4 })
  reading(a, NOW, { temperature_c: 20, moisture_pct: 0 })
  reading('b', NOW, { temperature_c: 45, ph: 8 })
  reading('b', NOW, { ec_us_cm: 120 })
  reading('c', NOW, { valid: false, temperature_c: 999 })
  reading('c', NOW, {})
  reading('outside', NOW, { temperature_c: 999 })
  // SQLite's non-STRICT legacy schema can hold text; AVG(text) alone would
  // count this row as a zero. It must not create metric or station coverage.
  store.db.prepare('UPDATE readings SET moisture_pct = ? WHERE device_id = ? AND valid = 1').run('unknown', 'c')
  const trend = regionTrend(store, [a, 'c', 'b', 'b', 'silent'], '24h', NOW)
  assert.equal(trend.stationCount, 4)
  assert.deepEqual(trend.buckets.at(-1), {
    at: NOW - HOUR, coverage: 2, count: 4, temperature_c: 30, moisture_pct: 0, ec_us_cm: 120, ph: 6,
    metricCounts: { temperature_c: 3, moisture_pct: 1, ec_us_cm: 1, ph: 2 },
    metricCoverage: { temperature_c: 2, moisture_pct: 1, ec_us_cm: 1, ph: 2 }
  })
})

for (const [period, size, width] of [['24h', 24, HOUR], ['7d', 7, DAY], ['30d', 30, DAY]]) {
  test(`${period} has a bounded rolling window and disjoint buckets`, t => {
    const { store, reading } = fixture(t)
    const start = NOW - size * width
    for (const at of [start - 1, start, start + width - 1, start + width, NOW, NOW + 1]) {
      reading('a', at, { ph: 7 })
    }
    const result = regionTrend(store, ['a'], period, NOW)
    assert.equal(result.period, period)
    assert.deepEqual(result.buckets.map(b => b.at), Array.from({ length: size }, (_, i) => start + i * width))
    assert.deepEqual(result.buckets.map(b => b.count), [2, 1, ...Array(size - 3).fill(0), 1])
    assert.equal(result.buckets[0].temperature_c, null)
    assert.equal(result.buckets[2].ph, null)
    assert.equal(result.buckets[2].coverage, 0)
    const empty = regionTrend(store, [], period, NOW)
    assert.equal(empty.stationCount, 0)
    assert.equal(empty.buckets.length, size)
    assert.ok(empty.buckets.every(b => b.ph === null && b.count === 0 && b.coverage === 0))
  })
}

test('unsupported periods and malformed station lists are not broadened to a global query', t => {
  const { store } = fixture(t)
  for (const period of ['1d', 'constructor']) assert.throws(() => regionTrend(store, [], period), RangeError)
  assert.throws(() => regionTrend(store, 'abc', '7d'), TypeError)
})

test('operations counts all core tables; age tiers partition nonfuture timed rows without writes', t => {
  const { store, reading, write } = fixture(t)
  const ages = [-1, 0, 3 * DAY, 3 * DAY + 1, 7 * DAY, 7 * DAY + 1, 30 * DAY, 30 * DAY + 1, 365 * DAY, 365 * DAY + 1]
  for (const age of ages) reading('station', NOW - age, { temperature_c: 0 })
  const task = { v: 1, device_id: 'station', event_id: '00000001-1', status: 'no_fix' }
  write('station', NOW - 4 * DAY, { ...task, type: 'location_sample', index: 1, elapsed_s: 10 })
  write('station', NOW - 2 * DAY, { ...task, type: 'location', reason: 'timeout' })
  store.db.exec('PRAGMA query_only = ON')
  const snap = operationsSnapshot(store, { rawRetentionDays: 10, limits: { maxPacket: 1234, secret: 'hidden' } }, NOW)
  assert.equal(snap.asOf, NOW)
  assert.deepEqual(snap.retention, { rawRetentionDays: 10, tieringApplied: false })
  assert.equal(snap.limits.maxPacket, 1234)
  assert.equal(snap.limits.maxConnections, 30)
  assert.ok(!Object.hasOwn(snap.limits, 'secret'))
  const extremes = { oldestAt: NOW - ages.at(-1), newestAt: NOW + 1 }
  const fixed = at => ({ count: 1, oldestAt: at, newestAt: at, retentionDays: null })
  assert.deepEqual(snap.tables, {
    messages: { count: 12, ...extremes, retentionDays: 10 }, readings: { count: 10, ...extremes, retentionDays: null },
    location_events: fixed(NOW - 2 * DAY), location_samples: fixed(NOW - 4 * DAY), location_tasks: fixed(NOW - 4 * DAY),
    location_status: { count: 1, oldestAt: null, newestAt: null, retentionDays: null }
  })
  assert.deepEqual(snap.tierPreview.map(t => t.label), ['0-3', '3-7', '7-30', '30-365', '>365'])
  const counts = table => snap.tierPreview.map(tier => tier.counts[table])
  assert.deepEqual(counts('messages'), [3, 3, 2, 2, 1])
  assert.deepEqual(counts('readings'), [2, 2, 2, 2, 1])
  assert.deepEqual(counts('location_tasks'), [0, 1, 0, 0, 0])
  assert.deepEqual(counts('location_samples'), [0, 1, 0, 0, 0])
  assert.deepEqual(counts('location_events'), [1, 0, 0, 0, 0])
  assert.ok(snap.tierPreview.every(tier => !Object.hasOwn(tier.counts, 'location_status')))
})

test('empty snapshot reports zero rows, null time ranges and the configured service defaults', t => {
  const { store } = fixture(t)
  const snap = operationsSnapshot(store, {}, NOW)
  assert.equal(snap.retention.rawRetentionDays, 30)
  for (const table of Object.values(snap.tables)) {
    assert.equal(table.count, 0)
    assert.equal(table.oldestAt, null)
    assert.equal(table.newestAt, null)
  }
  for (const tier of snap.tierPreview) assert.ok(Object.values(tier.counts).every(n => n === 0))
})

test('last uplink is by receive time, scoped by device, regardless of payload or insertion order', t => {
  const { store, write } = fixture(t)
  write('a', 50, 'raw')
  write('a', 100, 'downlink', 'down')
  write('a', 10, 'late insert')
  write('b', 200, 'other')
  write('c', 201, 'down only', 'down')
  write('zero', 0, 'raw')
  assert.equal(lastUplinkAt(store, 'a'), 50)
  assert.equal(lastUplinkAt(store, 'zero'), 0)
  assert.equal(lastUplinkAt(store, 'c'), null)
  assert.equal(lastUplinkAt(store, "x' OR 1=1 --"), null)
})

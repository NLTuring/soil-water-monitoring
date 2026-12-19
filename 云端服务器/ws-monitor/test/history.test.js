import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Store } from '../lib/store.js'
import { regionTrend } from '../lib/analytics.js'
import { latestObservations, stationHistory, stationBatches } from '../lib/history.js'
import { startBroker } from '../lib/broker.js'
import { startWeb } from '../lib/web.js'
import { hashPassword } from '../lib/auth.js'

const device = 'ws_dev_history'
const first = Date.parse('2026-12-13T08:00:00+08:00') / 1000
const batch = 'abcd123400000001'
const sample = n => ({ v: 1, device_id: device, boot_id: 'abcd1234', seq: n + 1, batch, total: 40,
  slot: n, sampled_at: first + n * 30, uptime_ms: 3000 + n * 30000, valid: true,
  temperature_c: 10 + n, moisture_pct: 0, ec_us_cm: 320, ph: 6.8 })
const write = (s, row, receivedAt = (first + 7200) * 1000) => s.record({ receivedAt, deviceId: row.device_id,
  direction: 'up', clientId: 'station', topic: 'ws/test/history/up', qos: 1, dup: false, payload: JSON.stringify(row) })
const params = obj => new URLSearchParams(obj)
const history = (s, query = {}) => stationHistory(s, device, params(query))
function fixture (t) {
  const store = new Store(':memory:')
  t.after(() => store.close())
  return store
}

test('C2 pre-S1 file migration preserves legacy IDs and readings; old INSERT after rollback stays visible', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ws-old-'))
  const path = join(dir, 'old.db')
  let db = new DatabaseSync(path)
  t.after(() => { if (db.isOpen) db.close(); rmSync(dir, { recursive: true, force: true }) })
  db.exec(`CREATE TABLE readings (id INTEGER PRIMARY KEY, received_at INTEGER NOT NULL,
    device_id TEXT NOT NULL, boot_id TEXT NOT NULL, seq INTEGER NOT NULL, uptime_ms INTEGER,
    reset TEXT, valid INTEGER NOT NULL, error TEXT, sample INTEGER, sample_age_ms INTEGER,
    temperature_c REAL, moisture_pct REAL, ec_us_cm REAL, ph REAL, UNIQUE(device_id,boot_id,seq))`)
  const oldInsert = `INSERT INTO readings(id,received_at,device_id,boot_id,seq,valid,ph) VALUES (?,?,?,'legacy',?,1,0)`
  db.prepare(oldInsert).run(7, first * 1000, device, 1)
  const old = db.prepare('SELECT * FROM readings').get()
  db.close()
  let store = new Store(path)
  db = store.db
  assert.deepEqual(store.latestReadings(device, 1)[0], old)
  assert.equal(history(store).rows[0].time_source, 'legacy')
  assert.equal(history(store).rows[0].sampled_at, null)
  assert.equal(history(store).rows[0].observed_at, first * 1000)
  assert.equal(write(store, sample(1)), 'reading')
  store.close()
  db = new DatabaseSync(path)
  db.prepare(oldInsert).run(11, first * 1000 + 15000, device, 2)
  db.close()
  store = new Store(path)
  db = store.db
  assert.deepEqual(history(store).rows.map(r => r.id), [8, 11, 7])
  assert.equal(store.soilBatch(device, batch).saved, 1)
  assert.equal(store.soilBatch(device, batch).bitmap, '0000000002')
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('C2 snapshot covers timestamp ties, stable pagination during late arrivals, date boundaries and station isolation', t => {
  const s = fixture(t)
  for (const i of [0, 1, 3, 4]) write(s, { ...sample(i), sampled_at: i === 1 ? first : first + 30 * i })
  write(s, { ...sample(2), device_id: 'another' })
  const a = history(s, { limit: 2 })
  assert.deepEqual(a.rows.map(r => r.slot), [4, 3])
  write(s, sample(2))
  const b = history(s, { limit: 2, page: 2, snapshot: a.snapshot })
  assert.equal(b.total, 4)
  assert.deepEqual(b.rows.map(r => r.slot), [1, 0])
  assert.equal(history(s).total, 5)
  assert.equal(history(s, { from: '2026-12-13', to: '2026-12-13T08:01:00' }).total, 2)
  assert.equal(history(s, { from: first + 60, to: first + 120 }).total, 2)
  assert.equal(history(s, { from: '2026-12-14' }).total, 0)
  assert.deepEqual(history(s, { batch }).rows.map(r => r.slot), [0, 1, 2, 3, 4])
  for (const q of [{ page: 0 }, { limit: 101 }, { scope: 'unknown' }, { batch: 'bad' }, { page: '1.5' },
    { from: first, to: first }, { from: '2026-02-29' }, { to: '2026-02-01T24:00' }, { scope: 'unset', to: first },
    { batch, from: first }, { snapshot: 1000 }]) assert.throws(() => history(s, q), { statusCode: 400 })
})

test('C2 observations and regional trends use collection time; unset UTC is preserved separately and a failure does not become zero', t => {
  const s = fixture(t)
  write(s, sample(2))
  write(s, sample(0))
  write(s, { ...sample(1), valid: false, error: 'timeout', temperature_c: null, moisture_pct: null, ec_us_cm: null, ph: null })
  write(s, { ...sample(3), sampled_at: 0, time_valid: false })
  const unseen = history(s, { scope: 'unset' }).rows
  assert.equal(unseen.length, 1)
  assert.equal(unseen[0].uptime_ms, 93000)
  assert.equal(unseen[0].observed_at, null)
  assert.equal(unseen[0].time_valid, 0)
  assert.equal(history(s, { batch }).total, 4)
  assert.equal(history(s, { batch }).batch.unset, 1)
  assert.deepEqual(latestObservations(s, device, 10).map(r => r.slot), [2, 1, 0])
  const trend = regionTrend(s, [device], '24h', (first + 3 * 3600) * 1000)
  assert.equal(trend.buckets.at(-3).count, 2)
  assert.equal(trend.buckets.at(-3).temperature_c, 11)
  assert.equal(trend.buckets.at(-3).moisture_pct, 0)
  assert.equal(trend.buckets.at(-1).count, 0)
})

test('C2 week: 20160 observations, 504 batches, first/last pages, indexed age ranges', t => {
  const s = fixture(t)
  // Seed the same schema through the legacy SQL writer plus the S1 side index.
  // Actual ingestion, including the transaction boundary, is exercised in soil.test.js.
  const head = s.db.prepare('INSERT INTO soil_batches(device_id,batch,total,first_received_at) VALUES(?,?,40,?)')
  const insert = s.db.prepare(`INSERT INTO readings(device_id,boot_id,seq,valid,received_at,ph) VALUES(?,'12345678',?,1,?,7)`)
  const update = s.db.prepare('UPDATE soil_index SET batch=?,slot=?,observed_at=? WHERE reading_id=?')
  s.db.exec('BEGIN')
  for (let i = 0; i < 20160; i++) {
    const key = Math.floor(i / 40).toString(16).padStart(16, '0')
    const at = (first + i * 30) * 1000
    if (i % 40 === 0) head.run(device, key, at + 1200000)
    const r = insert.run(device, i + 1, at + 1200000)
    update.run(key, i % 40, at, r.lastInsertRowid)
  }
  s.db.exec('COMMIT; PRAGMA query_only=ON')
  const q = { from: first, to: first + 7 * 86400 }
  const a = history(s, q)
  assert.equal(a.total, 20160)
  assert.equal(a.pages, 504)
  assert.equal(a.rows[0].seq, 20160)
  assert.equal(history(s, { ...q, snapshot: a.snapshot, page: 504 }).rows.at(-1).seq, 1)
  const last = stationBatches(s, device, params({ bp: 51 }))
  assert.equal(last.pages, 51)
  assert.equal(last.rows.length, 4)
  assert.equal(last.rows.at(-1).bitmap, 'ffffffffff')
  const trend = regionTrend(s, [device], '7d', (first + 7 * 86400) * 1000)
  assert.deepEqual(trend.buckets.map(row => row.count), Array(7).fill(2880))
})

test('C2 authenticated history, detail, batch faults, gap rendering, timeline labels and empty batch', async t => {
  const s = new Store(':memory:')
  const endpoint = { host: '127.0.0.1', port: 0 }
  const config = { mqtt: endpoint, web: { ...endpoint, users: [{ username: 'reader', passwordHash: hashPassword('test-only') }] },
    devices: [], observers: [] }
  const log = () => {}
  const broker = await startBroker({ config, store: s, log })
  const web = await startWeb({ config, store: s, broker, log })
  t.after(async () => { await web.close(); await broker.close(); s.close() })
  broker.stations.create({ id: 'history', name: '合成站 A', region: '示范区', note: '' })
  broker.stations.create({ id: 'empty', name: '合成站 B', region: '示范区', note: '' })
  const url = 'http://127.0.0.1:' + web.port
  const get = path => fetch(url + path, { headers: { Authorization: 'Basic ' + Buffer.from('reader:test-only').toString('base64') } })
  for (let i = 0; i < 40; ++i) if (i !== 7 && i !== 39) write(s, sample(i))
  const page = `/history?device=${device}`
  const html = await (await get(page + '&batch=' + batch)).text()
  assert.match(html, /缺第 8、40 条/)
  assert.match(html, /95% · 38 条达标/)
  assert.match(html, /质量达标/)
  assert.match(html, /class="trendline" d="M[^"]+M/)
  assert.doesNotMatch(html, /<script|NaN|undefined/)
  assert.match(await (await get('/station?id=' + device)).text(), /历史与批次/)
  for (const path of [page, '/api/history?device=' + device, '/api/batches?device=' + device]) {
    assert.equal((await fetch(url + path)).status, 401)
    assert.equal((await get(path + '&device=ws_dev_empty')).status, 400)
  }
  assert.equal((await get('/api/history?device=ws_dev_empty&batch=' + batch)).status, 404)
  assert.equal((await get(page + '&from=bad')).status, 400)
  const emptyBatch = 'abcd123400000002'
  write(s, { v: 1, type: 'soil_end', batch: emptyBatch, device_id: device, total: 2 })
  assert.match(await (await get(page + '&batch=' + emptyBatch)).text(), /缺第 1、2 条/)
  write(s, { ...sample(7), sampled_at: 0, time_valid: false })
  write(s, { ...sample(39), valid: false, error: 'CRC <A>', temperature_c: null, moisture_pct: null, ec_us_cm: null, ph: null })
  assert.match(await (await get(page + '&scope=unset')).text(), /未校时 · 开机后 213000 ms/)
  assert.match(await (await get(page + '&batch=' + batch)).text(), /CRC &lt;A&gt;/)
})

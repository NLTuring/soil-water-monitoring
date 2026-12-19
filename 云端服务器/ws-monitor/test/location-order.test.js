// Real SQLite and server-side renderers, no HTTP listener or MQTT client.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../lib/store.js'
import { locationHistory } from '../lib/history.js'
import { dashboardHandler } from '../lib/web-router.js'
import { locationSummary, sampleSummary } from '../lib/web.js'
import { hashPassword } from '../lib/auth.js'

const site = 'ws_dev_order', at = Date.UTC(2026, 11, 16, 1, 30)
const fix = (event_id, utc, lat_e6 = 1234567) => ({ type: 'location', event_id, status: 'fix', utc,
  lat_e6, lon_e6: 102300000, hdop_x100: 120, sats_used: 8 })
const recent = fix('000001cd-1', '20261216011009')
const older = fix('000001ce-1', '20261216010009', 1230000)
const failed = { type: 'location', event_id: '00000200-1', status: 'no_fix', reason: 'timeout' }
const sample = (event, index) => ({ ...event, type: 'location_sample', index, elapsed_s: index * 10 })
const record = (s, body, receivedAt = at, deviceId = site, g2 = true) => s.record({ deviceId, receivedAt,
  direction: 'up', clientId: 'demo', topic: 'demo/up', qos: 1, dup: false, g2,
  payload: JSON.stringify({ v: 1, device_id: deviceId, ...body }) })
function memory (t) {
  const store = new Store(':memory:')
  t.after(() => store.close())
  return store
}
const history = (s, params = '') => locationHistory(s, site, new URLSearchParams(params))

test('first late fix is receipted, lastFix follows observation UTC, latest follows new final commits', t => {
  const s = memory(t)
  for (const [i, event] of [recent, older, recent].entries()) {
    assert.deepEqual(record(s, event, at + i * 60000), { kind: i === 2 ? 'location_duplicate' : 'location', eventId: event.event_id })
    const { latest, lastFix } = s.latestLocation(site)
    assert.equal(latest.event_id, i ? older.event_id : recent.event_id)
    assert.equal(lastFix.utc, recent.utc); assert.equal(lastFix.received_at, at)
  }
  assert.equal(record(s, { ...older, utc: '20261216012000' }), 'location_conflict')
  assert.equal(s.latestLocation(site).latest.utc, older.utc)
  assert.equal(s.counts(site).messages, 4); assert.equal(history(s).total, 2)
  const newest = fix('00000001-1', '20261216012000')
  record(s, newest, at - 1000)
  assert.equal(s.latestLocation(site).lastFix.event_id, newest.event_id)
  record(s, older, at, 'other')
  assert.equal(s.latestLocation('other').lastFix.utc, older.utc)
  assert.equal(history(s).total, 3)
})

test('two G2.1 tasks, 26 originals and 26 replays keep exact receipt inputs and 24 unique samples', t => {
  const s = memory(t)
  for (const event of [recent, older]) {
    for (const frame of [...Array.from({ length: 12 }, (_, i) => sample(event, i + 1)), event]) {
      const reply = { eventId: event.event_id, ...(frame.index && { index: frame.index }) }
      assert.deepEqual(record(s, frame), { kind: frame.type, ...reply })
      assert.deepEqual(record(s, frame, at + 100), { kind: frame.type + '_duplicate', ...reply })
    }
  }
  assert.equal(s.counts(site).messages, 52)
  assert.deepEqual(history(s).rows.map(r => [r.event_id, r.samples]), [[older.event_id, 12], [recent.event_id, 12]])
  assert.equal(s.latestLocation(site).lastFix.utc, recent.utc)
  assert.equal(s.latestLocationTask(site).final.utc, older.utc)
  assert.equal(record(s, { ...sample(older, 1), lon_e6: 1 }), 'location_sample_conflict')
  assert.equal(record(s, { ...older, local_id: 456 }), 'raw')
})

test('samples and incomplete tasks keep their own order, no_fix does not erase the point', t => {
  const s = memory(t)
  record(s, sample(older, 1)); assert.equal(s.latestLocation(site), null)
  record(s, recent); record(s, older); record(s, sample(older, 2))
  assert.equal(s.latestLocationTask(site).event_id, recent.event_id)
  assert.equal(s.latestLocation(site).latest.event_id, older.event_id)
  record(s, failed); assert.equal(s.latestLocation(site).latest.reason, 'timeout')
  record(s, sample(fix('00000201-1', '20261216012509'), 1))
  assert.equal(s.latestLocationTask(site).final, null)
  assert.equal(s.latestLocation(site).lastFix.event_id, recent.event_id)
  assert.equal(history(s).rows[0].status, null)
  assert.equal(record(s, recent, at, 'disabled', false), 'raw')
  assert.equal(s.latestLocation('disabled'), null)
})

test('equal UTC keeps first committed final even if task order differs, invalid times stay raw', t => {
  const s = memory(t)
  const tied = { ...older, utc: recent.utc }
  record(s, sample(tied, 1)); record(s, recent); record(s, tied, at - 1)
  assert.equal(s.latestLocation(site).lastFix.event_id, recent.event_id)
  assert.match(locationSummary(s.latestLocation(site)), /同秒定位/)
  for (const utc of [0, null, '00000000000000', '20260229012000', '20261216240000', '20261216010060']) {
    assert.equal(record(s, fix('00000005-1', utc)), 'raw')
  }
  assert.equal(record(s, { ...failed, utc: 0 }), 'raw')
  assert.equal(history(s).total, 2)
})

test('future UTC over 60 seconds stays historical even on later replay and cannot pin the map', t => {
  const s = memory(t)
  const future = fix('00000001-1', '20261216013101')
  assert.equal(record(s, future).kind, 'location')
  assert.equal(s.latestLocation(site).lastFix, null)
  assert.equal(history(s).rows[0].eligible, false)
  assert.match(locationSummary(s.latestLocation(site)), /待核对/)
  record(s, recent); assert.equal(record(s, future, at + 600000).kind, 'location_duplicate')
  assert.equal(s.latestLocation(site).lastFix.event_id, recent.event_id)
  const edge = fix('00000002-1', '20261216013100')
  record(s, edge); assert.equal(s.latestLocation(site).lastFix.event_id, edge.event_id)
})

test('failed commit rolls back event, first-seen order, raw message and both status pointers', t => {
  const s = memory(t)
  record(s, older)
  const before = s.latestLocation(site)
  s.db.exec(`CREATE TABLE parent (x INTEGER PRIMARY KEY);
    CREATE TABLE child (x INTEGER REFERENCES parent DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER fail_at_commit AFTER UPDATE ON location_status BEGIN INSERT INTO child VALUES(1); END`)
  assert.throws(() => record(s, recent), /FOREIGN KEY/)
  assert.deepEqual(s.latestLocation(site), before); assert.equal(history(s).total, 1)
  assert.equal(s.counts(site).messages, 1)
  s.db.exec('DROP TRIGGER fail_at_commit')
  assert.equal(record(s, recent).kind, 'location')
})

test('reopen old G2 and G2.1 copies, correct stale pointers without rewriting events, samples or messages', t => {
  const dir = mkdtempSync(join(tmpdir(), 'ws-order-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  for (const preSample of [true, false]) {
    const path = join(dir, preSample ? 'g2.db' : 'g21.db')
    let s = new Store(path)
    try {
      if (!preSample) record(s, sample(older, 1))
      record(s, recent); record(s, older); record(s, failed)
      record(s, fix('00000300-1', '20261216011009', 1111111))
      if (preSample) s.db.exec('DROP TABLE location_samples; DROP TABLE location_tasks')
      s.db.exec(`DROP INDEX location_fix_time; UPDATE location_status SET last_fix_event_id='000001ce-1'`)
      const preserved = () => ['messages', 'location_events', ...(!preSample ? ['location_samples', 'location_tasks'] : [])]
        .map(table => s.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all())
      const rows = preserved()
      for (let pass = 0; pass < 2; ++pass) {
        s.close(); s = new Store(path)
        assert.deepEqual(preserved(), rows)
        assert.equal(s.latestLocation(site).lastFix.event_id, recent.event_id)
        assert.equal(s.latestLocation(site).latest.event_id, '00000300-1')
        assert.equal(history(s).total, 4)
        assert.equal(s.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
        assert.deepEqual(s.db.prepare('PRAGMA foreign_key_check').all(), [])
      }
    } finally { s.close() }
  }
})

function dashboard (store, map = {}) {
  const stations = [{ id: site, name: '虚构站', clientId: 'demo' }, { id: 'disabled', g2: false }]
  const broker = { stations: { list: () => stations }, aedes: { clients: {} } }
  const config = { web: { users: [{ username: 'demo', passwordHash: hashPassword('fixture') }] }, map }
  const handle = dashboardHandler({ config, store, broker, locationSummary, sampleSummary, log: assert.fail })
  return async (url, status = 200, auth = true) => {
    const req = { method: 'GET', url, headers: { authorization: auth ? 'Basic ' + Buffer.from('demo:fixture').toString('base64') : '' } }
    const res = { setHeader () {}, writeHead (code) { this.code = code; return this }, end (body) { this.body = body } }
    await handle(req, res)
    assert.equal(res.code, status, url)
    return res.body
  }
}

test('in-process dashboard separates final, task and map in both map modes without requesting tiles', async t => {
  const s = memory(t), get = dashboard(s)
  record(s, recent); record(s, older); record(s, sample(fix('00000201-1', '20261216012509'), 1))
  const detail = await get('/station?id=' + site)
  for (const text of ['较早观测补传', '当前地图点', '历史有效点', '等待终态', '定位历史', recent.utc, older.utc]) assert.ok(detail.includes(text), text)
  assert.match(await get('/'), /最近入库的定位终态.*000001ce-1.*最近有效定位.*000001cd-1.*任务 00000201-1/s)
  assert.equal(JSON.parse(await get('/api/location-task?device=' + site)).event_id, '00000201-1')
  const offline = await get('/map')
  assert.match(offline, /1\.234567°/); assert.doesNotMatch(offline, /1\.230000°|20261216010009/)
  const online = await dashboard(s, { tiandituKey: 'a'.repeat(32) })('/map')
  const data = JSON.parse(online.match(/id="tdt-map-data">([^<]+)</)[1])
  assert.deepEqual(data.stations.map(p => p.lat), [1.234567]); assert.ok(data.stations[0].lines.join(' ').includes(recent.utc))
  await get('/station?id=' + site, 401, false); await get('/station?id=absent', 404)
  assert.doesNotMatch(await get('/station?id=disabled'), /当前地图点|定位历史/)
})

test('station history pins first-seen tasks across pages but reflects late final details', async t => {
  const s = memory(t), get = dashboard(s)
  record(s, sample(older, 1))
  for (let i = 1; i <= 10; ++i) record(s, { ...failed, event_id: i.toString(16).padStart(8, '0') + '-1' })
  const { snapshot, rows } = history(s)
  assert.equal(rows.length, 10); assert.match(await get('/station?id=' + site), /gpsPage=2&amp;gpsSnapshot=11#locations/)
  record(s, recent); record(s, older); record(s, older, at, 'another')
  const query = `gpsPage=2&gpsSnapshot=${snapshot}`
  assert.deepEqual(history(s, query).rows.map(r => [r.event_id, r.utc, r.samples]), [[older.event_id, older.utc, 1]])
  assert.equal(history(s).total, 12)
  assert.match(await get(`/station?id=${site}&${query}`), /第 2 \/ 2 页/)
  for (const bad of ['gpsPage=3', 'gpsPage=0', 'gpsPage=1&gpsPage=2', 'gpsSnapshot=500', 'gpsPage=abc']) {
    assert.throws(() => history(s, bad), { statusCode: 400 })
  }
  await get(`/station?id=${site}&gpsPage=3`, 400)
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import mqtt from 'mqtt'
import { Store, parseReport } from '../lib/store.js'
import { startBroker } from '../lib/broker.js'
import { hashPassword } from '../lib/auth.js'
import { startWeb } from '../lib/web.js'

const id = 'ws_dev_demo'
const batch = 'ab12000700000001'
const base = { v: 1, device_id: id }
const cap = { ...base, type: 'soil_cap' }
const end = { ...base, type: 'soil_end', batch, total: 40 }
const start = Date.parse('2026-12-13T08:00:00+08:00') / 1000
const up = 'ws/test/demo/up'
const ack = 'ws/test/demo/ack'
const sample = slot => ({ ...base, boot_id: 'ab120007', seq: slot + 1, batch, total: 40, slot,
  sampled_at: start + slot * 30, uptime_ms: slot * 30000, valid: true,
  temperature_c: slot / 10, moisture_pct: 0, ec_us_cm: 0, ph: 0 })
const packet = (m, extra = {}) => ({ deviceId: id, receivedAt: (start + 7200) * 1000, topic: up,
  clientId: 'ws_air_demo', direction: 'up', qos: 1, dup: false,
  payload: typeof m === 'string' ? m : JSON.stringify(m), ...extra })
function fixture (t) {
  const s = new Store(':memory:')
  t.after(() => s.close())
  return { s, write: (m, extra) => s.record(packet(m, extra)) }
}

test('S1 rejects malformed, duplicate-key, wrong-station and oversized frames without legacy fallback', t => {
  const { s, write } = fixture(t)
  const first = sample(0)
  for (const patch of [{ slot: 40 }, { slot: -1 }, { slot: 0.1 }, { batch: undefined }, { batch: 123 }, { batch: 'bad' },
    { total: 41 }, { total: '40' }, { seq: 0 }, { boot_id: 'abc' }, { sampled_at: start * 1000 },
    { sampled_at: 0, uptime_ms: undefined }, { time_valid: false }, { ph: 14.1 }, { ph: '0' }, { temperature_c: undefined },
    { moisture_pct: 101 }, { ec_us_cm: -1 }, { valid: false, error: 'timeout' }, { extra: 0 }]) {
    const bad = { ...first, ...patch }
    assert.equal(write(bad), 'raw', JSON.stringify(patch))
    assert.equal(parseReport(JSON.stringify(bad)), null)
  }
  for (const m of [first, cap, end]) {
    assert.equal(write(m, { deviceId: 'ws_dev_other' }), 'raw')
    assert.equal(write(m, { g2: false }), 'raw')
    assert.equal(write(m, { direction: 'down' }), 'raw')
    assert.equal(write(JSON.stringify(m).replace('{', '{"v":1,')), 'raw')
    assert.equal(write(JSON.stringify(m).padEnd(321)), 'raw')
  }
  assert.equal(s.soilBatch(id, batch), null)
  assert.equal(s.counts(id).readings, 0)
  assert.equal(write(JSON.stringify(first).padEnd(320)), 'reading')
  assert.equal(write(Object.fromEntries(Object.entries(first).reverse())), 'duplicate')
  assert.equal(s.counts(id).readings, 1)
  assert.equal(write(end).receipt, `S1:${batch}:40:1:1:0000000001`)
})

test('S1 freezes batch size and sample identity, never confirms a conflicting slot; stations stay separate', t => {
  const { s, write } = fixture(t)
  assert.equal(write(end).receipt, `S1:${batch}:40:0:0:0000000000`)
  assert.equal(write(sample(0)), 'reading')
  assert.equal(write({ ...end, total: 39 }), 'soil_conflict')
  assert.equal(write({ ...sample(0), temperature_c: 42 }), 'soil_conflict')
  assert.equal(write(end), 'soil_conflict')
  assert.equal(s.soilBatch(id, batch).conflict, true)
  assert.equal(s.latestReadings(id, 1)[0].temperature_c, 0)
  const otherBatch = 'ab12000700000002'
  assert.equal(write({ ...sample(0), batch: otherBatch }), 'soil_conflict')
  assert.equal(s.soilBatch(id, otherBatch).saved, 0)
  const other = 'ws_dev_other'
  assert.equal(write({ ...sample(0), device_id: other }, { deviceId: other }), 'reading')
  assert.equal(write({ ...end, device_id: other }, { deviceId: other }).receipt, `S1:${batch}:40:1:1:0000000001`)
})

test('S1 40 saved / 37 good is probe failure, not a gap; short batches round up', t => {
  const { s, write } = fixture(t)
  for (let i = 0; i < 40; ++i) {
    const row = sample(i)
    if (i < 3) Object.assign(row, { valid: false, error: 'timeout', temperature_c: null, moisture_pct: null, ec_us_cm: null, ph: null })
    assert.equal(write(row), 'reading')
  }
  assert.equal(write(end).receipt, `S1:${batch}:40:40:37:ffffffffff`)
  const status = s.soilBatch(id, batch)
  assert.equal(status.enough, false)
  assert.deepEqual(status.missing, [])
  assert.equal(status.faults.length, 3)
  const short = 'ab12000700000002'
  write({ ...end, batch: short, total: 19 })
  assert.equal(s.soilBatch(id, short).threshold, 19)
})

test('S1 rolls back raw, reading, index and batch on a storage error; a failed commit returns no receipt', t => {
  const { s, write } = fixture(t)
  s.db.exec(`CREATE TRIGGER fail_slot BEFORE UPDATE ON soil_index BEGIN SELECT RAISE(ABORT,'index full'); END`)
  assert.throws(() => write(sample(0)), /index full/)
  assert.deepEqual(s.counts(id), { messages: 0, readings: 0 })
  assert.equal(s.soilBatch(id, batch), null)
  s.db.exec(`DROP TRIGGER fail_slot;
    CREATE TABLE bad_write (ref INTEGER REFERENCES readings(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER fail_commit AFTER INSERT ON messages BEGIN INSERT INTO bad_write VALUES(-1); END`)
  assert.throws(() => write(end), /FOREIGN KEY/)
  assert.equal(s.db.isTransaction, false)
  assert.equal(s.soilBatch(id, batch), null)
  assert.equal(s.counts(id).messages, 0)
  s.db.exec('DROP TRIGGER fail_commit')
  assert.equal(write(end).receipt, `S1:${batch}:40:0:0:0000000000`)
})

test('S1 real MQTT / file SQLite: 37 -> 38, disconnect, restart, requery, next window, refill slots 7/39 -> 40', { timeout: 20000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'ws-s1-'))
  const path = join(dir, 'demo.db')
  const endpoint = { host: '127.0.0.1', port: 0 }
  const passwordHash = hashPassword('local-fixture')
  const config = { db: path, mqtt: endpoint, web: { ...endpoint, users: [{ username: 'demo', passwordHash, role: 'viewer' }] },
    devices: [{ id, clientId: 'ws_air_demo', username: id, passwordHash, up, down: 'ws/test/demo/down' }], observers: [] }
  let store, broker, client, web
  const log = () => {}
  const receipts = []
  const open = async () => {
    store = new Store(path)
    broker = await startBroker({ config, store, log })
    client = await mqtt.connectAsync('mqtt://127.0.0.1:' + broker.port, { clientId: 'ws_air_demo', username: id,
      password: 'local-fixture', protocolVersion: 4, reconnectPeriod: 0 })
    client.on('message', (topic, text) => receipts.push(text.toString()))
    await client.subscribeAsync(ack, { qos: 1 })
  }
  const close = async () => {
    if (client) await client.endAsync(true)
    if (web) await web.close()
    if (broker) await broker.close()
    if (store) store.close()
    client = web = broker = store = null
  }
  t.after(async () => { await close(); rmSync(dir, { recursive: true, force: true }) })
  const send = row => client.publishAsync(up, JSON.stringify(row), { qos: 1 })
  const query = async (row, expected) => {
    const waiting = once(client, 'message', { signal: AbortSignal.timeout(3000) })
    const [[topic, payload, packet]] = await Promise.all([waiting, send(row)])
    assert.equal(topic, ack)
    assert.equal(packet.retain, false)
    assert.equal(packet.qos, 1)
    assert.ok(payload.length < 64)
    assert.equal(payload.toString(), expected)
  }
  await open()
  await query(cap, `S1_CAP:${id}:40:320`)
  for (let slot = 0; slot < 40; slot++) if (![0, 7, 39].includes(slot)) await send(sample(slot))
  await send(sample(1))
  await query(end, `S1:${batch}:40:37:37:7fffffff7e`)
  await send(sample(0))
  await query(end, `S1:${batch}:40:38:38:7fffffff7f`)
  assert.deepEqual(store.soilBatch(id, batch).missing, [7, 39])
  assert.equal(store.soilBatch(id, batch).enough, true)
  await close()
  await open()
  await query(end, `S1:${batch}:40:38:38:7fffffff7f`)
  const next = { ...sample(0), batch: 'ab12000700000002', sampled_at: start + 1200, seq: 41 }
  await send(next)
  for (const slot of [39, 7, 7]) await send(sample(slot))
  await query(end, `S1:${batch}:40:40:40:ffffffffff`)
  assert.equal(receipts.length, 5)
  assert.equal(store.counts(id).readings, 41)
  assert.equal(store.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  assert.deepEqual(store.db.prepare('PRAGMA foreign_key_check').all(), [])
  web = await startWeb({ config, store, broker, log })
  const get = path => fetch('http://127.0.0.1:' + web.port + path, {
    headers: { Authorization: 'Basic ' + Buffer.from('demo:local-fixture').toString('base64') }
  })
  const legacy = await get('/api/readings?device=' + id)
  assert.equal(legacy.status, 200)
  assert.equal((await legacy.json()).length, 41)
  const interval = `device=${id}&from=2026-12-13T08:00&to=2026-12-13T08:20`
  const history = await get('/api/history?' + interval)
  assert.equal(history.status, 200)
  const { total, rows } = await history.json()
  assert.equal(total, 40)
  assert.equal(rows.length, 40)
  const page = await get('/history?' + interval)
  assert.equal(page.status, 200)
  const html = await page.text()
  const records = html.split('id="records"')[1].split('id="batches"')[0]
  const rendered = [...records.matchAll(/<tr><td>(.*?)<\/td><\/tr>/g)].map(match => match[1].split('</td><td>'))
  assert.equal(rendered.length, 40)
  const dbRows = store.db.prepare(`SELECT * FROM soil_history WHERE device_id=? AND batch=? ORDER BY slot DESC`).all(id, batch)
  const fixed = n => String(n).padStart(2, '0')
  for (const [index, row] of rows.entries()) {
    const slot = 39 - index
    const original = sample(slot)
    assert.deepEqual(row, { ...dbRows[index] })
    for (const key of ['batch', 'slot', 'seq', 'boot_id', 'sampled_at', 'uptime_ms', 'temperature_c', 'moisture_pct', 'ec_us_cm', 'ph']) {
      assert.equal(row[key], original[key], `slot=${slot}, ${key}`)
    }
    assert.equal(row.observed_at, original.sampled_at * 1000)
    assert.equal(rendered[index][0], `2026/12/13 08:${fixed(Math.floor(slot / 2))}:${slot % 2 ? '30' : '00'}`)
    assert.deepEqual(rendered[index].slice(5, 9), [String(slot / 10), '0', '0', '0'])
  }
  const latest = await (await get('/')).text()
  assert.ok(latest.includes('<small>2026/12/13 08:20:00</small>'))
  assert.ok(!latest.includes('<small>2026/12/13 08:03:30</small>'))
  const status = await (await get(`/api/batches?device=${id}&batch=${batch}`)).json()
  assert.equal(status.rows[0].bitmap, 'ffffffffff')
  assert.deepEqual(status.rows[0].missing, [])
})

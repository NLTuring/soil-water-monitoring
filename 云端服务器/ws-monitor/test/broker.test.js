import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import { mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import mqtt from 'mqtt'
import { hashPassword } from '../lib/auth.js'
import { validateConfig } from '../lib/config.js'
import { Store, parseReport } from '../lib/store.js'
import { startBroker } from '../lib/broker.js'
import { startWeb } from '../lib/web.js'

const UP = 'ws/test/n9ood8/up'
const DOWN = 'ws/test/n9ood8/down'
const REPORT = '{"v":1,"device_id":"ws_dev_n9ood8","boot_id":"0090ae46","seq":115,"uptime_ms":1254411,"reset":"PIN","valid":true,"sample":626,"sample_age_ms":1357,"temperature_c":19.2,"moisture_pct":0.0,"ec_us_cm":0,"ph":9.0}'

let store, broker, web, url, logs
const config = validateConfig({
  mqtt: { host: '127.0.0.1', port: 0 },
  web: { host: '127.0.0.1', port: 0, users: [{ username: 'admin', passwordHash: hashPassword('webpw') }] },
  db: ':memory:',
  limits: { maxConnectionsPerIp: 6, authFailuresPerIp: 100, publishesPerMinute: 20 },
  devices: [{ id: 'ws_dev_n9ood8', username: 'ws_dev_n9ood8', clientId: 'ws_air_n9ood8', up: UP, down: DOWN, passwordHash: hashPassword('devpw') },
    { id: 'ws_dev_other', username: 'ws_dev_other', clientId: 'ws_air_other', up: 'ws/test/other/up', down: 'ws/test/other/down', passwordHash: hashPassword('otherpw') }],
  observers: [{ username: 'ws_pc', clientIdPrefix: 'ws_pc_', devices: ['ws_dev_n9ood8'], passwordHash: hashPassword('pcpw') }]
})

before(async () => {
  logs = []
  store = new Store(':memory:')
  broker = await startBroker({ config, store, log: (l) => logs.push(l) })
  web = await startWeb({ config, store, broker, log: (l) => logs.push(l) })
  url = `mqtt://127.0.0.1:${broker.port}`
})

after(async () => {
  await web.close()
  await broker.close()
  store.close()
})

function connect (clientId, username, password, at = url) {
  return new Promise((resolve, reject) => {
    const c = mqtt.connect(at, { clientId, username, password, protocolVersion: 4, reconnectPeriod: 0, connectTimeout: 3000, clean: true })
    c.once('connect', () => resolve(c))
    c.once('error', (err) => { c.end(true); reject(err) })
  })
}

const device = () => connect('ws_air_n9ood8', 'ws_dev_n9ood8', 'devpw')
const pc = () => connect('ws_pc_test_' + Math.random().toString(16).slice(2, 8), 'ws_pc', 'pcpw')

function nextMessage (client, ms = 2000) {
  return new Promise((resolve, reject) => {
    const got = (topic, payload, packet) => { clearTimeout(t); resolve({ topic, payload: payload.toString(), qos: packet.qos, retain: packet.retain }) }
    const t = setTimeout(() => { client.off('message', got); reject(new Error('no message')) }, ms)
    client.once('message', got)
  })
}

function closed (client, ms = 2000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('still connected')), ms)
    client.once('close', () => { clearTimeout(t); resolve() })
  })
}

test('report from the device reaches the PC and is stored before PUBACK', async () => {
  const p = await pc()
  const granted = await p.subscribeAsync(UP, { qos: 1 })
  assert.equal(granted[0].qos, 1)
  const d = await device()
  const got = nextMessage(p)
  await d.publishAsync(UP, REPORT, { qos: 1 })
  // PUBACK received: the row must already exist.
  const rows = store.latestReadings('ws_dev_n9ood8', 5)
  assert.equal(rows[0].seq, 115)
  assert.equal(rows[0].temperature_c, 19.2)
  assert.equal((await got).payload, REPORT)
  d.end(true); p.end(true)
})

test('retry with same boot_id and seq is stored raw but not as a second reading', async () => {
  const before = store.counts('ws_dev_n9ood8')
  const d = await device()
  await d.publishAsync(UP, REPORT, { qos: 1 })
  const after = store.counts('ws_dev_n9ood8')
  assert.equal(after.messages, before.messages + 1)
  assert.equal(after.readings, before.readings)
  d.end(true)
})

test('downlink from the PC reaches the device', async () => {
  const d = await device()
  await d.subscribeAsync(DOWN, { qos: 1 })
  const p = await pc()
  const got = nextMessage(d)
  await p.publishAsync(DOWN, 'ping_seq_1', { qos: 1 })
  assert.equal((await got).payload, 'ping_seq_1')
  const last = store.latestMessages('ws_dev_n9ood8', 1)[0]
  assert.equal(last.direction, 'down')
  d.end(true); p.end(true)
})

test('wrong password, unknown user and foreign client id are refused', async () => {
  await assert.rejects(connect('ws_air_n9ood8', 'ws_dev_n9ood8', 'nope'), /Bad username or password|Not authorized/)
  await assert.rejects(connect('x1', 'root', 'luat123456'), /Bad username or password|Not authorized/)
  await assert.rejects(connect('ws_air_other', 'ws_dev_n9ood8', 'devpw'), /Bad username or password|Not authorized/)
})

test('device cannot read other topics or wildcards; SUBACK reports 128', async () => {
  const d = await device()
  for (const t of ['#', 'ws/#', UP, 'ws/test/other/up', '$SYS/#']) {
    await assert.rejects(d.subscribeAsync(t, { qos: 1 }), /Subscribe error/, t)
  }
  assert.ok(d.connected)
  d.end(true)
})

test('publishing to a topic outside the account closes the connection', async () => {
  const d = await device()
  const gone = closed(d)
  d.publish('ws/test/other/up', 'x', { qos: 0 })
  await gone
  const p = await pc()
  const gone2 = closed(p)
  p.publish(UP, 'forged', { qos: 0 })
  await gone2
})

test('observer cannot touch a device it does not list', async () => {
  const p = await pc()
  await assert.rejects(p.subscribeAsync('ws/test/other/up', { qos: 1 }), /Subscribe error/)
  await assert.rejects(p.subscribeAsync('ws/test/+/up', { qos: 1 }), /Subscribe error/)
  p.end(true)
})

test('retained flag is dropped', async () => {
  const d = await device()
  await d.publishAsync(UP, 'r1', { qos: 1, retain: true })
  d.end(true)
  const p = await pc()
  await p.subscribeAsync(UP, { qos: 1 })
  await assert.rejects(nextMessage(p, 500), /no message/)
  p.end(true)
})

test('oversized packet header drops the connection before buffering', async () => {
  const sock = net.connect(broker.port, '127.0.0.1')
  await new Promise((r) => sock.once('connect', r))
  const gone = new Promise((r) => sock.once('close', r))
  // CONNECT with remaining length 268435455 (0xFF 0xFF 0xFF 0x7F).
  sock.write(Buffer.from([0x10, 0xff, 0xff, 0xff, 0x7f]))
  await gone
  assert.ok(logs.some((l) => l.includes('exceeds')))
})

test('connection limit per IP refuses extra sockets', async () => {
  const socks = []
  for (let i = 0; i < 6; i++) {
    const s = net.connect(broker.port, '127.0.0.1')
    await new Promise((r) => s.once('connect', r))
    s.on('error', () => {})
    socks.push(s)
  }
  const extra = net.connect(broker.port, '127.0.0.1')
  extra.on('error', () => {})
  await new Promise((r) => extra.once('close', r))
  for (const s of socks) s.destroy()
  await new Promise((r) => setTimeout(r, 100))
  const d = await device()
  d.end(true)
})

test('publish rate limit closes a flooding client', async () => {
  const d = await device()
  const gone = closed(d, 4000)
  for (let i = 0; i < 25; i++) d.publish(UP, `flood_${i}`, { qos: 0 })
  await gone
})

test('repeated failed logins ban the IP, even for the right password', async () => {
  const own = []
  const s = new Store(':memory:')
  const b = await startBroker({ config: { ...config, limits: { authFailuresPerIp: 3 } }, store: s, log: (l) => own.push(l) })
  const at = (pw) => new Promise((resolve, reject) => {
    const c = mqtt.connect(`mqtt://127.0.0.1:${b.port}`, { clientId: 'ws_air_n9ood8', username: 'ws_dev_n9ood8', password: pw, reconnectPeriod: 0, connectTimeout: 2000 })
    c.once('connect', () => { c.end(true); resolve() })
    c.once('error', (err) => { c.end(true); reject(err) })
    c.once('close', () => reject(new Error('closed')))
  })
  await at('devpw')
  for (let i = 0; i < 3; i++) await assert.rejects(at('bad'))
  await assert.rejects(at('devpw'))
  assert.ok(own.some((l) => l.includes('banned')))
  await b.close()
  s.close()
})

test('web page needs login and shows readings', async () => {
  const base = `http://127.0.0.1:${web.port}`
  assert.equal((await fetch(base + '/')).status, 401)
  const bad = await fetch(base + '/', { headers: { Authorization: 'Basic ' + Buffer.from('admin:x').toString('base64') } })
  assert.equal(bad.status, 401)
  const auth = { Authorization: 'Basic ' + Buffer.from('admin:webpw').toString('base64') }
  const ok = await fetch(base + '/', { headers: auth })
  assert.equal(ok.status, 200)
  assert.match(await ok.text(), /ws_dev_n9ood8/)
  const api = await fetch(base + '/api/readings?device=ws_dev_n9ood8&limit=5', { headers: auth })
  assert.equal((await api.json())[0].seq, 115)
  assert.equal((await fetch(base + '/api/readings?device=nope', { headers: auth })).status, 404)
})

test('parseReport ignores pong, hello text and malformed JSON', () => {
  assert.equal(parseReport('hello_seq_1'), null)
  assert.equal(parseReport('{"v":1,"type":"pong","boot_id":"a","seq":1,"valid":true}'), null)
  assert.equal(parseReport('{"v":1,"boot_id":"a","seq":"1","valid":true}'), null)
  assert.equal(parseReport('{"v":1,"boot_id":"a","seq":3,"valid":false,"error":"timeout","temperature_c":null}').valid, 0)
})

test('config rejects the owner ports', () => {
  assert.throws(() => validateConfig({ ...config, web: { ...config.web, port: 3000 } }), /owner/)
})

const ID = config.devices[0].id
const ACK = UP.replace(/\/up$/, '/ack')
const FIX = { v: 1, type: 'location', device_id: ID, event_id: '00abcde1-1', status: 'fix',
  utc: '20240229123059', lat_e6: -33456789, lon_e6: 119012345, hdop_x100: 137, sats_used: 6 }
const NO_FIX = { v: 1, type: 'location', device_id: ID, event_id: '00abcde2-1', status: 'no_fix', reason: 'timeout' }
const receipt = (event) => ({ topic: ACK, payload: `saved:${ID}:${event.event_id}`, qos: 1, retain: false })
const record = (s, event) => s.record({ receivedAt: Date.now(), deviceId: ID, direction: 'up', clientId: config.devices[0].clientId,
  topic: UP, qos: 1, dup: false, payload: typeof event === 'string' ? event : JSON.stringify(event) })

test('G2 only accepts the two strict schemas, including real UTC and bounded integers', () => {
  const s = new Store(':memory:')
  try {
    const invalid = [{ v: '1' }, { device_id: 'unknown' }, { event_id: 123 }, { event_id: 'ABCDEF12-1' },
      { event_id: '0abcde1-1' }, { event_id: '00abcde1-2' }, { event_id: FIX.event_id + '\n' }, { status: 'unknown' },
      { utc: '20230229123059' }, { utc: '20241131123059' }, { utc: '20240229240000' }, { utc: 20240229123059 },
      { lat_e6: null }, { lon_e6: undefined }, { lat_e6: 90000001 }, { lon_e6: -180000001 }, { lat_e6: -2.5 },
      { hdop_x100: 0 }, { hdop_x100: 9991 }, { sats_used: 3 }, { sats_used: 100 }, { sats_used: '6' },
      { reason: 'timeout' }, { extra: true }].map(fields => ({ ...FIX, ...fields }))
    invalid.push({ ...NO_FIX, reason: 'other' }, { ...NO_FIX, lat_e6: 0 }, { ...NO_FIX, utc: FIX.utc }, { ...NO_FIX, reason: undefined })
    invalid.push('{"device_id":"other",' + JSON.stringify(FIX).slice(1))
    for (const event of invalid) assert.equal(record(s, event), 'raw', JSON.stringify(event))
    assert.equal(s.latestLocation(ID), null)
    assert.deepEqual(s.counts(ID), { messages: invalid.length, readings: 0 })
    assert.equal(record(s, { ...NO_FIX, reason: 'gnss_error' }).kind, 'location')
    assert.equal(s.latestLocation(ID).lastFix, null)
    assert.equal(record(s, { ...FIX, hdop_x100: 9990, sats_used: 4, lat_e6: -90000000, lon_e6: 180000000 }).kind, 'location')
  } finally { s.close() }
})

test('G2 config rejects ambiguous station IDs and collisions in the derived ACL', () => {
  const [a, b] = config.devices
  for (const changed of [{ ...b, down: ACK }, { ...b, id: ID }, { ...b, up: 'ws/other/uplink' }, { ...b, g2: 'false' }]) {
    assert.throws(() => validateConfig({ ...config, devices: [a, changed] }), /config:/)
  }
})

test('G2 disabled station keeps its old uplink without a location receipt or status', async () => {
  const station = { ...config.devices[0], g2: false }
  const s = new Store(':memory:')
  const b = await startBroker({ config: { ...config, devices: [station] }, store: s, log: () => {} })
  try {
    const d = await connect(station.clientId, station.username, 'devpw', `mqtt://127.0.0.1:${b.port}`)
    try {
      await assert.rejects(d.subscribeAsync(ACK, { qos: 1 }), /Subscribe error/)
      await d.publishAsync(UP, JSON.stringify(FIX), { qos: 1 })
      await d.publishAsync(UP, JSON.stringify(sample(1)), { qos: 1 })
      await d.publishAsync(UP, REPORT, { qos: 1 })
      assert.equal(s.latestLocation(ID), null)
      assert.equal(s.latestLocationTask(ID), null)
      assert.deepEqual(s.counts(ID), { messages: 3, readings: 1 })
    } finally { await d.endAsync(true) }
  } finally { await b.close(); s.close() }
})

test('only the station subscribes to its receipt; no client can publish there', async () => {
  for (const [make, allowed] of [[device, true], [pc, false], [() => connect('ws_air_other', 'ws_dev_other', 'otherpw'), false]]) {
    const c = await make()
    try {
      if (allowed) assert.equal((await c.subscribeAsync(ACK, { qos: 1 }))[0].qos, 1)
      else await assert.rejects(c.subscribeAsync(ACK, { qos: 1 }), /Subscribe error/)
      const gone = closed(c)
      c.publish(ACK, 'not a server receipt', { qos: 0 })
      await gone
    } finally { c.end(true) }
  }
})

test('G2 ack follows commit; no_fix preserves last fix; conflict and ordinary telemetry have no saved receipt', async () => {
  const d = await device()
  try {
    await d.subscribeAsync(ACK, { qos: 1 })
    for (const event of [FIX, NO_FIX]) {
      const got = nextMessage(d)
      await d.publishAsync(UP, JSON.stringify(event), { qos: 1 })
      assert.deepEqual(await got, receipt(event))
    }
    const before = store.latestLocation(ID)
    assert.equal(before.latest.event_id, NO_FIX.event_id)
    assert.equal(before.lastFix.event_id, FIX.event_id)
    const raw = store.counts(ID).messages
    const unexpected = []
    d.on('message', (topic, payload) => unexpected.push(payload.toString()))
    await d.publishAsync(UP, JSON.stringify({ ...FIX, lat_e6: 0 }), { qos: 1 })
    await d.publishAsync(UP, REPORT, { qos: 1 })
    await d.publishAsync(UP, JSON.stringify({ ...FIX, device_id: config.devices[1].id }), { qos: 1 })
    assert.equal(store.counts(ID).messages, raw + 3)
    assert.deepEqual(store.latestLocation(ID), before)
    assert.equal(store.latestLocation(config.devices[1].id), null)
    const ok = await fetch(`http://127.0.0.1:${web.port}/`, { headers: { Authorization: 'Basic ' + Buffer.from('admin:webpw').toString('base64') } })
    const html = await ok.text()
    assert.equal(ok.status, 200)
    assert.deepEqual(unexpected, [])
    for (const text of ['no_fix', 'timeout', FIX.event_id, NO_FIX.event_id, '-33.456789', '119.012345', FIX.utc, '1.37']) assert.ok(html.includes(text), text)
  } finally { d.end(true) }
})

test('a failed station-state commit rolls back raw, event and latest; broker sends no receipt', async () => {
  const d = await device()
  try {
    await d.subscribeAsync(ACK, { qos: 1 })
    const got = []
    d.on('message', (t, payload) => got.push(payload.toString()))
    const before = store.latestLocation(ID), counts = store.counts(ID)
    // Force a deferred constraint failure at COMMIT, after all three writes.
    store.db.exec(`CREATE TABLE g2_test_parent (id INTEGER PRIMARY KEY);
      CREATE TABLE g2_test_child (id INTEGER REFERENCES g2_test_parent DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER g2_test_fail AFTER INSERT ON location_events BEGIN INSERT INTO g2_test_child VALUES (1); END;`)
    const event = { ...FIX, event_id: '00abcde3-1' }
    const gone = closed(d)
    d.publish(UP, JSON.stringify(event), { qos: 1 })
    await gone
    assert.deepEqual(got, [])
    assert.deepEqual(store.counts(ID), counts)
    assert.deepEqual(store.latestLocation(ID), before)
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM location_events WHERE event_id = ?').get(event.event_id).n, 0)
    assert.ok(logs.some(l => l.includes('store error') && l.includes('FOREIGN KEY')))
  } finally {
    store.db.exec('DROP TRIGGER IF EXISTS g2_test_fail; DROP TABLE IF EXISTS g2_test_child; DROP TABLE IF EXISTS g2_test_parent;')
    d.end(true)
  }
})

test('lost receipt recovered after SQLite and broker restart without rolling back a newer status', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ws-g2-'))
  const db = path.join(dir, 'local.db')
  const localConfig = { ...config, db }
  let s, b, d
  async function start () {
    s = new Store(db)
    b = await startBroker({ config: localConfig, store: s, log: () => {} })
    d = await connect(config.devices[0].clientId, config.devices[0].username, 'devpw', `mqtt://127.0.0.1:${b.port}`)
  }
  async function stop () {
    if (d) { await d.endAsync(true); d = null }
    if (b) { await b.close(); b = null }
    if (s) { s.close(); s = null }
  }
  try {
    await start()
    // No subscription yet: the broker commits, but its non-retained receipt is lost.
    const oldSample = sample(2, FIX.event_id)
    await d.publishAsync(UP, JSON.stringify(oldSample), { qos: 1 })
    await d.publishAsync(UP, JSON.stringify(FIX), { qos: 1 })
    await d.publishAsync(UP, JSON.stringify(NO_FIX), { qos: 1 })
    const before = s.latestLocation(ID), task = s.latestLocationTask(ID)
    await stop()
    await start()
    await d.subscribeAsync(ACK, { qos: 1 })
    const got = nextMessage(d)
    const reordered = Object.fromEntries(Object.entries(FIX).reverse())
    await d.publishAsync(UP, JSON.stringify(reordered, null, 1), { qos: 1 })
    assert.deepEqual(await got, receipt(FIX))
    assert.deepEqual(s.latestLocation(ID), before)
    const retry = nextMessage(d)
    await d.publishAsync(UP, JSON.stringify(oldSample), { qos: 1 })
    assert.deepEqual(await retry, sampleReceipt(oldSample))
    assert.deepEqual(s.latestLocationTask(ID), task)
    assert.deepEqual(s.counts(ID), { messages: 5, readings: 0 })
    assert.equal(s.db.prepare('SELECT count(*) AS n FROM location_samples').get().n, 1)
    assert.equal(s.db.prepare('SELECT count(*) AS n FROM location_events').get().n, 2)
  } finally { await stop(); rmSync(dir, { recursive: true, force: true }) }
})

function sample (index, event_id = '12345678-1', fix = true) {
  return { ...(fix ? FIX : { v: 1, device_id: ID, status: 'no_fix' }), type: 'location_sample',
    event_id, index, elapsed_s: index * 10 }
}
const sampleReceipt = s => ({ ...receipt(s), payload: `sample_saved:${s.device_id}:${s.event_id}:${s.index}` })

test('sample schema is strict; invalid uplinks are raw only, not readings or task progress', () => {
  const s = new Store(':memory:')
  try {
    const good = sample(1), missing = sample(1, good.event_id, false)
    const invalid = [{ index: 0, elapsed_s: 0 }, { index: 13, elapsed_s: 130 }, { index: 1.5, elapsed_s: 15 },
      { index: '1' }, { elapsed_s: '10' }, { elapsed_s: 0 }, { elapsed_s: undefined }, { event_id: '12345678-2' },
      { lat_e6: undefined }, { utc: '20260229120000' }, { sats_used: 3 }, { device_id: 'other' }, { status: 'no_fix' },
      { reason: 'timeout' }].map(delta => ({ ...good, ...delta }))
    invalid.push({ ...missing, reason: 'insufficient_samples' }, { ...missing, utc: null }, { ...missing, lon_e6: 0 },
      JSON.stringify(good).replace('"index":1', '"index":0,"index":1'), { ...FIX, index: 1, elapsed_s: 10 })
    for (const m of invalid) assert.equal(record(s, m), 'raw')
    assert.equal(s.latestLocationTask(ID), null)
    assert.equal(s.latestLocation(ID), null)
    assert.deepEqual(s.counts(ID), { readings: 0, messages: invalid.length })
  } finally { s.close() }
})

test('12 samples have separate receipts, task timestamps and counts; insufficient final preserves official point', async () => {
  const d = await device()
  try {
    const before = store.latestLocation(ID), counts = store.counts(ID)
    await d.subscribeAsync(ACK, { qos: 1 })
    const example = sample(1)
    const station2 = config.devices[1]
    for (let i = 1; i <= 12; i++) {
      const m = sample(i, example.event_id, i === 1 || i === 12)
      const ack = nextMessage(d)
      await d.publishAsync(UP, JSON.stringify(m), { qos: 1 })
      assert.deepEqual(await ack, sampleReceipt(m))
    }
    assert.deepEqual(store.latestLocation(ID), before)
    const unexpected = []
    const listen = (topic, p) => unexpected.push(p.toString())
    d.on('message', listen)
    await d.publishAsync(UP, JSON.stringify({ ...example, lon_e6: 1 }), { qos: 1 })
    await d.publishAsync(UP, JSON.stringify({ ...example, device_id: station2.id }), { qos: 1 })
    const task = store.latestLocationTask(ID)
    assert.equal(task.received_count, 12)
    assert.equal(task.valid_count, 2)
    assert.equal(task.samples[0].lon_e6, FIX.lon_e6)
    assert.equal(task.final, null)
    assert.equal(store.latestLocationTask(station2.id), null)
    assert.deepEqual(store.counts(ID), { readings: counts.readings, messages: counts.messages + 14 })
    const final = { ...NO_FIX, event_id: example.event_id, reason: 'insufficient_samples' }
    const ack = nextMessage(d)
    await d.publishAsync(UP, JSON.stringify(final), { qos: 1 })
    assert.deepEqual(await ack, receipt(final))
    d.off('message', listen)
    assert.deepEqual(unexpected, [receipt(final).payload])
    assert.equal(store.latestLocation(ID).latest.reason, 'insufficient_samples')
    assert.deepEqual(store.latestLocation(ID).lastFix, before.lastFix)
    const base = `http://127.0.0.1:${web.port}`, headers = { Authorization: 'Basic ' + Buffer.from('admin:webpw').toString('base64') }
    const api = `/api/location-task?device=${ID}`
    assert.equal((await fetch(base + api)).status, 401)
    const data = await (await fetch(base + api, { headers })).json()
    assert.equal(data.final.reason, final.reason)
    assert.deepEqual(data.samples.map(r => r.index), Array.from({ length: 12 }, (_, i) => i + 1))
    for (const r of data.samples) assert.ok(r.received_at >= data.first_received_at)
    assert.equal((await fetch(base + '/api/location-task?device=unknown', { headers })).status, 404)
    const html = await (await fetch(base + '/', { headers })).text()
    assert.match(html, /已收到 12\/12 · 有效样本 2/)
    assert.match(html, /<th>UTC<\/th>/)
    assert.equal(html.match(/<td>no_fix<\/td><td><\/td><td><\/td>/g)?.length, 10)
    assert.match(html, /正式定位.*insufficient_samples.*最近有效定位/s)
    // A late, previously unseen index for an older final-only task is historical too.
    const late = sample(8, FIX.event_id)
    const lateAck = nextMessage(d)
    await d.publishAsync(UP, JSON.stringify(late), { qos: 1 })
    assert.deepEqual(await lateAck, sampleReceipt(late))
    assert.equal(store.latestLocationTask(ID).event_id, example.event_id)
    const other = await connect(station2.clientId, station2.username, 'otherpw')
    try {
      const foreign = { ...example, device_id: station2.id, lon_e6: 42 }, topic = station2.up.replace(/\/up$/, '/ack')
      await other.subscribeAsync(topic, { qos: 1 })
      const got = nextMessage(other)
      await other.publishAsync(station2.up, JSON.stringify(foreign), { qos: 1 })
      assert.deepEqual(await got, { ...sampleReceipt(foreign), topic })
      assert.equal(store.latestLocationTask(station2.id).samples[0].lon_e6, 42)
      assert.equal(store.latestLocationTask(ID).samples[0].lon_e6, FIX.lon_e6)
      assert.equal(store.latestLocation(station2.id), null)
    } finally { await other.endAsync(true) }
  } finally { await d.endAsync(true) }
})

test('opening a pre-sample database preserves legacy final order and prevents stale tasks on late delivery', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ws-old-g2-')), db = path.join(dir, 'local.db')
  let s = new Store(db)
  try {
    record(s, FIX)
    record(s, NO_FIX)
    const before = s.latestLocation(ID), counts = s.counts(ID)
    s.db.exec('DROP TABLE location_samples; DROP TABLE location_tasks;')
    s.close(); s = new Store(db)
    assert.deepEqual(s.latestLocation(ID), before)
    assert.deepEqual(s.counts(ID), counts)
    assert.equal(s.latestLocationTask(ID).event_id, NO_FIX.event_id)
    record(s, sample(1, FIX.event_id))
    const task = s.latestLocationTask(ID)
    assert.equal(task.event_id, NO_FIX.event_id)
    assert.deepEqual(task.samples, [])
    s.close(); s = new Store(db)
    assert.deepEqual(s.latestLocationTask(ID), task)
    assert.equal(s.db.prepare('SELECT count(*) AS n FROM location_tasks').get().n, 2)
  } finally { s.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('failed sample COMMIT rolls back raw, task and sample and emits no receipt', async () => {
  const d = await device()
  try {
    await d.subscribeAsync(ACK, { qos: 1 })
    const got = [], before = store.latestLocationTask(ID), counts = store.counts(ID)
    d.on('message', (t, p) => got.push(p.toString()))
    store.db.exec(`CREATE TABLE sample_parent (id INTEGER PRIMARY KEY);
      CREATE TABLE sample_child (id INTEGER REFERENCES sample_parent DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER sample_fail AFTER INSERT ON location_samples BEGIN INSERT INTO sample_child VALUES (1); END;`)
    const m = sample(12, '77777777-1'), gone = closed(d)
    d.publish(UP, JSON.stringify(m), { qos: 1 })
    await gone
    assert.deepEqual(got, [])
    assert.deepEqual(store.latestLocationTask(ID), before)
    assert.deepEqual(store.counts(ID), counts)
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM location_samples WHERE event_id=?').get(m.event_id).n, 0)
  } finally {
    store.db.exec('DROP TRIGGER IF EXISTS sample_fail; DROP TABLE IF EXISTS sample_child; DROP TABLE IF EXISTS sample_parent;')
    await d.endAsync(true)
  }
})

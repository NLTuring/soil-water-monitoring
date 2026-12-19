// C encoder -> MQTT.js -> production broker -> in-memory SQLite -> C decoder.
// Fictional station, ephemeral loopback listener. No config files or real DB.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { Store } from '../../../../云端服务器/ws-monitor/lib/store.js'
import { startBroker } from '../../../../云端服务器/ws-monitor/lib/broker.js'
import { hashPassword } from '../../../../云端服务器/ws-monitor/lib/auth.js'

const mqtt = createRequire(new URL('../../../../云端服务器/ws-monitor/package.json', import.meta.url))('mqtt')
const runC = (...args) => execFileSync(process.argv[2], args, { encoding: 'utf8', timeout: 5000 }).trim()
const [cap, end, ...samples] = runC().split(/\r?\n/)
const rows = samples.slice(0, 40)
const id = 'ws_dev_demo'
const clientId = 'ws_air_demo'
const host = '127.0.0.1'
const password = randomBytes(20).toString('hex')
const up = 'ws/test/demo/up'
const ack = 'ws/test/demo/ack'
const { batch } = JSON.parse(end)
const config = {
  mqtt: { host, port: 0 },
  devices: [{ id, clientId, username: id, passwordHash: hashPassword(password), up, down: 'ws/test/demo/down', g2: true }],
  observers: []
}

const store = new Store(':memory:')
let broker, client, receipts = 0
const send = frame => client.publishAsync(up, frame, { qos: 1, retain: false })
async function query (frame) {
  const reply = once(client, 'message', { signal: AbortSignal.timeout(4000) })
  const [[topic, body, packet]] = await Promise.all([reply, send(frame)])
  assert.equal(topic, ack)
  assert.equal(packet.qos, 1)
  assert.equal(packet.retain, false)
  assert(body.length > 0 && body.length < 64)
  return body.toString()
}
async function open () {
  client = await mqtt.connectAsync('mqtt://' + host + ':' + broker.port,
    { clientId, username: id, password, clean: true, protocolVersion: 4, connectTimeout: 4000, reconnectPeriod: 0 })
  client.on('message', () => { receipts++ })
  const grants = await client.subscribeAsync(ack, { qos: 1 })
  assert.equal(grants[0].qos, 1)
  runC(await query(cap))
}
async function check (bits, count) {
  const reply = await query(end)
  assert.equal(reply, ['S1', batch, 40, count, count, bits].join(':'))
  const parsed = runC(batch, reply)
  assert.equal(parsed, bits + ' ' + count)
  return BigInt('0x' + parsed.split(' ')[0])
}
try {
  broker = await startBroker({ config, store, log: () => {} })
  assert.equal(broker.server.address().address, host)
  await open()
  await check('0000000000', 0)
  for (const [slot, row] of rows.entries()) if (slot !== 7 && slot !== 39) await send(row)
  await check('7fffffff7f', 38)
  assert.equal(store.soilBatch(id, batch).enough, true)
  await client.endAsync()
  client = null
  await open()
  const received = await check('7fffffff7f', 38)
  const missing = rows.map((_, i) => i).filter(i => !(received & (1n << BigInt(i))))
  assert.deepEqual(missing, [7, 39])
  for (const i of missing) await send(rows[i])
  await check('ffffffffff', 40)
  for (const i of [0, 7, 39]) await send(rows[i])
  await check('ffffffffff', 40)
  assert.equal(receipts, 7)
  assert.equal(store.counts(id).readings, 40)
  assert.deepEqual(store.soilBatch(id, batch).missing, [])
  const stored = store.db.prepare('SELECT * FROM soil_history WHERE device_id=? AND batch=? ORDER BY slot').all(id, batch)
  for (const [i, payload] of rows.entries()) {
    const original = JSON.parse(payload)
    for (const k of ['slot', 'seq', 'boot_id', 'uptime_ms', 'sampled_at', 'temperature_c', 'moisture_pct', 'ec_us_cm', 'ph'])
      assert.equal(stored[i][k], original[k])
  }
} finally {
  if (client) await client.endAsync(true)
  if (broker) await broker.close()
  store.close()
}
console.log('PASS S1 C <-> MQTT.js <-> ws-monitor broker + RAM SQLite on loopback: SUBACK/CAP x2, 0/38/reconnect/38/40/40, only slots 7+39 refilled, 3 duplicates, 40 unique rows')

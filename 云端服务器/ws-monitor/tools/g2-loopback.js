// Replay the real C report builder's bytes against the real JS broker. This
// uses generated test credentials, loopback sockets and a private scratch DB.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { randomBytes } from 'node:crypto'
import mqtt from 'mqtt'
import { Store } from '../lib/store.js'
import { startBroker } from '../lib/broker.js'
import { hashPassword } from '../lib/auth.js'

const [hostExe, scenario] = process.argv.slice(2)
if (!hostExe || !scenario) throw new Error('usage: node tools/g2-loopback.js <cloud_host_g2.exe> <host scenario>')
const trace = execFileSync(resolve(hostExe), [scenario, '--offline-trace'], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
const messages = trace.split(/\r?\n/).filter(s => s.startsWith('@R8_SIM_UP\t')).map(s => s.slice('@R8_SIM_UP\t'.length))
const location = messages.find(s => { try { return JSON.parse(s).type === 'location' } catch { return false } })
assert.ok(location, 'C host trace must contain an actually published location')
const loc = JSON.parse(location)
const pwd = randomBytes(16).toString('hex')
const d = { id: loc.device_id, username: 'g2_test', passwordHash: hashPassword(pwd), clientId: 'g2_loopback', up: 'ws/test/g2lab/up', down: 'ws/test/g2lab/down' }
const config = { mqtt: { host: '127.0.0.1', port: 0 }, devices: [d], observers: [] }
const temp = mkdtempSync(join(tmpdir(), 'ws-g2-loopback-'))
let store, broker, client
try {
  store = new Store(join(temp, 'test.db'))
  broker = await startBroker({ config, store, log: () => {} })
  const connect = () => mqtt.connectAsync(`mqtt://127.0.0.1:${broker.port}`, { username: d.username, password: pwd, clientId: d.clientId, reconnectPeriod: 0, clean: true, protocolVersion: 4, connectTimeout: 5000 })
  // First delivery deliberately has no ACK-topic subscriber. A clean session
  // cannot replay a non-retained receipt; retry after a full broker restart.
  client = await connect()
  const samples = messages.filter(s => { try { return JSON.parse(s).type === 'location_sample' } catch { return false } })
  const slots = new Map()
  for (const bytes of samples) {
    const sample = JSON.parse(bytes)
    if (slots.has(sample.index)) assert.equal(slots.get(sample.index), bytes)
    slots.set(sample.index, bytes)
  }
  if (slots.size) {
    assert.deepEqual([...slots.keys()].sort((a,b) => a-b), Array.from({length:12}, (_,i) => i+1))
    for (const bytes of slots.values()) await client.publishAsync(d.up, bytes, {qos:1})
    assert.equal(store.latestLocation(d.id), null, 'samples are not an official location')
  }
  await client.publishAsync(d.up, location, { qos: 1 })
  await client.endAsync(); client = null
  await broker.close(); broker = null
  store.close(); store = new Store(join(temp, 'test.db'))
  broker = await startBroker({ config, store, log: () => {} })
  client = await connect()
  const ackTopic = 'ws/test/g2lab/ack'
  const grants = await client.subscribeAsync(ackTopic, { qos: 1 })
  assert.equal(grants[0].qos, 1)
  async function expectReceipt (bytes, text) {
    let timer
    const got = new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('no application receipt')), 5000)
      client.once('message', (topic, body, packet) => resolve({ topic, text: body.toString(), retained: packet.retain }))
    })
    try {
      const [, receipt] = await Promise.all([client.publishAsync(d.up, bytes, {qos:1}), got])
      assert.deepEqual(receipt, { topic: ackTopic, text, retained: false })
    } finally { clearTimeout(timer) }
  }
  for (const [index, bytes] of slots) await expectReceipt(bytes, `sample_saved:${d.id}:${loc.event_id}:${index}`)
  await expectReceipt(location, `saved:${d.id}:${loc.event_id}`)
  if (slots.size) assert.equal(store.db.prepare('SELECT count(*) AS n FROM location_samples WHERE device_id=? AND event_id=?').get(d.id, loc.event_id).n, 12)
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM messages WHERE device_id=? AND direction=? AND payload=?').get(d.id, 'up', location).n, 2)
  assert.equal(store.db.prepare('SELECT count(*) AS n FROM location_events WHERE device_id=? AND event_id=?').get(d.id, loc.event_id).n, 1)
  const state = store.latestLocation(d.id)
  assert.equal(state.latest.event_id, loc.event_id)
  if (loc.status === 'fix') {
    assert.equal(state.lastFix.lat_e6, loc.lat_e6)
    assert.equal(state.lastFix.lon_e6, loc.lon_e6)
    assert.equal(state.lastFix.utc, loc.utc)
  } else assert.equal(state.lastFix, null)
  console.log(`PASS ${scenario}: actual STM32-host ${loc.status} payload, broker restart, two raw deliveries, one stored event, matching application receipt`)
} finally {
  if (client) await client.endAsync(true)
  if (broker) await broker.close()
  if (store) store.close()
  rmSync(temp, { recursive: true, force: true })
}

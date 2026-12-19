import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import mqtt from 'mqtt'
import { hashPassword, verifyPassword } from '../lib/auth.js'
import { validateConfig, webRole } from '../lib/config.js'
import { StationRegistry, StationError } from '../lib/stations.js'
import { startBroker } from '../lib/broker.js'
import { Store } from '../lib/store.js'

const hash = hashPassword('local-fixture')
const config = {
  mqtt: { host: '127.0.0.1', port: 0 }, web: { port: 0 }, db: ':memory:',
  devices: [{ id: 'Legacy', username: 'legacy_device', clientId: 'legacy_board', up: 'legacy/up', down: 'legacy/down', passwordHash: hash, g2: false }],
  observers: [{ username: 'reader', clientIdPrefix: 'pc_', devices: ['Legacy'], passwordHash: hash }]
}
const status = code => err => err instanceof StationError && err.statusCode === code

function withRegistry (cfg, fn) {
  const store = new Store(':memory:')
  try { fn(new StationRegistry(cfg, store), store) } finally { store.close() }
}

test('optional web roles are explicit, fail closed, and preserve only exact legacy admin', () => {
  for (const [username, role, expected] of [['admin', undefined, 'admin'], ['Admin', undefined, 'viewer'],
    ['admin', 'viewer', 'viewer'], ['operator', 'admin', 'admin'], ['operator', undefined, 'viewer']]) {
    const [user] = validateConfig({ ...config, web: { port: 0, users: [{ username, role, passwordHash: hash }] } }).web.users
    assert.equal(webRole(user), expected)
  }
  assert.equal(webRole(null), 'viewer')
  assert.throws(() => validateConfig({ ...config, web: { port: 0, users: [{ username: 'admin', role: 'owner', passwordHash: hash }] } }), /bad web role/)
})

test('all MQTT namespaces are reserved case-insensitively, including observer prefixes', () => {
  const [old] = config.devices, [obs] = config.observers
  for (const [devices, observers] of [
    [[{ ...old, id: 'WS_DEV_X' }], []], [[{ ...old, id: 'X' }], []],
    [[{ ...old, username: 'WS_DEV_X' }], []], [[{ ...old, clientId: 'WS_AIR_X' }], []],
    [[{ ...old, down: 'WS/test/X/ACK' }], []], [[{ ...old, up: 'WS/test/X/DOWN' }], []],
    [[old], [{ ...obs, username: 'WS_DEV_X' }]], [[old], [{ ...obs, clientIdPrefix: 'WS_AIR_' }]]
  ]) {
    withRegistry({ ...config, devices, observers }, (registry, store) => {
      const before = registry.list()
      assert.throws(() => registry.create({ id: 'x' }), status(409))
      assert.deepEqual(registry.list(), before)
      for (const table of ['station_metadata', 'station_accounts']) assert.equal(store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0)
    })
  }
  assert.throws(() => validateConfig({ ...config, observers: [obs, { ...obs, username: 'other', clientIdPrefix: 'PC_long' }] }), /overlapping/)
})

test('only metadata is editable and a failed SQLite write cannot activate an account', () => {
  withRegistry(config, (registry, store) => {
    for (const id of ['ABC', 'x/1', 'a'.repeat(13), '1\n', '', 123]) assert.throws(() => registry.create({ id }), status(400))
    assert.throws(() => registry.edit('missing', {}), status(404))
    assert.throws(() => registry.edit('Legacy', { username: 'x' }), status(400))
    assert.throws(() => registry.edit('Legacy', { name: ' ', region: 'new' }), status(400))
    store.db.exec("CREATE TRIGGER abort_station BEFORE INSERT ON station_accounts BEGIN SELECT RAISE(ABORT,'test failure'); END")
    assert.throws(() => registry.create({ id: 'abc' }), /test failure/)
    assert.equal(registry.list().length, 1)
    assert.equal(registry.mqttAccount('ws_dev_abc'), undefined)
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM station_metadata').get().n, 0)
    store.db.exec('DROP TRIGGER abort_station')
    const { station } = registry.create({ id: 'abc' })
    assert.throws(() => registry.create({ id: 'abc' }), status(409))
    station.id = 'mutated'; registry.list()[1].note = 'mutated'
    assert.equal(registry.list()[1].id, 'ws_dev_abc'); assert.equal(registry.list()[1].note, '')
  })
})

test('provisioned R8 MQTT login and G2 receipt work immediately and after SQLite restart; ACLs stay scoped', { timeout: 20000 }, async () => {
  const directory = mkdtempSync(join(tmpdir(), 'station-test-'))
  const db = join(directory, 'local.db')
  const clients = new Set()
  let store, broker
  async function start () {
    store = new Store(db)
    broker = await startBroker({ config, store, log: () => {} })
  }
  async function stop () {
    for (const client of clients) await client.endAsync(true)
    clients.clear()
    if (broker) { await broker.close(); broker = null }
    if (store) { store.close(); store = null }
  }
  async function login ({ username, password, clientId }) {
    const c = mqtt.connect(`mqtt://127.0.0.1:${broker.port}`, { username, password, clientId, clean: true, protocolVersion: 4, reconnectPeriod: 0, connectTimeout: 2000 })
    clients.add(c)
    await once(c, 'connect')
    return c
  }
  try {
    await start()
    const observerLogin = { username: 'reader', clientId: 'pc_test', password: 'local-fixture' }
    const pc = await login(observerLogin)
    const { station, credentials } = broker.stations.create({ id: 'a1', name: 'Station A', region: 'West', note: 'Synthetic' })
    const { password, ...wire } = credentials
    assert.deepEqual(wire, { suffix: 'a1', username: 'ws_dev_a1', clientId: 'ws_air_a1', up: 'ws/test/a1/up',
      down: 'ws/test/a1/down', ack: 'ws/test/a1/ack', device_id: 'ws_dev_a1' })
    assert.match(password, /^[a-zA-Z0-9]{24}$/)
    assert.deepEqual(station, { id: wire.device_id, name: 'Station A', region: 'West', note: 'Synthetic', clientId: wire.clientId,
      up: wire.up, down: wire.down, ack: wire.ack, g2: true })
    const [old] = broker.stations.list()
    assert.equal(old.ack, null); assert.equal(old.id, 'Legacy')
    assert.deepEqual(Object.keys(old).sort(), Object.keys(station).sort())
    const row = store.db.prepare('SELECT * FROM station_accounts WHERE id = ?').get(wire.device_id)
    assert.ok(await verifyPassword(password, row.password_hash)); assert.ok(!JSON.stringify(row).includes(password))
    const edited = broker.stations.edit(station.id, { note: 'Changed' })
    const legacy = broker.stations.edit(old.id, { name: 'Legacy station' })
    await assert.rejects(pc.subscribeAsync(wire.up), /Subscribe error/)
    await pc.subscribeAsync(old.up)
    const board = await login(credentials)
    await board.subscribeAsync(wire.ack, { qos: 1 }); await board.subscribeAsync(wire.down, { qos: 1 })
    await assert.rejects(board.subscribeAsync(old.down), /Subscribe error/)
    const reply = once(board, 'message', { signal: AbortSignal.timeout(3000) })
    await board.publishAsync(wire.up, JSON.stringify({ v: 1, type: 'location', device_id: wire.device_id,
      event_id: '00000abc-1', status: 'no_fix', reason: 'timeout' }), { qos: 1 })
    const [topic, payload] = await reply
    assert.equal(topic, wire.ack); assert.equal(payload.toString(), 'saved:ws_dev_a1:00000abc-1')
    const disconnected = once(pc, 'close', { signal: AbortSignal.timeout(3000) })
    pc.publish(wire.down, 'blocked'); await disconnected
    assert.equal(store.counts(wire.device_id).messages, 1)
    await stop(); await start()
    assert.deepEqual(broker.stations.list(), [legacy, edited])
    await assert.rejects(login({ ...credentials, password: 'wrong' }), /Bad username or password|Not authorized/)
    await assert.rejects(login({ ...credentials, clientId: old.clientId }), /Bad username or password|Not authorized/)
    const pc2 = await login(observerLogin)
    await assert.rejects(pc2.subscribeAsync(wire.up), /Subscribe error/)
    const board2 = await login(credentials)
    await board2.publishAsync(wire.up, 'local sample', { qos: 1 })
    assert.equal(store.counts(wire.device_id).messages, 2)
    assert.throws(() => new StationRegistry({ ...config, observers: [{ ...config.observers[0], clientIdPrefix: 'WS_AIR' }] }, store), /overlapping/)
  } finally { await stop(); rmSync(directory, { recursive: true, force: true }) }
})

import test, { before, after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { duplexPair } from 'node:stream'
import tls from 'node:tls'
import { buildAccounts } from '../lib/auth.js'
import { createTlsServer, publicPolicy, tlsOptions } from '../lib/r2-tls.js'

const hostName = 'mqtt.fixture.invalid'
let dir, fixture, other
function openssl (...args) {
  return execFileSync('openssl', args, { cwd: dir, stdio: 'pipe' })
}
function generate (name, san) {
  openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1',
    '-subj', `/CN=${hostName}`, '-keyout', `${name}.key`, '-out', `${name}.crt`,
    ...(san ? ['-addext', `subjectAltName=DNS:${hostName}`] : []))
  return { hostName, cert: readFileSync(join(dir, `${name}.crt`)), key: readFileSync(join(dir, `${name}.key`)) }
}
before(() => {
  dir = mkdtempSync(join(tmpdir(), 'r2-tls-'))
  fixture = generate('fixture', true)
  other = generate('other', false)
})
after(() => { if (dir) rmSync(dir, { recursive: true, force: true }) })

test('offline DNS SAN, validity, private key and independent trust checks', () => {
  assert.equal(tlsOptions(fixture).minVersion, 'TLSv1.2')
  assert.throws(() => tlsOptions(other), /SAN/)
  assert.throws(() => tlsOptions({ ...fixture, hostName: 'wrong.invalid' }), /SAN/)
  assert.throws(() => tlsOptions({ ...fixture, hostName: '192.0.2.1' }), /DNS/)
  assert.throws(() => tlsOptions({ ...fixture, key: other.key }), /key mismatch/)
  assert.throws(() => tlsOptions({ ...fixture, cert: 'bad' }), /PEM/)
  for (const t of [0, Date.now() + 2 * 86400000]) assert.throws(() => tlsOptions(fixture, () => t), /validity/)
  const verify = (ca, name) => openssl('verify', '-CAfile', ca, '-verify_hostname', name, 'fixture.crt')
  assert.match(verify('fixture.crt', hostName).toString(), /OK/)
  assert.throws(() => verify('other.crt', hostName))
  assert.throws(() => verify('fixture.crt', 'wrong.invalid'))
})

// Feed a native TLS server directly from memory. No bind, DNS, or TCP connect.
test('only authenticated TLS reaches the MQTT handoff on an in-memory stream', { timeout: 5000 }, async () => {
  const [left, right] = duplexPair()
  let peer
  const server = createTlsServer(tlsOptions(fixture), { connectTimeoutMs: 2000, maxConnections: 3 },
    () => true, socket => { peer = socket; socket.on('error', () => {}); socket.write('ready') }, () => {})
  server.emit('connection', left)
  const client = tls.connect({ socket: right, servername: hostName, ca: fixture.cert, maxVersion: 'TLSv1.2' })
  try {
    const [data] = await once(client, 'data')
    assert.equal(data.toString(), 'ready')
    assert.equal(client.authorized, true)
    assert.equal(peer.getProtocol(), 'TLSv1.2')
    assert.equal(server.listening, false)
  } finally {
    client.destroy(); peer?.destroy(); left.destroy(); right.destroy()
  }
})

test('reject plaintext before MQTT handoff', { timeout: 5000 }, async () => {
  const [left, right] = duplexPair()
  const server = createTlsServer(tlsOptions(fixture), { connectTimeoutMs: 2000, maxConnections: 3 },
    () => true, () => assert.fail('plaintext handed to broker'), () => {})
  server.emit('connection', left)
  const rejected = once(server, 'tlsClientError')
  right.write(Buffer.from('100c00044d5154540402003c0000', 'hex'))
  try { await rejected } finally { left.destroy(); right.destroy() }
})

test('public station isolation, MQTT 3.1.1 clean session and exact QoS 1 routes', () => {
  const devices = ['abc', 'xyz'].map(s => ({ id: `ws_dev_${s}`, username: `ws_dev_${s}`, passwordHash: 'fixture',
    clientId: `r2lab_${s}`, up: `r2lab/${s}/up`, down: `r2lab/${s}/down` }))
  const config = { mqtt: { host: '0.0.0.0', port: 8883 }, web: { host: '127.0.0.1', port: 13381 }, devices, observers: [] }
  const control = { keyFor: () => Buffer.alloc(32), permits: { sites: devices.map(d => d.id) } }
  for (const bad of [{ mqtt: { ...config.mqtt, port: 1883 } }, { web: { ...config.web, host: '0.0.0.0' } },
    { web: { ...config.web, port: 13382 } }, { observers: [{}] }, { devices: [{ ...devices[0], up: 'r2lab/xyz/up' }, devices[1]] }]) {
    assert.throws(() => publicPolicy({ ...config, ...bad }, control))
  }
  assert.throws(() => publicPolicy(config, {}))
  const policy = publicPolicy(config, control)
  const connect = { protocolId: 'MQTT', protocolVersion: 4, clean: true }
  assert.ok(policy.connect(connect))
  for (const invalid of [{ protocolVersion: 3 }, { protocolVersion: 5 }, { protocolId: 'MQIsdp' }, { bridgeMode: true }, { clean: false }, { will: {} }]) {
    assert.ok(!policy.connect({ ...connect, ...invalid }))
  }
  const a = buildAccounts(config).get(devices[0].username)
  assert.ok(policy.account(a) && a.clientId('r2lab_abc') && !a.clientId('r2lab_xyz'))
  assert.ok(!policy.account({ ...a, username: 'ws_dev_old' }))
  assert.ok(!policy.account({ ...a, kind: 'observer' }))
  const up = { topic: devices[0].up, qos: 1, retain: false }
  assert.ok(policy.publish(a, up))
  for (const invalid of [{ topic: devices[1].up }, { topic: devices[0].down }, { topic: a.ack }, { qos: 0 }, { qos: 2 }, { retain: true }]) {
    assert.ok(!policy.publish(a, { ...up, ...invalid }))
  }
  for (const topic of [devices[0].down, 'r2lab/abc/ack']) {
    for (const qos of [0, 1, 2]) assert.equal(policy.subscribe(a, { topic, qos }), qos === 1)
  }
  for (const topic of ['#', 'r2lab/+/down', devices[0].up, devices[1].down, 'r2lab/xyz/ack']) {
    assert.ok(!policy.subscribe(a, { topic, qos: 1 }))
  }
})

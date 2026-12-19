import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, chmodSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { validateConfig } from '../lib/config.js'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import { Store } from '../lib/store.js'
import { StationRegistry } from '../lib/stations.js'
import { controlDispatch } from '../lib/control-dispatch.js'
import { dashboardHandler } from '../lib/web-router.js'
import { open, seal } from '../lib/a3-codec.js'
import { statusBody, start, bytes } from '../tools/r2-fixture.mjs'
import { isolatedRuntime, inspectR2Config, makeConfig, makeCredentials, validateR2Lab } from '../tools/r2-isolated-server.mjs'
import { createEmptyPermitAuthority, PermitFileAnchor } from '../lib/permit-file-anchor.js'

test('isolated operator submits four shots through real form, dispatcher and file authority without sockets', async () => {
  const { root, lab } = setup()
  let store, r2
  try {
    const config = validateConfig(makeConfig(lab)), id = lab.deviceId
    assert.equal(config.web.users[0].role, 'viewer')
    assert.throws(() => validateR2Lab({ ...lab, suffix: 'demo', deviceId: 'ws_dev_demo' }))
    assert.throws(() => inspectR2Config({ ...config, observers: [{}] }))
    assert.throws(() => validateR2Lab({ ...lab, mqttPort: 65536 }))
    createEmptyPermitAuthority(lab.authorityFile)
    const runtime = isolatedRuntime(config), key = runtime.keyFor(id), salt = bytes(32)
    store = new Store(config.db)
    const stations = new StationRegistry(config, store), aedes = new EventEmitter(), sent = []
    const client = { wsAccount: stations.mqttAccount(id) }
    aedes.publish = (packet, done) => {
      assert.equal(packet.topic, 'r2lab/a01/down')
      assert.equal(packet.qos, 1)
      sent.push(open(id, key, packet.payload.toString(), salt).plain)
      done()
    }
    r2 = controlDispatch(aedes, stations, store, runtime, () => start * 1000, assert.fail)
    aedes.emit('clientReady', client)
    let seq = 0, challenge
    function report (patch = {}) {
      const body = statusBody({ state_epoch: lab.epoch, last_command_id: 0, uploaded_id: 0, challenge, ...patch })
      r2.receive(client, id, { qos: 1, retain: false, payload: Buffer.from(seal(id, key, salt, ++seq, body, true)) })
    }
    report()
    challenge = sent[0].subarray(2, 18).toString('hex')
    report()
    const { offer, confirmation } = await import('../lib/gnss-codec.js')
    const transmit = body => r2.receive(client, id, { qos: 1, retain: false, payload: Buffer.from(seal(id, key, salt, ++seq, body, true)) })
    transmit(offer(lab.epoch, lab.mask))
    assert.equal(sent.map(p => String.fromCharCode(p[0])).join(''), 'BKvQ')
    transmit(confirmation(lab.epoch, lab.mask, 3, 3))
    report({ command_id: sent[3].readUInt32LE(1), code: 12 })
    assert.equal(r2.control.state(id).action_ready, true)
    const handle = dashboardHandler({ config, store, broker: { r2, stations, aedes }, log: assert.fail })
    async function web (url, fields) {
      const req = Readable.from(fields ? [Buffer.from(new URLSearchParams(fields).toString())] : [])
      const host = `127.0.0.1:${lab.webPort}`
      req.url = url; req.method = fields ? 'POST' : 'GET'
      req.headers = { host, origin: `http://${host}`, accept: 'text/html', 'content-type': 'application/x-www-form-urlencoded',
        authorization: 'Basic ' + Buffer.from(`${lab.webUser}:${lab.webPassword}`).toString('base64') }
      const res = { setHeader () {}, writeHead (status) { this.status = status; return this }, end (body) { this.body = body?.toString() } }
      await handle(req, res)
      return res
    }
    const page = await web(`/station/control?id=${id}`)
    assert.equal(page.status, 200)
    const form = page.body.match(/<form\b[^>]*>[\s\S]*?<\/form>/g).find(f => f.includes('name="op" value="4"'))
    const fields = Object.fromEntries([...form.matchAll(/name="(\w+)" value="([^"]+)"/g)].map(m => m.slice(1)))
    assert.equal((await web(`/api/v1/stations/${id}/commands`, fields)).status, 303)
    assert.equal(sent.filter(p => p[0] === 52).length, 1)
    report({ command_id: 1, last_command_id: 1, command_op: '4', code: 2, photo_count: 4, saved_mask: 15, task_id: 502 })
    assert.equal(sent.at(-1)[0], 75)
    report({ last_command_id: 1 })
    assert.equal(r2.control.pending(id), null)
    assert.equal(r2.control.get(id, fields.request).state, 'done')
  } finally { r2?.close(); store?.close(); rmSync(root, { recursive: true, force: true }) }
})

function setup () {
  const root = mkdtempSync(join(tmpdir(), 'r2-isolated-'))
  const dataDir = join(root, 'r2-isolated-state')
  const authorityDir = join(root, 'r2-authority-state')
  mkdirSync(dataDir, { mode: 0o700 }); mkdirSync(authorityDir, { mode: 0o700 })
  if (process.platform !== 'win32') { chmodSync(dataDir, 0o700); chmodSync(authorityDir, 0o700) }
  const authorityFile = join(authorityDir, 'trusted.json')
  const lab = { enabled: true, suffix: 'a01', deviceId: 'ws_dev_a01', mqttBind: '192.168.88.2',
    allowedDeviceIp: '192.168.88.10', webBind: '127.0.0.1', mqttPort: 18883, webPort: 13380,
    dataDir, authorityFile, epoch: '31'.repeat(16), generation: 7, mask: 3, commandHigh: 0, permitHigh: 0,
    controlKey: '42'.repeat(32), devicePassword: 'Abcdefghjkmnpqrstuvwxyz2345',
    webUser: 'r2_admin', webPassword: 'Xbcdefghjkmnpqrstuvwxyz2345' }
  return { root, lab }
}

test('isolated device config uses one exact station ACL, private bind and separate local authority', () => {
  const { root, lab } = setup()
  try {
    const config = makeConfig(lab)
    validateConfig(config)
    inspectR2Config(config)
    assert.deepEqual(config.devices.map(d => [d.id, d.username, d.clientId, d.up, d.down]),
      [['ws_dev_a01', 'ws_dev_a01', 'r2lab_a01', 'r2lab/a01/up', 'r2lab/a01/down']])
    assert.deepEqual(config.web.users[0].r2.ws_dev_a01, ['view', 'control', 'configure'])
    assert.equal(config.db, join(lab.dataDir, 'r2-isolated.sqlite'))
    assert.notEqual(config.db, lab.authorityFile)
    assert(!JSON.stringify(config).includes(lab.devicePassword))
    assert(!JSON.stringify(config).includes(lab.webPassword))
    createEmptyPermitAuthority(lab.authorityFile)
    assert.equal(inspectR2Config(config).id, 'ws_dev_a01')
    assert.equal(new PermitFileAnchor(lab.authorityFile).read('ws_dev_a01'), null)
    assert.deepEqual(makeCredentials(lab), { device_id: 'ws_dev_a01', username: 'ws_dev_a01', password: lab.devicePassword,
      client_id: 'r2lab_a01', mqtt_host: '192.168.88.2', mqtt_port: 18883,
      up: 'r2lab/a01/up', down: 'r2lab/a01/down', ack: 'r2lab/a01/ack', control_key_hex: lab.controlKey,
      state_epoch_hex: lab.epoch, review_generation: 7, review_mask: 3, command_high: 0, permit_high: 0,
      web_user: lab.webUser, web_password: lab.webPassword })
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('isolated mode rejects public/wildcard bind, remote web, public peers and an authority inside the database directory', () => {
  const { root, lab } = setup()
  try {
    const config = makeConfig(lab)
    for (const patch of [
      { mqttBind: '0.0.0.0' }, { mqttBind: '43.142.52.47' }, { allowedDeviceIp: '8.8.8.8' },
      { webBind: '0.0.0.0' }, { authorityFile: join(lab.dataDir, 'authority.json') },
      { epoch: '00'.repeat(16) }, { suffix: 'PROD' }
    ]) assert.throws(() => validateR2Lab({ ...lab, ...patch }))
    assert.throws(() => inspectR2Config({ ...config, mqtt: { ...config.mqtt, host: '0.0.0.0' } }))
    assert.throws(() => inspectR2Config({ ...config, devices: [{ ...config.devices[0], up: 'ws/test/a01/up' }] }))
  } finally { rmSync(root, { recursive: true, force: true }) }
})

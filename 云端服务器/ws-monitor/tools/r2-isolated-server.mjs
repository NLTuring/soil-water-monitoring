// Private R2 candidate. This entry is separate from server.js, binds MQTT
// only to one configured RFC1918 address, allowlists exact device peers, and
// keeps the browser UI on loopback for an SSH tunnel.
import { readFileSync, lstatSync, writeFileSync, chmodSync } from 'node:fs'
import { isAbsolute, relative, resolve, sep, dirname } from 'node:path'
import { hashPassword } from '../lib/auth.js'
import { loadConfig, validateConfig } from '../lib/config.js'
import { PermitFileAnchor, createEmptyPermitAuthority } from '../lib/permit-file-anchor.js'
import { Store } from '../lib/store.js'
import { startBroker } from '../lib/broker.js'
import { startWeb } from '../lib/web.js'

const fail = message => { throw new Error(`R2_ISOLATED_CONFIG: ${message}`) }
const private4 = value => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(value || '')
  if (!m || m.slice(1).some(x => Number(x) > 255)) return false
  const [a, b] = m.slice(1).map(Number)
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
}
const hash = /^[a-f0-9]{64}$/
const secret = /^[A-Za-z0-9]{24,64}$/
const inside = (parent, child) => {
  const rel = relative(resolve(parent), resolve(child))
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function checkStation (lab, id, mqttPort, webPort, enrollment) {
  if (!/^[a-z0-9]{3,10}$/.test(lab.suffix) || lab.suffix === 'demo' || id !== `ws_dev_${lab.suffix}` ||
      !private4(lab.mqttBind) || !private4(lab.allowedDeviceIp) || lab.mqttBind === lab.allowedDeviceIp ||
      lab.webBind !== '127.0.0.1') fail('isolated station and private addresses required')
  if (mqttPort === webPort || [mqttPort, webPort].some(p => !Number.isInteger(p) || p < 1024 || p > 65535)) fail('invalid ports')
  const uint = n => Number.isInteger(n) && n >= 0 && n <= 0xffffffff
  if (!uint(enrollment?.generation) || !enrollment.generation || !uint(enrollment.high) || enrollment.high >= 0xfffffffe ||
      !uint(enrollment.highestN) || enrollment.highestN === 0xffffffff || /^0+$/.test(enrollment.epoch) ||
      /^0+$/.test(lab.controlKey)) fail('invalid enrollment or key')
}

export function validateR2Lab (lab) {
  if (!lab || lab.enabled !== true || !/^[a-z0-9]{3,10}$/.test(lab.suffix || '')) fail('enabled and isolated suffix required')
  const id = `ws_dev_${lab.suffix}`
  checkStation(lab, lab.deviceId, lab.mqttPort, lab.webPort, { generation: lab.generation, epoch: lab.epoch, high: lab.commandHigh, highestN: lab.permitHigh })
  const authorityDir = dirname(resolve(lab.authorityFile))
  if (!isAbsolute(lab.dataDir || '') || !isAbsolute(lab.authorityFile || '') ||
      inside(lab.dataDir, authorityDir) || inside(authorityDir, lab.dataDir)) fail('database and authority require separate directories')
  if (!/^[a-f0-9]{32}$/.test(lab.epoch || '') || /^0+$/.test(lab.epoch) ||
      !Number.isInteger(lab.generation) || lab.generation < 1 || ![1, 3].includes(lab.mask) ||
      !Number.isInteger(lab.commandHigh) || lab.commandHigh < 0 ||
      !Number.isInteger(lab.permitHigh) || lab.permitHigh < 0 || lab.permitHigh >= 0xffffffff) fail('invalid initial review values')
  if (!/^[a-f0-9]{64}$/.test(lab.controlKey || '') || !secret.test(lab.devicePassword || '') ||
      !/^[a-z0-9_-]{1,23}$/.test(lab.webUser || '') || !secret.test(lab.webPassword || '')) fail('private credentials missing or malformed')
  return id
}

export function makeConfig (lab) {
  const id = validateR2Lab(lab), suffix = lab.suffix
  const device = { id, username: id, passwordHash: hashPassword(lab.devicePassword), clientId: `r2lab_${suffix}`,
    up: `r2lab/${suffix}/up`, down: `r2lab/${suffix}/down`, name: `R2 隔离站 ${suffix}`, region: '隔离实验' }
  return {
    mqtt: { host: lab.mqttBind, port: lab.mqttPort },
    web: { host: lab.webBind, port: lab.webPort, users: [{ username: lab.webUser,
      passwordHash: hashPassword(lab.webPassword), role: 'viewer', r2: { [id]: ['view', 'control', 'configure'] } }] },
    db: resolve(lab.dataDir, 'r2-isolated.sqlite'), devices: [device], observers: [], rawRetentionDays: 365,
    r2Lab: { id, suffix, dataDir: resolve(lab.dataDir), mqttBind: lab.mqttBind, webBind: lab.webBind,
      authorityFile: resolve(lab.authorityFile), allowedDeviceIp: lab.allowedDeviceIp,
      controlKey: lab.controlKey, enrollment: { epoch: lab.epoch, generation: lab.generation,
        mask: lab.mask, high: lab.commandHigh, highestN: lab.permitHigh } }
  }
}

export function makeCredentials (lab) {
  validateR2Lab(lab)
  return { device_id: lab.deviceId, username: lab.deviceId, password: lab.devicePassword,
    client_id: `r2lab_${lab.suffix}`, mqtt_host: lab.mqttBind, mqtt_port: lab.mqttPort,
    up: `r2lab/${lab.suffix}/up`, down: `r2lab/${lab.suffix}/down`, ack: `r2lab/${lab.suffix}/ack`,
    control_key_hex: lab.controlKey, state_epoch_hex: lab.epoch, review_generation: lab.generation,
    review_mask: lab.mask, command_high: lab.commandHigh, permit_high: lab.permitHigh,
    web_user: lab.webUser, web_password: lab.webPassword }
}
function requirePrivateFile (path) {
  const stat = lstatSync(path)
  if (!stat.isFile() || stat.isSymbolicLink()) fail('credential/config must be a regular file')
  if (process.platform !== 'win32' && (stat.mode & 0o077)) fail('private file permissions must be 0600')
}
function writePrivateNew (path, value) {
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  if (process.platform !== 'win32') chmodSync(path, 0o600)
}

export function inspectR2Config (config) {
  const lab = config?.r2Lab
  if (!lab || config.devices?.length !== 1 || config.devices[0].id !== lab.id || config.devices[0].g2 === false ||
      config.mqtt?.host !== lab.mqttBind || config.web?.host !== '127.0.0.1' || !private4(lab.allowedDeviceIp)) fail('station or listener mismatch')
  checkStation(lab, lab.id, config.mqtt.port, config.web.port, lab.enrollment)
  if (config.observers?.length || config.web.users?.length !== 1 || config.web.users[0].role !== 'viewer') fail('single non-provisioning operator required')
  const suffix = lab.suffix
  if (config.devices[0].username !== lab.id || config.devices[0].clientId !== `r2lab_${suffix}` ||
      config.devices[0].up !== `r2lab/${suffix}/up` || config.devices[0].down !== `r2lab/${suffix}/down` ||
      !config.web.users?.some(u => u.r2?.[lab.id]?.includes('control') && u.r2?.[lab.id]?.includes('view'))) fail('static station ACL mismatch')
  if (!isAbsolute(config.db) || !isAbsolute(lab.authorityFile) ||
      resolve(config.db) !== resolve(lab.dataDir, 'r2-isolated.sqlite') ||
      !lab.dataDir.split(sep).at(-1).startsWith('r2-isolated-') ||
      !dirname(resolve(lab.authorityFile)).split(sep).at(-1).startsWith('r2-authority-') ||
      inside(dirname(config.db), dirname(lab.authorityFile)) || inside(dirname(lab.authorityFile), dirname(config.db))) fail('database and authority paths overlap')
  for (const dir of [dirname(config.db), dirname(lab.authorityFile)]) {
    const stat = lstatSync(dir)
    if (!stat.isDirectory() || stat.isSymbolicLink()) fail('state directories must be existing real directories')
    if (process.platform !== 'win32' && (stat.mode & 0o077)) fail('state directories must be private mode 0700')
  }
  try {
    const dbStat = lstatSync(config.db)
    if (!dbStat.isFile() || dbStat.isSymbolicLink()) fail('database path must be a regular isolated file')
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  if (!hash.test(lab.controlKey || '') || !/^[a-f0-9]{32}$/.test(lab.enrollment?.epoch || '') ||
      !Number.isInteger(lab.enrollment?.generation) || ![1, 3].includes(lab.enrollment?.mask)) fail('invalid key or enrollment')
  if (process.platform !== 'win32') {
    const configPath = process.env.WS_R2_CONFIG_PATH
    if (configPath) {
      const mode = lstatSync(configPath).mode
      if (mode & 0o077) fail('config file permissions must be 0600')
    }
  }
  return lab
}

export function isolatedRuntime (config) {
  const lab = inspectR2Config(config)
  const authority = new PermitFileAnchor(lab.authorityFile)
  return { keyFor: id => id === lab.id ? Buffer.from(lab.controlKey, 'hex') : null,
    mqttBind: config.mqtt.host, allowedPeers: [lab.allowedDeviceIp],
    permits: { anchor: authority, sites: [lab.id], enrollments: { [lab.id]: lab.enrollment } } }
}

export async function startR2Isolated (config, { log = console.log } = {}) {
  const runtime = isolatedRuntime(config)
  const store = new Store(config.db)
  let broker, web
  try {
    if (store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='station_accounts'").get() &&
        store.db.prepare('SELECT 1 FROM station_accounts LIMIT 1').get()) fail('unexpected persisted MQTT accounts')
    broker = await startBroker({ config, store, log, lab: runtime })
    web = await startWeb({ config, store, broker, log })
  } catch (error) {
    await web?.close()
    await broker?.close()
    store.close()
    throw error
  }
  return { broker, web, store, async close () { await web.close(); await broker.close(); store.close() } }
}

async function main () {
  const [mode, path] = process.argv.slice(2)
  if (mode === '--init-authority' && path && process.argv.length === 4) {
    createEmptyPermitAuthority(path)
    console.log('Created an empty private R2 authority file. Protect and back it up separately from SQLite.')
    return
  }
  if (mode === '--generate' && process.argv.length === 6) {
    const [, , , inputPath, configPath, credentialsPath] = process.argv
    requirePrivateFile(inputPath)
    const lab = JSON.parse(readFileSync(inputPath, 'utf8'))
    const config = validateConfig(makeConfig(lab))
    writePrivateNew(configPath, config)
    try { writePrivateNew(credentialsPath, makeCredentials(lab)) } catch (error) {
      try { (await import('node:fs')).unlinkSync(configPath) } catch {}
      throw error
    }
    console.log(`Generated private R2 config and device/web credentials at the two requested local paths; no listeners started.`)
    return
  }
  if ((mode !== '--check' && mode !== '--start-authorized') || !path || process.argv.length !== 4) {
    fail('usage: node tools/r2-isolated-server.mjs --generate <private-input.json> <private-config.json> <private-credentials.json> | --init-authority <new-authority-file> | --check <private-config.json> | --start-authorized <private-config.json>')
  }
  process.env.WS_R2_CONFIG_PATH = resolve(path)
  requirePrivateFile(process.env.WS_R2_CONFIG_PATH)
  const config = loadConfig(path)
  const lab = inspectR2Config(config)
  const authority = new PermitFileAnchor(lab.authorityFile)
  if (mode === '--check') {
    console.log(JSON.stringify({ mode: 'preflight-only', id: lab.id, mqttBind: config.mqtt.host,
      mqttPort: config.mqtt.port, allowedDeviceIp: lab.allowedDeviceIp, webBind: config.web.host,
      webPort: config.web.port, database: config.db, authority: lab.authorityFile,
      enrolled: authority.read(lab.id) !== null, listenersStarted: false }, null, 2))
    return
  }
  const service = await startR2Isolated(config)
  console.log(`R2 isolated broker ${config.mqtt.host}:${config.mqtt.port}; web 127.0.0.1:${config.web.port}`)
  let stopping = false
  const stop = async signal => {
    if (stopping) return
    stopping = true
    console.log(`${signal}: stopping isolated R2 service`)
    await service.close()
    process.exit(0)
  }
  process.on('SIGINT', () => stop('SIGINT'))
  process.on('SIGTERM', () => stop('SIGTERM'))
}

if (import.meta.main) await main()

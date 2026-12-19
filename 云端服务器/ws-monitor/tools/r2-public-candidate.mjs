// Competition entry point. One new station, one empty directory per store.
// No probe database path, snapshot, migration or automatic re-enrollment.
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { hashPassword } from '../lib/auth.js'
import { ackTopic, validateConfig } from '../lib/config.js'
import { Store } from '../lib/store.js'
import { createControl } from '../lib/control-dispatch.js'
import { startBroker } from '../lib/broker.js'
import { startWeb } from '../lib/web.js'
import { createDemo, stations as virtualStations } from '../demo-site/demo/preview.mjs'
import { createEmptyPermitAuthority, PermitFileAnchor } from '../lib/permit-file-anchor.js'
import { readPermitDigest } from '../lib/permit-ledger.js'
import { PhotoStore } from '../lib/photo-store.js'
import { createPhotoHttpsServer } from '../lib/photo-https.js'
import { publicPolicy, tlsOptions } from '../lib/r2-tls.js'

const fail = text => { throw new Error(`R2_PUBLIC: ${text}`) }
const sha = data => createHash('sha256').update(data).digest('hex')
const rights = ['view', 'control', 'configure']
const photoRights = [...rights, 'photo_read']
const hashFormat = /^scrypt\$16384\$8\$1\$[A-Za-z0-9+/]{22}==\$[A-Za-z0-9+/]{43}=$/
const reserved = name => /(?:^|\.)(?:invalid|test|example|localhost|example\.(?:com|net|org))$/i.test(name)
const present = path => Boolean(lstatSync(path, { throwIfNoEntry: false }))

function privatePath (path, directory = false, groupReadable = false) {
  const info = lstatSync(path)
  const unsafeFileMode = groupReadable ? (info.mode & 0o027) !== 0 : (info.mode & 0o077) !== 0
  if ((directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1) || info.isSymbolicLink() ||
      (process.platform !== 'win32' && unsafeFileMode)) fail('private directory or file permissions')
}
function isolatedPaths (db, authorityFile) {
  for (const [file, prefix, name] of [[db, 'r2-public-', 'r2-public.sqlite'], [authorityFile, 'r2-authority-', 'authority.json']]) {
    if (!isAbsolute(file) || basename(file) !== name || !basename(dirname(file)).startsWith(prefix)) fail('isolated R2 paths required')
    privatePath(dirname(file), true)
    if (relative(resolve(dirname(file)), realpathSync(dirname(file)))) fail('indirect storage path')
  }
  const a = dirname(db), b = dirname(authorityFile)
  for (const rel of [relative(a, b), relative(b, a)]) {
    if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) fail('overlapping storage')
  }
}
function checkIdentity (p) {
  const e = p.enrollment
  if (p.mode !== 'fresh-site' || 'sourceDatabase' in p || 'snapshotAuthorized' in p ||
      !/^[a-z0-9]{3,10}$/.test(p.suffix) || p.suffix === 'demo' || p.id !== `ws_dev_${p.suffix}` ||
      typeof p.offlineOnly !== 'boolean' || (!p.offlineOnly && reserved(p.hostName))) fail('new public station and valid DNS required')
  if (!/^[a-f0-9]{32}$/.test(e.epoch) || /^0+$/.test(e.epoch) || e.generation !== 7 || e.mask !== 3 ||
      e.high !== 0 || e.highestN !== 0 || Object.keys(e).length !== 5) fail('invalid fresh-site enrollment')
  if (!/^[a-f0-9]{64}$/.test(p.controlKey) || /^0+$/.test(p.controlKey) ||
      Buffer.from(p.controlKey, 'hex').every((v, i) => v === i)) fail('invalid or public fixture control key')
  for (const path of [p.serverCertFile, p.serverKeyFile, p.deviceCaFile]) if (!isAbsolute(path)) fail('absolute TLS paths required')
}

function photoService (x) {
  if (x.photoService === undefined || x.photoService === null) return null
  const v = x.photoService
  if (!v || typeof v !== 'object' || Object.keys(v).some(k => !['directory', 'host', 'port', 'stationBytes', 'totalBytes'].includes(k)) ||
      !isAbsolute(v.directory) || v.host !== '0.0.0.0' || !Number.isInteger(v.port) || v.port < 1024 || v.port > 65535 ||
      !Number.isSafeInteger(v.stationBytes) || v.stationBytes < 1 || !Number.isSafeInteger(v.totalBytes) || v.totalBytes < v.stationBytes) {
    fail('invalid photo HTTPS configuration')
  }
  return { directory: resolve(v.directory), host: v.host, port: v.port,
    stationBytes: v.stationBytes, totalBytes: v.totalBytes }
}

export function buildPublicConfig (x) {
  if (x.enabled !== true || x.transport !== 'public-tls' || x.freshSiteConfirmed !== true || 'sourceDatabase' in x ||
      'snapshotAuthorized' in x || !isAbsolute(x.databaseDirectory) || !isAbsolute(x.authorityDirectory)) fail('confirmed new site only')
  if (x.bindAddress !== '0.0.0.0' || x.mqttPort !== 8883 || x.webPort !== 13381) fail('unexpected listener')
  const id = x.deviceId
  const photos = photoService(x)
  if (photos && photos.port === x.mqttPort) fail('photo HTTPS port must be separate from MQTT')
  if (x.devicePassword === x.webPassword || x.webUser === id ||
      ![x.devicePassword, x.webPassword].every(v => typeof v === 'string' && /^[A-Za-z0-9]{24,64}$/.test(v) && v !== x.controlKey)) fail('separate private credentials required')
  if (!isAbsolute(x.simulationDb)) fail('absolute simulation database path required')
  const p = { mode: 'fresh-site', offlineOnly: x.offlineOnly ?? false, id, suffix: x.suffix, hostName: x.hostName,
    serverCertFile: x.serverCertFile, serverKeyFile: x.serverKeyFile, deviceCaFile: x.deviceCaFile,
    authorityFile: resolve(x.authorityDirectory, 'authority.json'), controlKey: x.controlKey,
    photoService: photos,
    enrollment: { epoch: x.epoch, generation: x.generation, mask: x.mask, high: x.commandHigh, highestN: x.permitHigh } }
  checkIdentity(p)
  privatePath(p.deviceCaFile, false, true)
  p.caSha256 = sha(readFileSync(p.deviceCaFile))
  return validateConfig({ mqtt: { host: x.bindAddress, port: x.mqttPort },
    web: { host: '127.0.0.1', port: x.webPort, unifiedUi: true, simulationDb: resolve(x.simulationDb), users: [
      { username: x.webUser, passwordHash: hashPassword(x.webPassword), role: 'simulator', r2: { [id]: [...(photos ? photoRights : rights)] } }
    ] },
    db: resolve(x.databaseDirectory, 'r2-public.sqlite'), publicR2: p, observers: [],
    devices: [{ id, username: id, clientId: `r2lab_${x.suffix}`, passwordHash: hashPassword(x.devicePassword),
      up: `r2lab/${x.suffix}/up`, down: `r2lab/${x.suffix}/down`, g2: true, name: `R2 控制站 ${x.suffix}`, region: 'R2隔离测试' }] })
}

function runtime (config) {
  validateConfig(config)
  const p = config.publicR2, user = config.web.users[0], device = config.devices[0]
  checkIdentity(p)
  const expectedRights = p.photoService ? photoRights : rights
  if (config.mqtt.host !== '0.0.0.0' || config.web.unifiedUi !== true || !isAbsolute(config.web.simulationDb) ||
      config.web.users.length !== 1 || user.role !== 'simulator' || user.username === p.id ||
      JSON.stringify(user.r2) !== JSON.stringify({ [p.id]: expectedRights }) || !hashFormat.test(user.passwordHash) ||
      !hashFormat.test(device.passwordHash) || device.passwordHash === user.passwordHash || device.g2 !== true) fail('invalid public ACL')
  const control = { keyFor: id => id === p.id ? Buffer.from(p.controlKey, 'hex') : null, permits: { sites: [p.id] } }
  publicPolicy(config, control)
  isolatedPaths(config.db, p.authorityFile)
  const simulationDb = resolve(config.web.simulationDb)
  if (simulationDb === resolve(config.db) || simulationDb.startsWith(resolve(config.db) + sep) || resolve(config.db).startsWith(simulationDb + sep) ||
      simulationDb === resolve(p.authorityFile) || simulationDb.startsWith(resolve(p.authorityFile) + sep) || resolve(p.authorityFile).startsWith(simulationDb + sep)) fail('simulation database must be isolated')
  if (p.photoService) {
    const root = p.photoService.directory
    const parent = dirname(root)
    privatePath(parent, true)
    if (present(root)) privatePath(root, true)
    for (const storage of [dirname(config.db), dirname(p.authorityFile)]) {
      for (const rel of [relative(resolve(storage), resolve(root)), relative(resolve(root), resolve(storage))]) {
        if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) fail('photo storage overlaps R2 state')
      }
    }
  }
  for (const file of [p.serverCertFile, p.serverKeyFile, p.deviceCaFile]) privatePath(file, false, true)
  const cert = readFileSync(p.serverCertFile), key = readFileSync(p.serverKeyFile)
  const { minVersion } = tlsOptions({ hostName: p.hostName, cert, key })
  if (sha(readFileSync(p.deviceCaFile)) !== p.caSha256) fail('device CA changed')
  // OpenSSL 3, explicit trust only. Supply the actual server chain as untrusted intermediates.
  try {
    execFileSync('openssl', ['verify', '-no-CAfile', '-no-CApath', '-no-CAstore', '-trusted', p.deviceCaFile,
      '-purpose', 'sslserver', '-verify_hostname', p.hostName, '-untrusted', p.serverCertFile],
    { input: cert, stdio: 'pipe', timeout: 10000 })
  } catch { fail('device CA chain verification failed') }
  return { hostName: p.hostName, cert, key, minVersion, control, photoService: p.photoService }
}

// Bind the prepared device identity to the protected ledger without logging secrets.
function hasTable (db, name) {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name))
}
function binding (config) {
  const p = config.publicR2
  if (p.credentialBinding !== undefined) {
    if (!/^[a-f0-9]{64}$/.test(p.credentialBinding)) fail('credential binding malformed')
    return p.credentialBinding
  }
  return sha(JSON.stringify([p.id, p.hostName, p.offlineOnly, p.controlKey, p.caSha256, config.devices[0].passwordHash]))
}
function registration (config) {
  const p = config.publicR2, id = p.id
  if (!present(config.db) && !present(p.authorityFile)) {
    if ([config.db, p.authorityFile].some(path => readdirSync(dirname(path)).length)) fail('empty new directories required')
    return { databaseState: 'not-created' }
  }
  if (!present(config.db) || !present(p.authorityFile) || present(p.authorityFile + '.lock')) fail('incomplete database/authority pair')
  privatePath(config.db)
  privatePath(p.authorityFile)
  const anchor = new PermitFileAnchor(p.authorityFile)
  const db = new DatabaseSync(config.db, { readOnly: true, timeout: 2000 })
  try {
    db.exec('PRAGMA query_only=ON; BEGIN')
    if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) fail('database integrity')
    const row = db.prepare('SELECT * FROM r2_permit_station WHERE device=?').get(id), tip = anchor.read(id)
    if (!row || !tip || row.revision !== tip.revision || row.digest !== tip.digest || row.digest !== readPermitDigest(db, id) ||
        db.prepare('SELECT count(*) AS n FROM r2_permit_station').get().n !== 1 || row.epoch !== p.enrollment.epoch ||
        row.generation !== p.enrollment.generation || row.mask !== p.enrollment.mask || row.command_floor !== 0 || row.review ||
        !db.prepare("SELECT 1 FROM r2_audit WHERE device=? AND event='public_identity' AND detail=?").get(id, binding(config))) fail('registration or authority mismatch')
    if (hasTable(db, 'station_accounts')) {
      const accountCount = db.prepare('SELECT count(*) AS n FROM station_accounts').get().n
      if (accountCount > 1) fail('unexpected persisted MQTT accounts')
      if (accountCount === 1) {
        const account = db.prepare('SELECT suffix,id,password_hash FROM station_accounts').get()
        const metadata = db.prepare('SELECT id FROM station_metadata WHERE id=?').get(id)
        if (account.suffix !== p.suffix || account.id !== id || account.password_hash !== config.devices[0].passwordHash || !metadata) fail('persisted MQTT identity mismatch')
      }
    }
    const device = db.prepare('SELECT next_id,blocked FROM r2_device WHERE device=?').get(id)
    if (device?.blocked) fail('station blocked')
    return { databaseState: 'registered', revision: row.revision, commandHigh: device ? device.next_id - 1 : row.command_floor, permitHigh: row.cursor - 1 }
  } finally { db.close() }
}
export function preflightPublic (config) {
  const files = runtime(config), d = config.devices[0]
  return { deviceId: d.id, hostname: files.hostName, offlineOnly: config.publicR2.offlineOnly, tlsMinimum: files.minVersion,
    mqttPort: config.mqtt.port, webBind: config.web.host, webPort: config.web.port,
    photoHttps: files.photoService ? { bind: files.photoService.host, port: files.photoService.port } : 'disabled',
    clientId: d.clientId,
    topics: { up: d.up, down: d.down, ack: ackTopic(d.up) }, ...registration(config), listenersStarted: false }
}

export function registerFreshSite (config, { approved = false } = {}) {
  if (approved !== true) fail('one-time registration approval required')
  const { control } = runtime(config), p = config.publicR2
  if (registration(config).databaseState !== 'not-created') fail('already registered')
  // Exclusive creation. Keep a partial pair for inspection on any failure.
  writeFileSync(config.db, '', { flag: 'wx', mode: 0o600 })
  createEmptyPermitAuthority(p.authorityFile)
  control.permits.anchor = new PermitFileAnchor(p.authorityFile)
  const store = new Store(config.db)
  try {
    const c = createControl(store, control)
    c.ledger.enroll(p.id, p.enrollment)
    c.ledger.transact(p.id, () => c.audit(p.id, 'server', null, 'public_identity', binding(config)))
    c.ledger.verify(p.id)
  } finally { store.close() }
  return preflightPublic(config)
}

export function openRegisteredStore (config) {
  const publicTls = runtime(config), p = config.publicR2
  if (registration(config).databaseState !== 'registered') fail('registration required')
  const control = publicTls.control
  control.permits.anchor = new PermitFileAnchor(p.authorityFile)
  const store = new Store(config.db)
  try {
    control.preparedControl = createControl(store, control)
    control.preparedControl.ledger.verify(p.id)
    if (publicTls.photoService) {
      control.photos = new PhotoStore(store.db, publicTls.photoService.directory, {
        stationBytes: publicTls.photoService.stationBytes,
        totalBytes: publicTls.photoService.totalBytes
      })
    }
    return { store, publicTls }
  } catch (error) { store.close(); throw error }
}
export async function startPublicCandidate (config, { approved = false, log = console.log } = {}) {
  if (approved !== true || config.publicR2.offlineOnly !== false || reserved(config.publicR2.hostName)) fail('live authorization and real DNS required')
  const { store, publicTls } = openRegisteredStore(config)
  let broker, web, photoHttps, simulationStore, simulation, simulationDemo, simulationTimer
  async function close () {
    clearInterval(simulationTimer)
    try { simulationDemo?.stop?.() } catch {}
    try { await photoHttps?.close() } finally {
      try { await web?.close() } finally { try { await broker?.close() } finally { try { simulationStore?.close() } finally { store.close() } } }
    }
  }
  try {
    broker = await startBroker({ config, store, publicTls, log })
    const simulationDb = resolve(config.web.simulationDb)
    if (simulationDb === resolve(config.db) || simulationDb.startsWith(resolve(config.db) + sep) || resolve(config.db).startsWith(simulationDb + sep)) fail('simulation database must be separate')
    const directory = dirname(simulationDb)
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const info = lstatSync(directory)
    if (!info.isDirectory() || info.isSymbolicLink()) fail('invalid simulation database directory')
    if (process.platform !== 'win32') chmodSync(directory, 0o700)
    try { const dbInfo = lstatSync(simulationDb); if (!dbInfo.isFile() || dbInfo.isSymbolicLink() || dbInfo.nlink !== 1) fail('invalid simulation database file') }
    catch (error) { if (error.code !== 'ENOENT') throw error }
    simulationStore = new Store(simulationDb)
    simulationDemo = createDemo(simulationStore, randomBytes(24).toString('hex'))
    simulation = simulationDemo.simulation
    const ids = new Set(broker.stations.list().map(s => s.id.toLowerCase()))
    if (virtualStations.some(s => ids.has(s.id.toLowerCase()))) fail('simulated station ID collides with a real station')
    simulationTimer = setInterval(() => {
      try { simulationDemo.tick(Date.now()) } catch (error) { clearInterval(simulationTimer); log(`virtual station simulator stopped: ${error.message}`) }
    }, 1000)
    simulationTimer.unref()
    web = await startWeb({ config, store, broker, simulation, log })
    if (publicTls.photoService) {
      photoHttps = createPhotoHttpsServer({
        tls: { cert: publicTls.cert, key: publicTls.key, minVersion: publicTls.minVersion, handshakeTimeout: 10000 },
        photos: broker.r2.photos,
        keyFor: publicTls.control.keyFor,
        epoch: config.publicR2.enrollment.epoch,
        host: publicTls.photoService.host,
        port: publicTls.photoService.port
      })
      const address = await photoHttps.listen()
      log(`R2 photo HTTPS listening ${address.address}:${address.port}`)
    }
    return { broker, web, photoHttps, store, close }
  } catch (error) { await close(); throw error }
}

function prepare (x, paths) {
  const config = buildPublicConfig(x), check = preflightPublic(config)
  if (check.databaseState !== 'not-created') fail('new site required')
  const p = config.publicR2, d = config.devices[0]
  const device = { device_id: d.id, username: d.username, client_id: d.clientId, password: x.devicePassword,
    mqtt_host: p.hostName, mqtt_port: 8883, mqtt_tls: true, tls_min_version: '1.2', ca_certificate_pem: readFileSync(p.deviceCaFile, 'utf8'),
    ca_sha256: p.caSha256, up: d.up, down: d.down, ack: ackTopic(d.up), qos: 1, clean: true, retain: false, will: false, keepalive_s: 60, offline_only: p.offlineOnly,
    control_key_hex: p.controlKey, state_epoch_hex: x.epoch, review_generation: x.generation, review_mask: x.mask,
    command_high: x.commandHigh, permit_high: x.permitHigh }
  const web = { web_user: x.webUser, web_password: x.webPassword, browser_origin: 'http://127.0.0.1:13381',
    control_page: `/station/control?id=${d.id}` }
  for (const path of paths) {
    privatePath(dirname(path), true)
    if (present(path) || [config.db, p.authorityFile].some(file => !relative(dirname(file), realpathSync(dirname(path))))) fail('use new outputs outside storage')
  }
  const made = []
  try {
    for (const [i, value] of [config, device, web].entries()) {
      writeFileSync(paths[i], JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
      made.push(paths[i])
    }
  } catch (error) {
    for (const path of made) unlinkSync(path)
    throw error
  }
  return check
}
async function main ([mode, path, ...outputs]) {
  if (!path || outputs.length !== (mode === '--prepare' ? 3 : 0)) fail('invalid arguments')
  privatePath(path)
  const input = JSON.parse(readFileSync(path, 'utf8'))
  if (mode === '--prepare') return prepare(input, outputs.map(file => resolve(file)))
  if (mode === '--check') return preflightPublic(input)
  if (mode === '--register-after-owner-authorization') return registerFreshSite(input, { approved: true })
  if (mode !== '--start-after-user-authorization') fail('unknown mode')
  const service = await startPublicCandidate(input, { approved: true })
  let stopping = false
  async function stop () {
    if (stopping) return
    stopping = true
    await service.close()
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  return { started: true }
}
if (import.meta.main) {
  try { console.log(JSON.stringify(await main(process.argv.slice(2)))) } catch (error) {
    console.error(error.message?.startsWith('R2_PUBLIC:') ? error.message : 'R2_PUBLIC: private input, TLS or storage check failed')
    process.exitCode = 1
  }
}

// Competition entry point. One new station, one empty directory per store.
// No probe database path, snapshot, migration or automatic re-enrollment.
//
// 2026-12-19 多站点补丁（为“一言仿真站”接入线上 R2 站点而加）：
//   · publicR2.sites 列出全部 R2 站点；缺省时与原单站点行为完全一致。
//   · 每个站点有独立的控制密钥、许可登记（enrollment）与身份绑定。
//   · 新增 --enroll-site-after-owner-authorization <config> <siteId>：
//     在已登记的站点旁追加登记一个新站点，不触碰既有站点的登记、水位与审计。
//   · 照片 HTTPS 仍只支持单站点（多站点时拒绝启动，避免共用状态代号）。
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

// ---------------- 多站点：站点表与逐站校验 ----------------
const SITE_KEYS = ['id', 'suffix', 'controlKey', 'enrollment', 'credentialBinding']
const validKey = key => typeof key === 'string' && /^[a-f0-9]{64}$/.test(key) && !/^0+$/.test(key) &&
  !Buffer.from(key, 'hex').every((v, i) => v === i)
function validEnrollment (e) {
  return Boolean(e) && typeof e === 'object' && !Array.isArray(e) && Object.keys(e).length === 5 &&
    /^[a-f0-9]{32}$/.test(e.epoch) && !/^0+$/.test(e.epoch) && Number.isInteger(e.generation) && e.generation >= 1 &&
    [0, 1, 3].includes(e.mask) && Number.isInteger(e.high) && e.high >= 0 && Number.isInteger(e.highestN) && e.highestN >= 0
}
/** 全部 R2 站点。publicR2.sites 缺省时就是原来的单站点，行为不变。 */
function sitesOf (config) {
  const p = config.publicR2
  if (p.sites === undefined) {
    return [{ id: p.id, suffix: p.suffix, controlKey: p.controlKey, enrollment: p.enrollment, credentialBinding: p.credentialBinding }]
  }
  if (!Array.isArray(p.sites) || !p.sites.length || p.sites.length > 8) fail('invalid site list')
  const ids = new Set()
  const sites = p.sites.map(site => {
    if (!site || typeof site !== 'object' || Array.isArray(site) || Object.keys(site).some(k => !SITE_KEYS.includes(k)) ||
        !/^[a-z0-9]{3,10}$/.test(site.suffix) || site.suffix === 'demo' || site.id !== `ws_dev_${site.suffix}` ||
        ids.has(site.id) || !validKey(site.controlKey) || !validEnrollment(site.enrollment) ||
        (site.credentialBinding !== undefined && !/^[a-f0-9]{64}$/.test(site.credentialBinding))) fail('invalid site entry')
    ids.add(site.id)
    return { id: site.id, suffix: site.suffix, controlKey: site.controlKey, enrollment: site.enrollment, credentialBinding: site.credentialBinding }
  })
  // 原有单站点字段必须与首站一致，保持既有语义与校验。
  const first = sites[0]
  if (p.id !== first.id || p.suffix !== first.suffix || p.controlKey !== first.controlKey ||
      JSON.stringify(p.enrollment) !== JSON.stringify(first.enrollment) ||
      (p.credentialBinding ?? null) !== (first.credentialBinding ?? null)) fail('legacy public identity must match the first site')
  return sites
}
const deviceOf = (config, id) => config.devices.find(d => d.id === id)
const sameRights = (actual, expected) => Boolean(actual) && typeof actual === 'object' && !Array.isArray(actual) &&
  Object.keys(actual).length === Object.keys(expected).length &&
  Object.entries(expected).every(([id, list]) => Array.isArray(actual[id]) && actual[id].length === list.length &&
    actual[id].every((v, i) => v === list[i]))

function runtime (config) {
  validateConfig(config)
  const p = config.publicR2, user = config.web.users[0]
  checkIdentity(p)
  const sites = sitesOf(config)
  const expectedRights = p.photoService ? photoRights : rights
  const expectedR2 = Object.fromEntries(sites.map(s => [s.id, [...expectedRights]]))
  const hashes = sites.map(s => deviceOf(config, s.id)?.passwordHash)
  if (config.mqtt.host !== '0.0.0.0' || config.web.unifiedUi !== true || !isAbsolute(config.web.simulationDb) ||
      config.web.users.length !== 1 || user.role !== 'simulator' || user.username === p.id ||
      !sameRights(user.r2, expectedR2) || !hashFormat.test(user.passwordHash) ||
      hashes.some(h => !h || !hashFormat.test(h) || h === user.passwordHash) ||
      sites.some(s => deviceOf(config, s.id)?.g2 !== true) || new Set(hashes).size !== hashes.length) fail('invalid public ACL')
  const keys = new Map(sites.map(s => [s.id, Buffer.from(s.controlKey, 'hex')]))
  const control = { keyFor: id => keys.get(id) ?? null, permits: { sites: sites.map(s => s.id) } }
  publicPolicy(config, control)
  isolatedPaths(config.db, p.authorityFile)
  const simulationDb = resolve(config.web.simulationDb)
  if (simulationDb === resolve(config.db) || simulationDb.startsWith(resolve(config.db) + sep) || resolve(config.db).startsWith(simulationDb + sep) ||
      simulationDb === resolve(p.authorityFile) || simulationDb.startsWith(resolve(p.authorityFile) + sep) || resolve(p.authorityFile).startsWith(simulationDb + sep)) fail('simulation database must be isolated')
  if (p.photoService) {
    if (sites.length > 1) fail('photo HTTPS supports a single site')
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
function binding (config, site) {
  if (site.credentialBinding !== undefined) {
    if (!/^[a-f0-9]{64}$/.test(site.credentialBinding)) fail('credential binding malformed')
    return site.credentialBinding
  }
  const p = config.publicR2
  return sha(JSON.stringify([site.id, p.hostName, p.offlineOnly, site.controlKey, p.caSha256, deviceOf(config, site.id).passwordHash]))
}
/** 单个站点在只读事务内的登记核对：数据库行、独立锚点、摘要、登记参数、身份绑定与封禁状态。 */
function checkRegistered (db, anchor, config, site) {
  const row = db.prepare('SELECT * FROM r2_permit_station WHERE device=?').get(site.id), tip = anchor.read(site.id)
  if (!row || !tip || row.revision !== tip.revision || row.digest !== tip.digest || row.digest !== readPermitDigest(db, site.id) ||
      row.epoch !== site.enrollment.epoch || row.generation !== site.enrollment.generation || row.mask !== site.enrollment.mask ||
      row.command_floor !== 0 || row.review ||
      !db.prepare("SELECT 1 FROM r2_audit WHERE device=? AND event='public_identity' AND detail=?").get(site.id, binding(config, site))) fail('registration or authority mismatch')
  const device = db.prepare('SELECT next_id,blocked FROM r2_device WHERE device=?').get(site.id)
  if (device?.blocked) fail('station blocked')
  return { id: site.id, revision: row.revision, digest: row.digest, commandHigh: device ? device.next_id - 1 : row.command_floor, permitHigh: row.cursor - 1 }
}
function registration (config) {
  const p = config.publicR2, sites = sitesOf(config)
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
    const registered = sites.map(site => checkRegistered(db, anchor, config, site))
    if (db.prepare('SELECT count(*) AS n FROM r2_permit_station').get().n !== sites.length) fail('registration or authority mismatch')
    if (hasTable(db, 'station_accounts')) {
      const accounts = db.prepare('SELECT suffix,id,password_hash FROM station_accounts').all()
      if (accounts.length > sites.length) fail('unexpected persisted MQTT accounts')
      for (const account of accounts) {
        const site = sites.find(s => s.id === account.id)
        if (!site || account.suffix !== site.suffix || account.password_hash !== deviceOf(config, site.id).passwordHash ||
            !db.prepare('SELECT id FROM station_metadata WHERE id=?').get(site.id)) fail('persisted MQTT identity mismatch')
      }
    }
    return { databaseState: 'registered', sites: registered, ...registered[0] }
  } finally { db.close() }
}
export function preflightPublic (config) {
  const files = runtime(config), d = config.devices[0]
  return { deviceId: d.id, hostname: files.hostName, offlineOnly: config.publicR2.offlineOnly, tlsMinimum: files.minVersion,
    mqttPort: config.mqtt.port, webBind: config.web.host, webPort: config.web.port,
    photoHttps: files.photoService ? { bind: files.photoService.host, port: files.photoService.port } : 'disabled',
    clientId: d.clientId,
    topics: { up: d.up, down: d.down, ack: ackTopic(d.up) },
    sites: sitesOf(config).map(s => s.id), ...registration(config), listenersStarted: false }
}

export function registerFreshSite (config, { approved = false } = {}) {
  if (approved !== true) fail('one-time registration approval required')
  const { control } = runtime(config), p = config.publicR2, sites = sitesOf(config)
  if (registration(config).databaseState !== 'not-created') fail('already registered')
  // Exclusive creation. Keep a partial pair for inspection on any failure.
  writeFileSync(config.db, '', { flag: 'wx', mode: 0o600 })
  createEmptyPermitAuthority(p.authorityFile)
  control.permits.anchor = new PermitFileAnchor(p.authorityFile)
  const store = new Store(config.db)
  try {
    const c = createControl(store, control)
    for (const site of sites) {
      c.ledger.enroll(site.id, site.enrollment)
      c.ledger.transact(site.id, () => c.audit(site.id, 'server', null, 'public_identity', binding(config, site)))
      c.ledger.verify(site.id)
    }
  } finally { store.close() }
  return preflightPublic(config)
}

/**
 * 在已登记站点旁追加登记一个新站点（需所有者一次性授权）。
 * 既有站点的登记行、锚点、修订号、摘要、命令水位与审计都不改；新站点必须是首次登记。
 */
export function enrollSite (config, targetId, { approved = false } = {}) {
  if (approved !== true) fail('one-time enrollment approval required')
  const { control } = runtime(config), p = config.publicR2, sites = sitesOf(config)
  const target = sites.find(s => s.id === targetId)
  if (!target) fail('unknown site')
  if (!present(config.db) || !present(p.authorityFile) || present(p.authorityFile + '.lock')) fail('incomplete database/authority pair')
  privatePath(config.db)
  privatePath(p.authorityFile)
  const anchor = new PermitFileAnchor(p.authorityFile)
  const others = sites.filter(s => s.id !== targetId)
  let before
  const db = new DatabaseSync(config.db, { readOnly: true, timeout: 2000 })
  try {
    db.exec('PRAGMA query_only=ON; BEGIN')
    if (db.prepare('PRAGMA integrity_check').get().integrity_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) fail('database integrity')
    before = others.map(site => checkRegistered(db, anchor, config, site))
    if (db.prepare('SELECT 1 FROM r2_permit_station WHERE device=?').get(targetId) || anchor.read(targetId) !== null) fail('site already enrolled')
    if (db.prepare('SELECT count(*) AS n FROM r2_permit_station').get().n !== others.length) fail('unexpected permit stations')
  } finally { db.close() }
  control.permits.anchor = anchor
  const store = new Store(config.db)
  try {
    const c = createControl(store, control)
    for (const o of others) c.ledger.verify(o.id)
    c.ledger.enroll(targetId, target.enrollment)
    c.ledger.transact(targetId, () => c.audit(targetId, 'server', null, 'public_identity', binding(config, target)))
    c.ledger.verify(targetId)
    for (const o of before) {
      const now = c.ledger.verify(o.id)
      if (now.revision !== o.revision || now.digest !== o.digest) fail('existing site changed during enrollment')
    }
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
    for (const site of sitesOf(config)) control.preparedControl.ledger.verify(site.id)
    if (publicTls.photoService) {
      control.photos = new PhotoStore(store.db, publicTls.photoService.directory, {
        stationBytes: publicTls.photoService.stationBytes,
        totalBytes: publicTls.photoService.totalBytes
      })
    }
    return { store, publicTls }
  } catch (error) {
    store.close()
    throw error
  }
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
        epoch: config.publicR2.enrollment.epoch,   // 与线上原版保持一致（照片服务当前未启用）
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
  const expected = mode === '--prepare' ? 3 : mode === '--enroll-site-after-owner-authorization' ? 1 : 0
  if (!path || outputs.length !== expected) fail('invalid arguments')
  privatePath(path)
  const input = JSON.parse(readFileSync(path, 'utf8'))
  if (mode === '--prepare') return prepare(input, outputs.map(file => resolve(file)))
  if (mode === '--check') return preflightPublic(input)
  if (mode === '--register-after-owner-authorization') return registerFreshSite(input, { approved: true })
  if (mode === '--enroll-site-after-owner-authorization') return enrollSite(input, outputs[0], { approved: true })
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

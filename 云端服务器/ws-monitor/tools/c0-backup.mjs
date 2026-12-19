// From /opt/ws-monitor as wsmon: runtime/bin/node --input-type=module - [preflight|backup|verify ID]
// No application imports: this file can be supplied on stdin, including for a rollback rehearsal.
import fs from 'node:fs'
import { userInfo } from 'node:os'
import { basename, dirname, isAbsolute, join, posix, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createHash, hash } from 'node:crypto'
import { DatabaseSync, backup } from 'node:sqlite'

const ROOT = '/opt/ws-monitor'
const CONFIG = 'config/config.json', DB = 'data/ws-monitor.db', UNIT = 'ws-monitor.service'
const MANIFEST = 'manifest.json', SEAL = 'manifest.sha256'
const TABLES = ['messages', 'readings', 'location_events', 'location_status']
const privateFile = { mode: 0o600, flag: 'wx', flush: true }
const privateDir = { mode: 0o700 }

class Failure extends Error {}
function check (ok, reason) {
  if (!ok) throw new Failure(reason)
}

function directory (path) {
  const stat = fs.lstatSync(path)
  check(stat.isDirectory() && fs.realpathSync(path) === path, 'unsafe directory')
  return stat
}

function regular (path) {
  const stat = fs.lstatSync(path)
  check(stat.isFile() && stat.nlink === 1, 'unsafe file')
  fs.accessSync(path, fs.constants.R_OK)
  return stat
}

function file (root, name, path = join(root, name)) {
  const stat = regular(path)
  return { name, path, size: stat.size, executable: name.startsWith('app/') && Boolean(stat.mode & 0o100) }
}

// Only npm's relative bin links, pointing directly to an inventoried regular file.
// Never follow a link to discover its target or to copy its contents.
export function binTarget (name, link) {
  const target = link.replaceAll(sep, '/')
  check(name.startsWith('app/node_modules/') && /\/node_modules\/\.bin\/[^/]+$/.test(name) &&
    !isAbsolute(link) && posix.normalize(target) === target, 'unsafe link')
  const dest = posix.join(posix.dirname(name), target)
  check(dest.startsWith('app/node_modules/'), 'unsafe link')
  return dest
}

// A live tree has an external user unit and its DB is handled only by SQLite.
// A snapshot has a closed set of top-level entries; no WAL or journal is accepted.
function inventory (root, service) {
  for (const name of ['app', 'config', 'data']) directory(join(root, name))
  if (service) directory(dirname(service))
  const items = [file(root, CONFIG), file(root, UNIT, service)]
  if (!service) {
    check(fs.readdirSync(root).every(n => ['app', 'config', 'data', UNIT, MANIFEST, SEAL].includes(n)) &&
      ['data', 'config'].every(n => fs.readdirSync(join(root, n)).length === 1), 'unexpected snapshot entry')
    items.push(file(root, DB))
  }
  function walk (name) {
    const path = join(root, name)
    const stat = fs.lstatSync(path)
    if (stat.isDirectory()) {
      items.push({ name, dir: true })
      for (const child of fs.readdirSync(path).sort()) walk(`${name}/${child}`)
    } else if (stat.isSymbolicLink()) {
      items.push({ name, link: fs.readlinkSync(path) })
    } else {
      items.push(file(root, name))
    }
  }
  walk('app')
  const files = new Set(items.filter(i => i.path).map(i => i.name))
  for (const { name, link } of items) {
    if (link) check(files.has(binTarget(name, link)), 'missing bin target')
  }
  return items
}

function features (items, root) {
  const files = new Map(items.map(i => [i.name, i.path]))
  const text = name => fs.readFileSync(files.get(name), 'utf8')
  const pkg = JSON.parse(text('app/package.json'))
  check(pkg.name === 'ws-monitor' && typeof pkg.version === 'string' && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(pkg.version) &&
    ['server.js', 'package-lock.json', 'lib/store.js', 'lib/broker.js', 'lib/config.js', 'lib/web.js']
      .every(name => files.get(`app/${name}`)), 'unexpected app')
  check(pkg.dependencies?.aedes && Object.keys(pkg.dependencies).every(name =>
    files.get(`app/node_modules/${name}/package.json`)), 'missing runtime dependency')
  const config = JSON.parse(text(CONFIG))
  check(config.db === join(root, DB) && Array.isArray(config.devices) && config.devices.length, 'unexpected config')
  const unit = text(UNIT)
  check(unit.includes(`WorkingDirectory=${join(root, 'app')}`) && unit.includes(join(root, 'app/server.js')) &&
    unit.includes(join(root, CONFIG)), 'unexpected service')
  const storeSource = text('app/lib/store.js')
  return { version: pkg.version, stations: !!files.get('app/lib/stations.js'), dashboard: !!files.get('app/lib/dashboard.js'),
    g21: storeSource.includes('location_samples'), soil: !!files.get('app/lib/soil.js'),
    storeSha256: hash('sha256', storeSource) }
}

function space (base, items, extra = 0, copies = 1) {
  fs.accessSync(base, fs.constants.W_OK | fs.constants.X_OK)
  const { bavail, bsize } = fs.statfsSync(base)
  const bytes = items.reduce((sum, item) => sum + (item.size ?? 0) + bsize, extra)
  const required = copies * bytes + 64 * 1024 ** 2
  check(bavail * bsize >= required, 'insufficient space')
  return { available: bavail * bsize, required }
}

function sourceInfo (path) {
  const { size } = regular(path)
  // Opening even a read-only WAL database can create missing -wal/-shm files.
  // Preflight reads just the header, and a detached WAL source is not eligible.
  const header = Buffer.alloc(20)
  const fd = fs.openSync(path, 'r')
  try { fs.readSync(fd, header) } finally { fs.closeSync(fd) }
  check(header.toString('latin1', 0, 16) === 'SQLite format 3\0' &&
    [1, 2].includes(header[18]) && header[18] === header[19], 'invalid SQLite header')
  const present = suffix => fs.lstatSync(path + suffix, { throwIfNoEntry: false })
  const wal = header[18] === 2
  check(!present('-journal') && !!present('-wal') === wal && !!present('-shm') === wal, 'unsafe SQLite sidecars')
  if (wal) check(regular(path + '-shm').size >= 32768, 'incomplete WAL index')
  return { wal, bytes: size + (wal ? regular(path + '-wal').size : 0) }
}

async function onlineCopy (source, dest) {
  fs.writeFileSync(dest, '', privateFile)
  sourceInfo(source)
  const db = new DatabaseSync(source, { readOnly: true, timeout: 2000 })
  try {
    db.exec('PRAGMA query_only=ON; BEGIN')
    db.prepare('SELECT count(*) FROM sqlite_schema').get() // pin one committed view, including WAL
    await backup(db, dest)
  } finally { db.close() }
}

function copy (items, to) {
  for (const dir of ['config', 'data']) fs.mkdirSync(join(to, dir), privateDir)
  for (const item of items) {
    const dst = join(to, item.name)
    if (item.dir) fs.mkdirSync(dst, privateDir)
    else if (item.link) fs.symlinkSync(item.link, dst)
    else {
      fs.copyFileSync(item.path, dst, fs.constants.COPYFILE_EXCL)
      fs.chmodSync(dst, item.executable ? 0o700 : 0o600)
    }
  }
}

function manifest (items, version) {
  const buffer = Buffer.allocUnsafe(128 * 1024)
  const files = items.map(({ name, path, link, dir, executable }) => {
    if (dir) return { name, dir }
    if (link) return { name, symlinkSha256: hash('sha256', link) }
    const h = createHash('sha256')
    const fd = fs.openSync(path, 'r')
    try {
      let n
      while ((n = fs.readSync(fd, buffer))) h.update(buffer.subarray(0, n))
    } finally { fs.closeSync(fd) }
    return { name, executable, sha256: h.digest('hex') }
  })
  files.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)
  return JSON.stringify({ format: 'ws-monitor/C0/1', ...version, files }, null, 2) + '\n'
}

function seal (text) {
  return `${hash('sha256', text)}  ${MANIFEST}\n`
}

function checkDatabase (path, version) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    check(db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok', 'integrity check failed')
    check(!db.prepare('PRAGMA foreign_key_check').get(), 'foreign key check failed')
    const table = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
    check(TABLES.every(name => table.get(name)), 'missing business table')
    // Old G2 has neither sampling table. A rollback can leave a complete
    // newer schema behind, but a partial group is never a healthy snapshot.
    for (const [required, names] of [
      [version.g21, ['location_tasks', 'location_samples']],
      [version.soil, ['soil_batches', 'soil_index']]
    ]) {
      const found = names.filter(name => table.get(name)).length
      check(found === names.length || (!required && found === 0), 'missing business table')
    }
  } finally { db.close() }
}

// Rebuild the manifest from the restored files, not from paths supplied in JSON.
// SQLite may create auxiliary files here, never inside a completed snapshot.
function rehearse (root, snapshot, expectedSeal) {
  const read = name => fs.readFileSync(file(snapshot, name).path, 'utf8')
  const text = read(MANIFEST)
  check(seal(text) === (expectedSeal ?? read(SEAL)), 'manifest checksum mismatch')
  const items = inventory(snapshot)
  space(dirname(snapshot), items)
  const temp = fs.mkdtempSync(join(dirname(snapshot), '.restore-'))
  try {
    copy(items, temp)
    const restored = inventory(temp)
    const version = features(restored, root)
    check(manifest(restored, version) === text, 'snapshot checksum mismatch')
    checkDatabase(join(temp, DB), version)
    return version
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }
}

async function run ({ root, service }, [mode = 'preflight', id, ...extra]) {
  check(['preflight', 'backup', 'verify'].includes(mode) && !extra.length &&
    (mode === 'verify' ? /^c0-\d{17}-[a-zA-Z0-9]{6}$/.test(id) : id === undefined), 'invalid arguments')
  check(isAbsolute(root) && resolve(root) === root, 'invalid root')
  directory(root)
  const base = join(root, 'backups')
  const exists = fs.lstatSync(base, { throwIfNoEntry: false })
  if (exists) {
    const stat = directory(base)
    check(!process.getuid || (stat.uid === process.getuid() && !(stat.mode & 0o022)), 'unsafe backups directory')
  }
  if (mode === 'verify') {
    const snapshot = join(base, id)
    directory(snapshot)
    return { mode, id, ...rehearse(root, snapshot) }
  }

  check(isAbsolute(service), 'invalid service path')
  const items = inventory(root, service)
  const version = features(items, root)
  const source = join(root, DB)
  const { wal, bytes } = sourceInfo(source)
  const disk = space(exists ? base : root, items, bytes, 2)
  if (mode === 'preflight') return { mode, ...version, wal, ...disk }

  if (!exists) fs.mkdirSync(base, privateDir)
  const stamp = new Date().toISOString().replace(/\D/g, '')
  const snapshot = fs.mkdtempSync(join(base, `c0-${stamp}-`))
  try {
    copy(items, snapshot)
    await onlineCopy(source, join(snapshot, DB))
    // Compare the restored payload against the original static files and the online DB image.
    const text = manifest([...inventory(root, service), file(snapshot, DB)], version)
    fs.writeFileSync(join(snapshot, MANIFEST), text, privateFile)
    rehearse(root, snapshot, seal(text))
    fs.writeFileSync(join(snapshot, SEAL), seal(text), privateFile) // last: completion marker
    return { mode, id: basename(snapshot), ...version, wal }
  } catch (error) {
    fs.rmSync(snapshot, { recursive: true, force: true })
    throw error
  }
}

export async function runC0 (paths, args = []) {
  try { return await run(paths, args) } catch (error) {
    // Parser, filesystem and SQLite diagnostics may contain data, filenames or SQL.
    if (error instanceof Failure) throw error
    throw new Failure('input, copy or SQLite failure')
  }
}

if (import.meta.main ?? (process.argv[1] === '-' || (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url))) {
  try {
    check(process.platform === 'linux' && process.cwd() === ROOT && parseInt(process.versions.node) >= 24, 'wrong host context')
    const { username, uid, homedir } = userInfo()
    check(username === 'wsmon' && uid !== 0 && uid === process.getuid() && uid === process.geteuid(), 'wrong account')
    const service = join(homedir, '.config/systemd/user', UNIT)
    const result = await runC0({ root: ROOT, service }, process.argv.slice(2))
    console.log(JSON.stringify({ ok: true, ...result }))
  } catch (error) {
    console.error(`C0 failed: ${error instanceof Failure ? error.message : 'environment error'}`)
    process.exitCode = 1
  }
}

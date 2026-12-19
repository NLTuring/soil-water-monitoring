import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { hash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { spawnSync } from 'node:child_process'
import { binTarget, runC0 } from '../tools/c0-backup.mjs'

const DB = 'data/ws-monitor.db', CONFIG = 'config/config.json', UNIT = 'ws-monitor.service'
const secret = 'synthetic-not-for-output'
const digest = path => hash('sha256', fs.readFileSync(path))

function fixture (t, wal = true) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'wsmon-c0-'))
  const root = join(dir, 'ws-monitor'), service = join(dir, UNIT)
  const db = join(root, DB), base = join(root, 'backups')
  let writer
  t.after(() => {
    if (writer?.isOpen) writer.close()
    fs.rmSync(dir, { recursive: true, force: true })
  })
  for (const name of ['app/lib', 'app/node_modules/.bin', 'app/node_modules/pkg', 'config', 'data']) {
    fs.mkdirSync(join(root, name), { recursive: true })
  }
  for (const name of ['server.js', 'lib/config.js', 'lib/store.js', 'lib/broker.js', 'lib/web.js', 'node_modules/pkg/bin.js']) {
    fs.writeFileSync(join(root, 'app', name), 'throw Error("do not run app")', { mode: 0o700 })
  }
  fs.mkdirSync(join(root, 'app/node_modules/aedes'))
  fs.writeFileSync(join(root, 'app/node_modules/aedes/package.json'), '{}')
  fs.writeFileSync(join(root, 'app/package.json'), JSON.stringify({ name: 'ws-monitor', version: '0.1.0', dependencies: { aedes: '1.2.0' } }))
  fs.writeFileSync(join(root, 'app/package-lock.json'), '{}')
  fs.writeFileSync(join(root, CONFIG), JSON.stringify({ db, devices: [{ passwordHash: secret }] }))
  fs.writeFileSync(service, `[Service]\nWorkingDirectory=${join(root, 'app')}\nExecStart=node ${join(root, 'app/server.js')} ${join(root, CONFIG)}\n`)
  writer = new DatabaseSync(db)
  if (wal) writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0')
  for (const name of ['messages', 'readings', 'location_events', 'location_tasks', 'location_samples', 'location_status']) {
    writer.exec(`CREATE TABLE ${name}(id INTEGER PRIMARY KEY, payload TEXT)`)
  }
  writer.prepare('INSERT INTO readings VALUES (1, ?)').run(secret)
  const run = (...args) => runC0({ root, service }, args)
  return { dir, root, base, db, writer, service, run }
}

test('default preflight reads without opening SQLite or creating backups; CLI rejects other contexts', async t => {
  const { root, db, base, dir, run } = fixture(t)
  const before = [db, db + '-wal', db + '-shm'].map(digest)
  const result = await run()
  assert.equal(result.mode, 'preflight')
  assert.equal(result.wal, true)
  assert.equal(result.version, '0.1.0')
  assert.equal(result.stations, false)
  assert.ok(result.required > fs.statSync(db).size && result.available >= result.required)
  assert.ok(!JSON.stringify(result).includes(secret))
  for (const args of [['other'], ['backup', 'path'], ['verify', '../app'], ['verify']]) {
    await assert.rejects(run(...args), /invalid arguments/)
  }
  const child = spawnSync(process.execPath, ['--input-type=module', '-', 'backup'], {
    cwd: root, input: fs.readFileSync(new URL('../tools/c0-backup.mjs', import.meta.url)), encoding: 'utf8'
  })
  assert.equal(child.status, 1)
  assert.match(child.stderr, /wrong host context/)
  assert.ok(!child.stderr.includes(dir) && !child.stdout)
  assert.deepEqual([db, db + '-wal', db + '-shm'].map(digest), before)
  assert.equal(fs.existsSync(base), false)
})

test('live WAL: committed data only, private independent snapshots, no overwrite or source checkpoint', async t => {
  const { writer, db, base, root, service, run, dir } = fixture(t)
  fs.writeFileSync(join(root, 'app/lib/stations.js'), '// feature')
  writer.exec('BEGIN; INSERT INTO readings(id) VALUES(2)')
  const before = [db, db + '-wal'].map(digest)
  const first = await run('backup')
  assert.deepEqual([db, db + '-wal'].map(digest), before)
  assert.equal(first.stations, true)
  writer.exec('COMMIT')
  const second = await run('backup')
  assert.notEqual(first.id, second.id)
  assert.deepEqual(fs.readdirSync(base).sort(), [first.id, second.id].sort())
  for (const [i, info] of [first, second].entries()) {
    const path = join(base, info.id)
    assert.deepEqual(fs.readdirSync(join(path, 'data')), ['ws-monitor.db'])
    assert.equal(digest(join(path, CONFIG)), digest(join(root, CONFIG)))
    assert.equal(digest(join(path, UNIT)), digest(service))
    assert.equal(fs.readFileSync(join(path, 'manifest.sha256'), 'utf8'), `${digest(join(path, 'manifest.json'))}  manifest.json\n`)
    assert.ok(!fs.readFileSync(join(path, 'manifest.json'), 'utf8').includes(secret))
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(path).mode & 0o777, 0o700)
      for (const file of [CONFIG, UNIT, DB, 'manifest.json', 'manifest.sha256']) {
        assert.equal(fs.statSync(join(path, file)).mode & 0o777, 0o600)
      }
    }
    const temp = join(dir, `test-${i}.db`)
    fs.copyFileSync(join(path, DB), temp)
    const restored = new DatabaseSync(temp, { readOnly: true })
    try { assert.equal(restored.prepare('SELECT count(*) AS n FROM readings').get().n, i + 1) } finally { restored.close() }
  }
  writer.close()
  fs.unlinkSync(service)
  fs.rmSync(join(root, 'data'), { recursive: true })
  const result = await run('verify', first.id)
  assert.ok(!JSON.stringify([first, second, result]).includes(secret))
  assert.deepEqual(fs.readdirSync(join(base, first.id, 'data')), ['ws-monitor.db'])
  assert.equal(fs.readdirSync(base).length, 2)
})

test('C0 accepts pre-sample G2, requires both sampling tables with G2.1 and both S1 tables with S1', async t => {
  const { root, writer, run } = fixture(t)
  writer.exec('DROP TABLE location_samples; DROP TABLE location_tasks')
  const g2 = await run('backup')
  assert.equal(g2.g21, false)
  assert.equal((await run('verify', g2.id)).storeSha256, g2.storeSha256)
  fs.writeFileSync(join(root, 'app/lib/store.js'), '// location_samples')
  await assert.rejects(run('backup'), /missing business table/)
  writer.exec('CREATE TABLE location_samples(id); CREATE TABLE location_tasks(id)')
  assert.equal((await run('backup')).g21, true)
  fs.writeFileSync(join(root, 'app/lib/soil.js'), '// S1')
  await assert.rejects(run('backup'), /missing business table/)
  writer.exec('CREATE TABLE soil_batches(id); CREATE TABLE soil_index(id)')
  assert.equal((await run('backup')).soil, true)
})

test('verify rejects tampering, extra files and missing or altered completion checksum; no restore debris', async t => {
  const { base, run } = fixture(t, false)
  const { id } = await run('backup')
  const path = join(base, id)
  for (const name of ['app/lib/web.js', CONFIG, UNIT, DB, 'manifest.json', 'manifest.sha256']) {
    const file = join(path, name), original = fs.readFileSync(file)
    fs.appendFileSync(file, ' ')
    await assert.rejects(run('verify', id))
    fs.writeFileSync(file, original)
  }
  const extra = join(path, DB + '-wal')
  fs.writeFileSync(extra, '')
  await assert.rejects(run('verify', id), /unexpected snapshot/)
  fs.unlinkSync(extra)
  fs.unlinkSync(join(path, 'manifest.sha256'))
  await assert.rejects(run('verify', id))
  assert.deepEqual(fs.readdirSync(base), [id])
})

test('no sidecar creation for closed WAL; malformed config and bad service are not disclosed', async t => {
  const { db, root, base, service, writer, run } = fixture(t)
  writer.close()
  for (const mode of ['preflight', 'backup']) await assert.rejects(run(mode), /sidecars/)
  assert.deepEqual(fs.readdirSync(join(root, 'data')), ['ws-monitor.db'])
  const config = join(root, CONFIG), valid = fs.readFileSync(config)
  fs.writeFileSync(config, `{${secret}`)
  await assert.rejects(run('backup'), e => !String(e).includes(secret) && !String(e).includes(root))
  fs.writeFileSync(config, valid)
  fs.writeFileSync(service, secret)
  await assert.rejects(run(), /unexpected service$/)
  assert.equal(fs.existsSync(base), false)
  assert.ok(fs.statSync(db).size > 0)
})

test('insufficient space, missing table and damaged DB fail closed, preserving earlier backups', async t => {
  const { writer, db, run, base } = fixture(t, false)
  const { id } = await run('backup')
  const statfs = t.mock.method(fs, 'statfsSync', () => ({ bavail: 0, bsize: 4096 }))
  await assert.rejects(run('backup'), /insufficient space/)
  statfs.mock.restore()
  writer.exec('DROP TABLE location_samples')
  await assert.rejects(run('backup'), /missing business table/)
  writer.close()
  fs.truncateSync(db, 100)
  const broken = digest(db)
  await assert.rejects(run('backup'))
  assert.equal(digest(db), broken)
  assert.deepEqual(fs.readdirSync(base), [id])
  await run('verify', id)
})

test('integrity_check catches a copied but corrupt data page, even with a matching manifest', async t => {
  const { db, writer, run, base } = fixture(t, false)
  const { rootpage } = writer.prepare("SELECT rootpage FROM sqlite_schema WHERE name='readings'").get()
  const { page_size: size } = writer.prepare('PRAGMA page_size').get()
  writer.close()
  const fd = fs.openSync(db, 'r+')
  try { fs.writeSync(fd, Buffer.alloc(1), 0, 1, (rootpage - 1) * size) } finally { fs.closeSync(fd) }
  await assert.rejects(run('backup'), /integrity check failed/)
  assert.deepEqual(fs.readdirSync(base), [])
})

test('missing runtime packages are rejected before snapshot creation', async t => {
  const { root, run, base } = fixture(t)
  fs.unlinkSync(join(root, 'app/node_modules/aedes/package.json'))
  await assert.rejects(run('backup'), /missing runtime dependency/)
  assert.equal(fs.existsSync(base), false)
})

test('refuses linked source directories, backup root and hard-linked files', async t => {
  const { root, base, dir, db, service, run } = fixture(t)
  const other = join(dir, 'outside')
  fs.mkdirSync(other)
  for (const name of [base, join(root, 'app/escape')]) {
    fs.symlinkSync(other, name, 'junction')
    await assert.rejects(run('backup'), /unsafe/)
    fs.unlinkSync(name)
  }
  for (const name of [join(root, CONFIG), service, db + '-wal', join(root, 'app/server.js')]) {
    const alias = join(other, 'hardlink')
    fs.linkSync(name, alias)
    await assert.rejects(run('backup'), /unsafe file/)
    fs.unlinkSync(alias)
  }
  assert.deepEqual(fs.readdirSync(other), [])
  assert.equal(fs.existsSync(base), false)
})

test('only internal relative npm .bin targets are eligible', () => {
  const name = 'app/node_modules/.bin/tool'
  assert.equal(binTarget(name, '../pkg/bin.js'), 'app/node_modules/pkg/bin.js')
  for (const link of ['/absolute', '../../server.js', '../../../outside', '../pkg/../other']) {
    assert.throws(() => binTarget(name, link), /unsafe link/)
  }
  assert.throws(() => binTarget('app/lib/tool', '../pkg/bin.js'), /unsafe link/)
})

test('POSIX npm symlinks survive backup and restore, dangling links are refused', { skip: process.platform === 'win32' }, async t => {
  const { root, base, run } = fixture(t)
  const name = 'app/node_modules/.bin/tool'
  fs.symlinkSync('../pkg/bin.js', join(root, name))
  const { id } = await run('backup')
  assert.equal(fs.readlinkSync(join(base, id, name)), '../pkg/bin.js')
  await run('verify', id)
  fs.symlinkSync('../missing/bin.js', join(root, name + '2'))
  await assert.rejects(run('backup'), /missing bin target/)
})

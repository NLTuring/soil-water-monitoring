// Synthetic data drill only. No path/config arguments, service, broker or control traffic.
import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, backup } from 'node:sqlite'
import { crc32 } from 'node:zlib'
import jpeg from 'jpeg-js'
import { ActionControl } from '../lib/action-control.js'
import { PhotoStore } from '../lib/photo-store.js'
import { Store } from '../lib/store.js'

const DB = 'ws-monitor.db', MEDIA = 'photos', BLOCK = 1008, OFFSET = 30 * BLOCK
const device = 'joint_demo', batch = '1234567800000001', time = 1797341476
const legacy = ['messages', 'readings', 'soil_index', 'soil_batches', 'location_tasks',
  'location_samples', 'location_events', 'location_status']
const control = ['r2_device', 'r2_session', 'r2_config', 'r2_command', 'r2_audit', 'r2_probe']
const sha = bytes => hash('sha256', bytes)
const mkdir = path => fs.mkdirSync(path, { mode: 0o700 })
const write = (path, data) => fs.writeFileSync(path, data, { flag: 'wx', mode: 0o600, flush: true })

function digest (path) {
  const stat = fs.lstatSync(path)
  assert.ok(stat.isFile() && stat.nlink === 1, 'not a private regular file')
  return sha(fs.readFileSync(path))
}

function inventory (path, names) {
  assert.ok(fs.lstatSync(path).isDirectory(), 'not a directory')
  assert.deepEqual(fs.readdirSync(path).sort(), names.sort(), 'unexpected or missing snapshot entry')
  for (const name of names) {
    const stat = fs.lstatSync(join(path, name))
    assert.ok(name === MEDIA ? stat.isDirectory() : stat.isFile() && stat.nlink === 1, 'unsafe snapshot entry')
  }
}

function checkDb (db) {
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  assert.equal(db.prepare('PRAGMA foreign_key_check').get(), undefined)
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?")
  for (const table of [...legacy, ...control, 'a3_photos']) assert.ok(exists.get(table), `missing ${table}`)
}

// Compare the complete contents of these small synthetic tables, including BLOB prefixes.
function rows (db, table) {
  return db.prepare(`SELECT * FROM ${table} ORDER BY ${table === 'a3_photos' ? 'upload_id' : 'rowid'}`).all()
}

function state (db) {
  return Object.fromEntries([...legacy, ...control, 'a3_photos'].map(name => [name, rows(db, name)]))
}

function manifest (directory) {
  return JSON.stringify({ format: 'ws-monitor/C0-R2-drill/1', db: digest(join(directory, DB)),
    photos: digest(join(directory, MEDIA, 'index.json')) })
}

async function capture (root, snapshot, afterPin) {
  mkdir(snapshot)
  const path = join(snapshot, DB)
  write(path, '')
  const reader = new DatabaseSync(join(root, DB), { readOnly: true, timeout: 2000 })
  try {
    reader.exec('PRAGMA query_only=ON; BEGIN')
    reader.prepare('SELECT count(*) FROM sqlite_schema').get() // establish the WAL read mark
    await afterPin?.() // simulate subsequent commits on the independent synthetic writer
    await backup(reader, path)
  } finally { reader.close() }

  // Even a read-only open can create WAL sidecars. Use a disposable byte copy for
  // extraction. Never let PhotoStore.backup select rows from the live connection.
  const scratch = join(root, 'extract.db')
  fs.copyFileSync(path, scratch, fs.constants.COPYFILE_EXCL)
  const db = new DatabaseSync(scratch, { readOnly: true })
  try {
    checkDb(db) // before any CREATE IF NOT EXISTS
    const photos = new PhotoStore(db, join(root, MEDIA))
    await photos.backup(join(snapshot, MEDIA))
  } finally { db.close() }
  const text = manifest(snapshot)
  write(join(snapshot, 'manifest.json'), text)
  const seal = sha(text)
  write(join(snapshot, 'manifest.sha256'), seal)
  return seal
}

async function restore (snapshot, destination, expectedSeal) {
  assert.ok(expectedSeal, 'snapshot incomplete')
  inventory(snapshot, [DB, MEDIA, 'manifest.json', 'manifest.sha256'])
  const text = manifest(snapshot)
  assert.ok(sha(text) === expectedSeal && digest(join(snapshot, 'manifest.json')) === expectedSeal &&
    fs.readFileSync(join(snapshot, 'manifest.sha256'), 'utf8') === expectedSeal, 'joint checksum mismatch')
  const media = join(snapshot, MEDIA)
  const target = join(destination, DB)
  mkdir(destination) // never replace an earlier restore or a live instance
  try {
    fs.copyFileSync(join(snapshot, DB), target, fs.constants.COPYFILE_EXCL)
    assert.equal(digest(target), JSON.parse(text).db)
    const db = new DatabaseSync(target, { readOnly: true })
    try {
      checkDb(db)
      const index = rows(db, 'a3_photos')
      const files = ['index.json', 'index.sha256']
      for (const { upload_id: id, received_at: received } of index) {
        assert.match(id, /^[0-9a-f]{32}$/)
        if (received === null) files.push(`${id}.jpg.part`)
        else files.push(`${id}.jpg`, `${id}.thumb.jpg`)
      }
      inventory(media, files)
      // PhotoStore.restore re-decodes originals, regenerates thumbnails and checks
      // prefix hashes. Its photo-only SQLite database is an independent witness.
      const audit = join(destination, 'audit')
      const verified = await PhotoStore.restore(media, audit, JSON.parse(text).photos)
      const other = new DatabaseSync(verified.dbPath, { readOnly: true })
      try { assert.deepEqual(rows(other, 'a3_photos'), index, 'photo index differs from joint database') }
      finally { other.close() }
      fs.renameSync(verified.root, join(destination, MEDIA))
      fs.rmSync(audit, { recursive: true })
    } finally { db.close() }
    return destination // retain the entire DB, including S1, G2.1 and R2
  } catch (error) {
    fs.rmSync(destination, { recursive: true, force: true })
    throw error
  }
}

function record (store, fields) {
  return store.record({ receivedAt: time * 1000, direction: 'up', deviceId: device, clientId: 'lab',
    topic: 'synthetic/up', qos: 1, dup: false, payload: JSON.stringify({ v: 1, device_id: device, ...fields }) })
}

function image () {
  const width = 1280, height = 960, data = Buffer.alloc(width * height * 4, 255)
  for (let i = 0; i < data.length; i += 4) {
    data[i] = i < data.length / 2 ? 220 : 0
    data[i + 1] = 40
    data[i + 2] = 220 - data[i]
  }
  // Valid JPEG comment segments exercise near-limit originals and a short tail.
  return jpeg.encode({ width, height, data, comments: ['a'.repeat(38000), 'b'.repeat(38000)] }, 80).data
}

async function send (photos, id, data, start, end) {
  for (let at = start; at < end; at += BLOCK) {
    const chunk = data.subarray(at, at + BLOCK)
    const status = await photos.chunk(device, id, at, chunk, sha(chunk))
    assert.equal(status.next_offset, at + chunk.length)
  }
}

async function seed (store, photos) {
  assert.equal(record(store, { boot_id: 'abcdef00', seq: 1, valid: true }), 'reading')
  assert.equal(record(store, { boot_id: '12345678', seq: 1, valid: true, batch, slot: 0, total: 1,
    sampled_at: time, temperature_c: 18, moisture_pct: 20, ec_us_cm: 120, ph: 7 }), 'reading')
  const event = { event_id: '12345678-1', status: 'no_fix' }
  assert.equal(record(store, { ...event, type: 'location_sample', index: 1, elapsed_s: 10 }).kind, 'location_sample')
  assert.equal(record(store, { ...event, type: 'location', reason: 'timeout' }).kind, 'location')
  const data = image()
  const meta = { v: 1, device_id: device, media_epoch: 'ab'.repeat(16), group: 502, group_count: 4,
    captured_at: time, time_valid: true, width: 1280, height: 960, bytes: data.length, sha256: sha(data),
    crc32: crc32(data).toString(16).padStart(8, '0'), source: 'local', command_id: null, chunk_bytes: BLOCK }
  const done = (await photos.init(device, { ...meta, photo_id: 91, slot: 0 })).upload_id
  await send(photos, done, data, 0, data.length)
  await photos.complete(device, done)
  const partial = { ...meta, photo_id: 92, slot: 1 }
  const pending = (await photos.init(device, partial)).upload_id
  await send(photos, pending, data, 0, OFFSET)
  return { done, pending, partial, data }
}

// No public source/destination path API. Tests can inject faults only into the
// freshly generated fixture. Keep the trusted seal outside the snapshot as well.
export async function withJointLab (exercise) {
  const root = fs.mkdtempSync(join(tmpdir(), 'ws-joint-'))
  const snapshot = join(root, 'snapshot'), destination = join(root, 'restored')
  let store, seal
  try {
    store = new Store(join(root, DB))
    store.db.exec('PRAGMA wal_autocheckpoint=0')
    new ActionControl(store.db, { keyFor: () => null }) // create empty tables only, no session or dispatcher
    const photos = new PhotoStore(store.db, join(root, MEDIA))
    const fixture = await seed(store, photos)
    return await exercise({ root, store, photos, snapshot, destination, ...fixture,
      async capture (afterPin) { seal = await capture(root, snapshot, afterPin) },
      restore: () => restore(snapshot, destination, seal) })
  } finally {
    try { if (store?.db.isOpen) store.close() } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  }
}

export async function runJointDrill () {
  const start = performance.now(), cpu = process.cpuUsage()
  return withJointLab(async ({ root, store, photos, snapshot, capture, restore, pending, done, partial, data }) => {
    const before = state(store.db)
    for (const name of legacy) assert.ok(before[name].length)
    for (const name of control) assert.equal(before[name].length, 0)
    const thumb = photos.read(device, done, true)
    const sources = [DB, DB + '-wal', ...[done, pending].flatMap(id => [`photos/${id}.jpg`, `photos/${id}.thumb.jpg`])]
    const fingerprints = () => sources.map(name => digest(join(root, name)))
    let advanced
    await capture(async () => {
      assert.equal(record(store, { boot_id: 'abcdef00', seq: 2, valid: true }), 'reading')
      await send(photos, pending, data, OFFSET, data.length)
      assert.equal((await photos.complete(device, pending)).state, 'complete')
      advanced = fingerprints()
    })
    const captured = performance.now()
    const restored = await restore()
    const verified = performance.now()
    const copy = new Store(join(restored, DB))
    try {
      assert.deepEqual(state(copy.db), before, 'wrong snapshot point')
      assert.equal(copy.soilBatch(device, batch).valid, 1)
      assert.equal(copy.latestLocationTask(device).received_count, 1)
      assert.equal(copy.latestLocation(device).latest.reason, 'timeout')
      const album = new PhotoStore(copy.db, join(restored, MEDIA))
      assert.equal(album.list(device).total, 1)
      assert.deepEqual(album.read(device, done), data)
      assert.deepEqual(album.read(device, done, true), thumb)
      const resumed = await album.init(device, partial)
      assert.equal(resumed.upload_id, pending)
      assert.equal(resumed.next_offset, OFFSET)
      await send(album, pending, data, OFFSET, data.length)
      const receipt = await album.complete(device, pending)
      assert.equal(receipt.state, 'complete')
      assert.deepEqual(await album.complete(device, pending), receipt)
      assert.deepEqual(album.read(device, pending), data)
      assert.deepEqual(album.read(device, pending, true), thumb)
      assert.equal(album.list(device).total, 2)
      assert.equal(album.progress(device).length, 0)
      checkDb(copy.db)
    } finally { copy.close() }
    assert.equal(store.counts(device).readings, 3)
    assert.deepEqual(fingerprints(), advanced, 'source changed during backup or recovery')
    const usage = process.cpuUsage(cpu)
    const size = name => fs.statSync(join(root, name)).size
    const mediaBytes = fs.readdirSync(join(snapshot, MEDIA)).reduce((n, file) => n + size(join('snapshot', MEDIA, file)), 0)
    return { synthetic: true, platform: process.platform, node: process.version, legacyTables: legacy.length,
      emptyControlTables: control.length, originalBytes: data.length, resumedAt: OFFSET, completeAfterResume: 2,
      dbBytes: size(join('snapshot', DB)), mediaBytes, liveWalBytes: size(DB + '-wal'),
      restoreMs: Math.round(verified - captured), elapsedMs: Math.round(performance.now() - start),
      cpuMs: Math.round((usage.user + usage.system) / 1000), processPeakRSSKiB: process.resourceUsage().maxRSS }
  })
}

if (import.meta.main) {
  if (process.argv.length !== 2) throw new Error('synthetic drill accepts no arguments')
  console.log(JSON.stringify(await runJointDrill()))
}

import fs from 'node:fs'
import { join, resolve, dirname } from 'node:path'
import { randomBytes, createHash } from 'node:crypto'
import { crc32 } from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import { verifyPhoto } from './photo-verify.js'

const BLOCK = 1008
const MAX_BYTES = 110528
const PAGE_SIZE = 24
const MAX_PENDING = 16
const FIELDS = ['v', 'device_id', 'media_epoch', 'photo_id', 'group', 'slot', 'group_count', 'captured_at',
  'time_valid', 'width', 'height', 'bytes', 'crc32', 'sha256', 'source', 'command_id', 'chunk_bytes']
const SCHEMA = `
CREATE TABLE IF NOT EXISTS a3_photos (
  upload_id TEXT PRIMARY KEY,
  device_id TEXT NOT NULL, media_epoch TEXT NOT NULL, photo_id INTEGER NOT NULL,
  group_id INTEGER NOT NULL, slot INTEGER NOT NULL, captured_at INTEGER NOT NULL,
  bytes INTEGER NOT NULL CHECK(bytes BETWEEN 1 AND 110528), metadata TEXT NOT NULL,
  prefix BLOB, received_at INTEGER, thumb_sha TEXT,
  UNIQUE(device_id,media_epoch,photo_id), UNIQUE(device_id,media_epoch,group_id,slot),
  CHECK((prefix IS NOT NULL AND length(prefix)<=bytes AND received_at IS NULL AND thumb_sha IS NULL)
    OR (prefix IS NULL AND received_at IS NOT NULL AND thumb_sha IS NOT NULL))
) STRICT;
CREATE INDEX IF NOT EXISTS a3_album ON a3_photos(device_id,captured_at DESC,received_at DESC,upload_id)
  WHERE received_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS a3_pending ON a3_photos(device_id) WHERE received_at IS NULL;`

function fail (statusCode, code, next) {
  const error = Object.assign(new Error(code), { statusCode, code })
  if (next !== undefined) error.next_offset = next
  throw error
}

function storageError (err) {
  if (err.statusCode) throw err
  if (['ENOSPC', 'EDQUOT', 'EFBIG'].includes(err.code) || (err.errcode & 255) === 13) fail(507, 'storage_full')
  if (err.code === 'EEXIST') fail(409, 'target_exists')
  throw Object.assign(new Error('storage_error', { cause: err }), { statusCode: 503, code: 'storage_error' })
}

function sha (data) { return createHash('sha256').update(data).digest('hex') }
function uint (n, min = 0) { return Number.isSafeInteger(n) && n >= min && n <= 0xffffffff }
function hex (value, length) { return typeof value === 'string' && value.length === length && /^[0-9a-f]+$/.test(value) }
function epoch (value) { return hex(value, 32) && value !== '0'.repeat(32) }
function station (id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) fail(400, 'invalid_device')
  return id
}

function metadata (device, m) {
  station(device)
  if (!m || typeof m !== 'object' || Array.isArray(m) || Object.keys(m).length !== FIELDS.length ||
      !FIELDS.every(k => Object.hasOwn(m, k))) fail(400, 'invalid_meta')
  if (m.device_id !== device) fail(403, 'device_mismatch')
  if (m.v !== 1 || !epoch(m.media_epoch) || !uint(m.photo_id, 1) || !uint(m.group, 1) ||
      !uint(m.slot) || m.slot > 3 || ![null, 1, 4].includes(m.group_count) || (m.group_count === 1 && m.slot !== 0) ||
      !uint(m.captured_at) || m.time_valid !== (m.captured_at !== 0) || m.width !== 1280 || m.height !== 960 ||
      !uint(m.bytes, 1) || m.bytes > MAX_BYTES || !hex(m.crc32, 8) || !hex(m.sha256, 64) ||
      !['remote', 'local', 'scheduled', 'unknown'].includes(m.source) ||
      (m.source === 'remote' ? !uint(m.command_id, 1) : m.command_id !== null) ||
      (m.source === 'unknown') !== (m.group_count === null) || m.chunk_bytes !== BLOCK) fail(400, 'invalid_meta')
  return JSON.stringify(Object.fromEntries(FIELDS.map(k => [k, m[k]])))
}

function checkOriginal (data, meta) {
  if (data.length !== meta.bytes || sha(data) !== meta.sha256 ||
      crc32(data).toString(16).padStart(8, '0') !== meta.crc32) fail(422, 'digest_mismatch')
}

function syncDir (directory) {
  // Node cannot open a Windows directory for fsync. File flush and SQLite
  // FULL still apply there. Recheck both files before replaying any receipt.
  if (process.platform === 'win32') return
  const fd = fs.openSync(directory, 'r')
  try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
}

function privateRoot (directory, exclusive = false) {
  if (typeof directory !== 'string' || !directory) fail(400, 'invalid_root')
  const path = resolve(directory)
  const created = fs.mkdirSync(path, { recursive: !exclusive, mode: 0o700 })
  const stat = fs.lstatSync(path)
  if (!stat.isDirectory() || (process.platform !== 'win32' && (stat.mode & 0o077))) fail(400, 'invalid_root')
  if (exclusive || created) syncDir(dirname(path))
  return path
}

function readBytes (path, max = MAX_BYTES) {
  const stat = fs.lstatSync(path)
  if (!stat.isFile() || stat.size > max) fail(503, 'damaged_file')
  return fs.readFileSync(path)
}

function writeNew (path, data) {
  fs.writeFileSync(path, data, { mode: 0o600, flag: 'wx', flush: true })
}

// Publish with create-if-absent semantics. A crash after either link leaves
// the durable SQLite prefix intact. A retry adopts only byte-identical files.
function publish (path, data) {
  if (!fs.existsSync(path)) {
    const temp = path + '.' + randomBytes(12).toString('hex') + '.tmp'
    try {
      writeNew(temp, data)
      fs.linkSync(temp, path)
    } finally {
      fs.rmSync(temp, { force: true })
    }
  }
  if (!readBytes(path).equals(data)) fail(409, 'file_conflict')
}

function insert (db, id, meta, prefix, received = null, thumb = null) {
  db.prepare(`INSERT INTO a3_photos
    (upload_id,device_id,media_epoch,photo_id,group_id,slot,captured_at,bytes,metadata,prefix,received_at,thumb_sha)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, meta.device_id, meta.media_epoch, meta.photo_id,
    meta.group, meta.slot, meta.captured_at, meta.bytes, metadata(meta.device_id, meta), prefix, received, thumb)
}

function albumRow (row) {
  return { ...JSON.parse(row.metadata), upload_id: row.upload_id, received_at: row.received_at }
}

function fileName (id, thumbnail = false) {
  if (!hex(id, 32)) fail(400, 'invalid_upload_id')
  return id + (thumbnail ? '.thumb.jpg' : '.jpg')
}

function checkedFile (root, row, thumbnail) {
  const data = readBytes(join(root, fileName(row.upload_id, thumbnail)))
  if (sha(data) !== (thumbnail ? row.thumb_sha : JSON.parse(row.metadata).sha256)) fail(503, 'damaged_file')
  return data
}

export class PhotoStore {
  #db
  #root
  #stationBytes
  #totalBytes
  #verifying = new Set()

  // Limits reserve declared original bytes at init, including unfinished
  // uploads. Thumbnails and the SQLite journal require extra disk space.
  constructor (db, root, { stationBytes = 2 ** 30, totalBytes = 8 * 2 ** 30 } = {}) {
    if (![stationBytes, totalBytes].every(n => Number.isSafeInteger(n) && n >= 0)) fail(400, 'invalid_quota')
    this.#db = db
    this.#root = privateRoot(root)
    this.#stationBytes = stationBytes
    this.#totalBytes = totalBytes
    db.exec('PRAGMA synchronous=FULL; ' + SCHEMA)
  }

  // Calling into a caller-owned transaction could acknowledge a prefix or a
  // receipt that is subsequently rolled back. Never cross an await inside one.
  #requireAutocommit () {
    if (this.#db.isTransaction) fail(503, 'transaction_active')
  }

  #lookup (device, id) {
    this.#requireAutocommit()
    station(device)
    if (!hex(id, 32)) fail(404, 'upload_not_found')
    const row = this.#db.prepare('SELECT * FROM a3_photos WHERE device_id=? AND upload_id=?').get(device, id)
    if (!row) fail(404, 'upload_not_found')
    return row
  }

  #reply (row, chunk = false) {
    const { upload_id, bytes, device_id } = row
    const next_offset = row.prefix?.length ?? bytes
    const base = { v: 1, device_id, upload_id, next_offset, chunk_bytes: BLOCK, bytes }
    if (!chunk && row.received_at !== null) {
      checkedFile(this.#root, row, false)
      checkedFile(this.#root, row, true)
      return { ...base, ...JSON.parse(row.metadata), state: 'complete' }
    }
    const state = next_offset < bytes ? 'uploading' : !chunk && this.#verifying.has(upload_id) ? 'verifying' : 'received'
    return { ...base, state }
  }

  async init (device, meta) {
    try {
      this.#requireAutocommit()
      const json = metadata(device, meta)
      const db = this.#db
      const row = db.prepare(`SELECT * FROM a3_photos WHERE device_id=? AND media_epoch=?
        AND (photo_id=? OR (group_id=? AND slot=?))`).get(device, meta.media_epoch, meta.photo_id, meta.group, meta.slot)
      if (row) {
        if (row.metadata !== json) fail(409, 'identity_conflict')
        return this.#reply(row)
      }
      const sibling = db.prepare(`SELECT metadata FROM a3_photos WHERE device_id=? AND media_epoch=? AND group_id=? LIMIT 1`)
        .get(device, meta.media_epoch, meta.group)
      if (sibling) {
        const prior = JSON.parse(sibling.metadata)
        if (['source', 'command_id', 'group_count'].some(k => prior[k] !== meta[k])) fail(409, 'identity_conflict')
      }
      const count = db.prepare('SELECT COUNT(*) AS n FROM a3_photos WHERE device_id=? AND received_at IS NULL').get(device)
      if (count.n >= MAX_PENDING) fail(429, 'pending_limit')
      const usage = db.prepare(`SELECT COALESCE(SUM(bytes),0) AS total,
        COALESCE(SUM(bytes) FILTER (WHERE device_id=?),0) AS station FROM a3_photos`).get(device)
      if (usage.total + meta.bytes > this.#totalBytes || usage.station + meta.bytes > this.#stationBytes) fail(507, 'quota_exceeded')
      const id = randomBytes(16).toString('hex')
      insert(db, id, meta, Buffer.alloc(0))
      return this.#reply(this.#lookup(device, id))
    } catch (err) { storageError(err) }
  }

  async status (device, id) {
    try { return this.#reply(this.#lookup(device, id)) } catch (err) { storageError(err) }
  }

  async chunk (device, id, offset, buffer, chunkSha256) {
    try {
      const row = this.#lookup(device, id)
      const next = row.prefix?.length ?? row.bytes
      if (!uint(offset) || offset % BLOCK || offset > next || offset >= row.bytes) fail(409, 'offset_mismatch', next)
      if (!Buffer.isBuffer(buffer) || buffer.length !== Math.min(BLOCK, row.bytes - offset)) fail(400, 'invalid_chunk', next)
      if (!hex(chunkSha256, 64) || sha(buffer) !== chunkSha256) fail(422, 'chunk_digest_mismatch', next)
      if (offset < next) {
        const data = row.prefix === null ? checkedFile(this.#root, row, false) : Buffer.from(row.prefix)
        if (!data.subarray(offset, offset + buffer.length).equals(buffer)) fail(409, 'chunk_conflict', next)
      } else {
        // A single autocommitted BLOB replaces the previous contiguous prefix.
        // No file offset can get ahead of a failed or interrupted SQL write.
        row.prefix = Buffer.concat([row.prefix, buffer])
        const result = this.#db.prepare(`UPDATE a3_photos SET prefix=? WHERE device_id=? AND upload_id=?
          AND length(prefix)=?`).run(row.prefix, device, id, next)
        if (result.changes !== 1) fail(409, 'offset_mismatch', this.#lookup(device, id).prefix?.length ?? row.bytes)
      }
      return this.#reply(row, true)
    } catch (err) { storageError(err) }
  }

  async complete (device, id) {
    try {
      const row = this.#lookup(device, id)
      if (row.received_at !== null || this.#verifying.has(id)) return this.#reply(row)
      if (row.prefix.length !== row.bytes) fail(409, 'offset_mismatch', row.prefix.length)
      const data = Buffer.from(row.prefix)
      checkOriginal(data, JSON.parse(row.metadata))
      this.#verifying.add(id)
      try {
        const thumb = await verifyPhoto(data)
        this.#requireAutocommit()
        publish(join(this.#root, fileName(id)), data)
        publish(join(this.#root, fileName(id, true)), thumb)
        syncDir(this.#root)
        const result = this.#db.prepare(`UPDATE a3_photos SET prefix=NULL,received_at=?,thumb_sha=?
          WHERE device_id=? AND upload_id=? AND prefix=?`).run(Date.now(), sha(thumb), device, id, data)
        const latest = this.#lookup(device, id)
        if (result.changes !== 1 && latest.received_at === null) fail(409, 'upload_changed')
        return this.#reply(latest)
      } finally { this.#verifying.delete(id) }
    } catch (err) { storageError(err) }
  }

  progress (device) {
    try {
      return this.#db.prepare(`SELECT * FROM a3_photos WHERE device_id=? AND received_at IS NULL
        ORDER BY rowid DESC LIMIT ?`).all(station(device), MAX_PENDING)
        .map(row => ({ ...JSON.parse(row.metadata), ...this.#reply(row) }))
    } catch (err) { storageError(err) }
  }

  list (device, { page = 1, scope = 'all', from, to, group, media_epoch } = {}) {
    try {
      if (!uint(page, 1) || !['all', 'timed', 'unset'].includes(scope) ||
          (from != null && !uint(from)) || (to != null && !(uint(to) || to === 2 ** 32)) ||
          (from != null && to != null && from >= to) || (group != null && !uint(group, 1)) ||
          (media_epoch != null && !epoch(media_epoch))) fail(400, 'invalid_filter')
      const params = [station(device)]
      let where = 'WHERE device_id=? AND received_at IS NOT NULL'
      if (scope !== 'all') where += scope === 'timed' ? ' AND captured_at>0' : ' AND captured_at=0'
      for (const [condition, value] of [['captured_at>=?', from], ['captured_at<?', to], ['group_id=?', group], ['media_epoch=?', media_epoch]]) {
        if (value != null) {
          where += ` AND ${condition}`
          params.push(value)
        }
      }
      const { total } = this.#db.prepare(`SELECT COUNT(*) AS total FROM a3_photos ${where}`).get(...params)
      const pages = Math.max(1, Math.ceil(total / PAGE_SIZE))
      page = Math.min(page, pages)
      const rows = this.#db.prepare(`SELECT metadata,upload_id,received_at FROM a3_photos ${where}
        ORDER BY captured_at DESC,received_at DESC,upload_id LIMIT ? OFFSET ?`)
        .all(...params, PAGE_SIZE, (page - 1) * PAGE_SIZE).map(albumRow)
      return { rows, page, pages, total }
    } catch (err) { storageError(err) }
  }

  read (device, id, thumbnail = false) {
    try {
      const row = this.#lookup(device, id)
      if (row.received_at === null) fail(404, 'upload_not_found')
      return checkedFile(this.#root, row, thumbnail)
    } catch (err) { storageError(err) }
  }

  // One SQLite read captures metadata and all mutable prefixes together.
  // Completed files are immutable and can be copied after releasing the DB.
  async backup (directory) {
    try {
      this.#requireAutocommit()
      const target = privateRoot(directory, true)
      const rows = this.#db.prepare('SELECT upload_id,metadata,received_at,thumb_sha,prefix FROM a3_photos ORDER BY rowid').all()
      const manifest = []
      for (const row of rows) {
        const id = row.upload_id
        const complete = row.received_at !== null
        const data = complete ? checkedFile(this.#root, row, false) : row.prefix
        writeNew(join(target, fileName(id) + (complete ? '' : '.part')), data)
        if (complete) writeNew(join(target, fileName(id, true)), checkedFile(this.#root, row, true))
        manifest.push({ ...albumRow(row), prefix_sha: sha(data), thumb_sha: row.thumb_sha })
        await yieldTurn()
      }
      const index = JSON.stringify({ version: 1, photos: manifest })
      writeNew(join(target, 'index.json'), index)
      syncDir(target)
      const digest = sha(index)
      writeNew(join(target, 'index.sha256'), digest)
      syncDir(target)
      return { directory: target, count: rows.length, sha256: digest }
    } catch (err) { storageError(err) }
  }

  // Offline, photo-only restore. Never open a supplied live database. Validate
  // all names, hashes and JPEGs before accepting a restored completion row.
  static async restore (snapshot, directory, expectedSha256) {
    let db
    try {
      const index = readBytes(join(snapshot, 'index.json'), 128 * 1024 * 1024)
      const digest = readBytes(join(snapshot, 'index.sha256'), 64).toString()
      if (digest !== sha(index) || (expectedSha256 !== undefined && expectedSha256 !== digest)) fail(422, 'invalid_snapshot')
      const { version, photos } = JSON.parse(index)
      if (version !== 1 || !Array.isArray(photos)) fail(422, 'invalid_snapshot')
      const target = privateRoot(directory, true)
      const root = privateRoot(join(target, 'photos'), true)
      // A failed or interrupted restore must not look like a usable database.
      const dbPath = join(target, 'photos.sqlite')
      const pendingPath = dbPath + '.pending'
      writeNew(pendingPath, '')
      db = new DatabaseSync(pendingPath)
      db.exec('PRAGMA synchronous=FULL; ' + SCHEMA + ' BEGIN IMMEDIATE;')
      for (const { upload_id: id, received_at: received, prefix_sha: prefixSha, thumb_sha: thumbSha, ...meta } of photos) {
        metadata(meta.device_id, meta)
        const complete = received !== null
        const name = fileName(id)
        const data = readBytes(join(snapshot, name + (complete ? '' : '.part')))
        if (sha(data) !== prefixSha) fail(422, 'invalid_snapshot')
        if (complete) {
          if (!Number.isSafeInteger(received) || received < 0) fail(422, 'invalid_snapshot')
          checkOriginal(data, meta)
          const thumb = readBytes(join(snapshot, fileName(id, true)))
          if (sha(thumb) !== thumbSha || !(await verifyPhoto(data)).equals(thumb)) fail(422, 'invalid_snapshot')
          writeNew(join(root, name), data)
          writeNew(join(root, fileName(id, true)), thumb)
        } else if (thumbSha !== null || data.length > meta.bytes || (data.length !== meta.bytes && data.length % BLOCK)) {
          fail(422, 'invalid_snapshot')
        }
        insert(db, id, meta, complete ? null : data, received, thumbSha)
      }
      syncDir(root)
      db.exec('COMMIT')
      db.close()
      db = null
      fs.linkSync(pendingPath, dbPath)
      fs.unlinkSync(pendingPath)
      syncDir(target)
      return { dbPath, root, count: photos.length }
    } catch (err) { storageError(err) } finally { db?.close() }
  }
}

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { hash } from 'node:crypto'
import fs from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { PhotoStore } from '../lib/photo-store.js'
import { ActionControl } from '../lib/action-control.js'
import { bytes, device as fixtureId, options, up } from '../tools/r2-fixture.mjs'
import { runJointDrill, withJointLab } from '../tools/r2-joint-backup.mjs'

const db = 'ws-monitor.db', device = 'joint_demo'
const sha = data => hash('sha256', data)
const fingerprints = root => [db, db + '-wal'].map(name => sha(fs.readFileSync(join(root, name))))

test('commits after the pinned WAL view stay out of both indexes, restored upload resumes and completes once', async () => {
  const result = await runJointDrill()
  assert.equal(result.synthetic, true)
  assert.equal(result.legacyTables, 8)
  assert.equal(result.emptyControlTables, 6)
  assert.equal(result.resumedAt, 30240)
  assert.equal(result.completeAfterResume, 2)
  assert.ok(result.mediaBytes > result.originalBytes + result.resumedAt)
  assert.ok(result.dbBytes > 0 && result.liveWalBytes > 0 && result.elapsedMs > 0)
})

test('restored snapshot preserves unresolved work but never reuses its session or proof', async () => {
  await withJointLab(async ({ store, capture, restore }) => {
    const owner = {}, salt = bytes(207), challenge = bytes(64).toString('hex')
    const c = new ActionControl(store.db, options)
    c.connect(fixtureId, owner)
    const report = (seq, patch) => c.receive(fixtureId, up(salt, seq, { challenge, ...patch }), owner)
    report(1, { challenge: null }); report(2)
    assert.equal(c.next(fixtureId).length, 37)
    report(3, { command_id: 0xffffffff, code: 12 })
    assert.equal(c.state(fixtureId).action_ready, true)
    c.issue(fixtureId, { request: 'restore-unresolved', op: '4' }, 'demo')
    assert.equal(c.next(fixtureId).length, 42)
    report(4, { command_id: 101, code: 12 })
    await capture()
    const restored = new DatabaseSync(join(await restore(), db))
    try {
      const recovered = new ActionControl(restored, options)
      assert.equal(recovered.pending(fixtureId).state, 'unknown')
      assert.equal(recovered.device(fixtureId).next_id, 102)
      assert.equal(recovered.state(fixtureId).action_ready, false)
      assert.equal(recovered.next(fixtureId), null)
      recovered.connect(fixtureId, owner)
      assert.throws(() => recovered.receive(fixtureId, up(salt, 5, { challenge }), owner), { code: 'STALE_SESSION' })
      assert.throws(() => recovered.issue(fixtureId, { request: 'retry', op: '4' }, 'demo'), { code: 'DEVICE_BUSY' })
      assert.equal(recovered.one("SELECT count(*) n FROM r2_audit WHERE event='sent'").n, 1)
    } finally { restored.close() }
  })
})

test('CLI rejects path or mode arguments, does not open a supplied instance', () => {
  const script = fileURLToPath(new URL('../tools/r2-joint-backup.mjs', import.meta.url))
  const child = spawnSync(process.execPath, [script, 'backup', 'unused.db'], { encoding: 'utf8' })
  assert.equal(child.status, 1)
  assert.match(child.stderr, /accepts no arguments/)
  assert.equal(child.stdout, '')
})

test('uncommitted legacy writes are excluded, no sidecars in snapshot, no overwrite, no live files needed for recovery', async () => {
  let temporary
  await withJointLab(async ({ root, store, capture, restore, snapshot, destination, done, pending }) => {
    temporary = root
    store.db.exec('BEGIN; DELETE FROM messages')
    const before = fingerprints(root)
    await capture()
    assert.deepEqual(fingerprints(root), before)
    store.db.exec('ROLLBACK')
    const expected = fs.readdirSync(snapshot).sort()
    assert.deepEqual(expected, [db, 'manifest.json', 'manifest.sha256', 'photos'].sort())
    const photos = join(snapshot, 'photos')
    assert.deepEqual(fs.readdirSync(photos).sort(), ['index.json', 'index.sha256', `${done}.jpg`,
      `${done}.thumb.jpg`, `${pending}.jpg.part`].sort())
    if (process.platform !== 'win32') {
      for (const dir of [snapshot, photos]) {
        assert.equal(fs.statSync(dir).mode & 0o077, 0)
        for (const name of fs.readdirSync(dir)) assert.equal(fs.statSync(join(dir, name)).mode & 0o077, 0)
      }
    }
    await assert.rejects(capture(), { code: 'EEXIST' })
    store.close()
    fs.renameSync(join(root, db), join(root, 'offline.db'))
    fs.renameSync(join(root, 'photos'), join(root, 'offline-photos'))
    await restore()
    const copy = new DatabaseSync(join(destination, db), { readOnly: true })
    try {
      assert.equal(copy.prepare('SELECT count(*) n FROM messages').get().n, 4)
      assert.equal(copy.prepare('SELECT count(*) n FROM readings').get().n, 2)
      assert.equal(copy.prepare('SELECT count(*) n FROM r2_command').get().n, 0)
      assert.equal(copy.prepare('SELECT length(prefix) n FROM a3_photos WHERE upload_id=?').get(pending).n, 30240)
    } finally { copy.close() }
    const restored = fs.readFileSync(join(destination, db))
    await assert.rejects(restore(), { code: 'EEXIST' })
    assert.deepEqual(fs.readFileSync(join(destination, db)), restored)
    assert.deepEqual(fs.readdirSync(snapshot).sort(), expected)
  })
  assert.equal(fs.existsSync(temporary), false)
})

test('damaged DB, seal, image, thumb, prefix or photo index and unexpected files all fail closed', async () => {
  await withJointLab(async ({ root, capture, restore, snapshot, destination, pending, done }) => {
    const original = fingerprints(root)
    await capture()
    const reject = async () => {
      await assert.rejects(restore())
      assert.equal(fs.existsSync(destination), false)
      assert.deepEqual(fingerprints(root), original)
    }
    for (const name of [db, 'manifest.json', 'manifest.sha256', 'photos/index.json', 'photos/index.sha256',
      `photos/${done}.jpg`, `photos/${done}.thumb.jpg`, `photos/${pending}.jpg.part`]) {
      const path = join(snapshot, name), good = fs.readFileSync(path), bad = Buffer.from(good)
      bad[bad.length - 1] ^= 1
      fs.writeFileSync(path, bad)
      await reject()
      fs.writeFileSync(path, good)
    }
    for (const name of [db + '-wal', 'photos/stray.jpg']) {
      const path = join(snapshot, name)
      fs.writeFileSync(path, '', { flag: 'wx' })
      await reject()
      fs.unlinkSync(path)
    }
    const marker = join(snapshot, 'manifest.sha256')
    fs.unlinkSync(marker)
    await reject()
  })
})

test('even an internally valid sealed photo export from a later WAL state cannot replace the DB prefix', async t => {
  await withJointLab(async ({ photos, capture, restore, destination, data, pending }) => {
    const real = PhotoStore.prototype.backup
    // Deliberately reproduce a second read of the live index after a later commit.
    const mock = t.mock.method(PhotoStore.prototype, 'backup', directory => real.call(photos, directory))
    const part = data.subarray(30240, 31248)
    await capture(() => photos.chunk(device, pending, 30240, part, sha(part)))
    mock.mock.restore()
    await assert.rejects(restore(), /photo index differs from joint database/)
    assert.equal(fs.existsSync(destination), false)
    assert.equal((await photos.status(device, pending)).next_offset, 31248)
  })
})

for (const [name, sql, error] of [
  ['legacy', 'DROP TABLE location_samples', /missing location_samples/],
  ['R2', 'DROP TABLE r2_audit', /missing r2_audit/],
  ['photo', 'DROP TABLE a3_photos', /missing a3_photos/],
  ['foreign key', 'PRAGMA foreign_keys=OFF; DELETE FROM location_tasks', /strictly equal|foreign key/i]
]) {
  test(`reject ${name} damage before any constructor can repair the snapshot`, async () => {
    await withJointLab(async ({ root, store, capture, restore, snapshot }) => {
      store.db.exec(sql)
      const original = fingerprints(root)
      await assert.rejects(capture(), error)
      assert.equal(fs.existsSync(join(snapshot, 'manifest.sha256')), false)
      await assert.rejects(restore(), /incomplete/)
      assert.deepEqual(fingerprints(root), original)
    })
  })
}

test('missing immutable source file prevents sealing a joint backup', async () => {
  await withJointLab(async ({ root, capture, snapshot, done }) => {
    fs.unlinkSync(join(root, 'photos', `${done}.thumb.jpg`))
    const original = fingerprints(root)
    await assert.rejects(capture(), { code: 'storage_error' })
    assert.equal(fs.existsSync(join(snapshot, 'manifest.sha256')), false)
    assert.deepEqual(fingerprints(root), original)
  })
})

// Synthetic stations only. Exercise Store directly, including SQLite's online backup API.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { Store } from '../lib/store.js'
import { locationHistory } from '../lib/history.js'

const a = 'ws_recover_a', b = 'ws_recover_b', c = 'ws_recover_c'
const at = Date.UTC(2026, 11, 16, 2)
const eventId = n => n.toString(16).padStart(8, '0') + '-1'
const fix = (n, utc = '20261216015900') => ({ type: 'location', event_id: eventId(n), status: 'fix', utc,
  lat_e6: 1000000 + n, lon_e6: 2000000, hdop_x100: 110, sats_used: 7 })
const miss = n => ({ event_id: eventId(n), status: 'no_fix' })
const timeout = n => ({ ...miss(n), type: 'location', reason: 'timeout' })
const sample = (event, index) => ({ ...event, type: 'location_sample', index, elapsed_s: index * 10 })
const history = (s, id, params = {}) => locationHistory(s, id, new URLSearchParams(params))

function record (s, deviceId, frame, receivedAt, dup = false) {
  const result = s.record({ deviceId, receivedAt, direction: 'up', clientId: 'fixture', topic: 'fixture/up', qos: 1, dup,
    payload: JSON.stringify({ v: 1, device_id: deviceId, ...frame }) })
  assert.deepEqual(result, { kind: frame.type + (dup ? '_duplicate' : ''), eventId: frame.event_id,
    ...(frame.index ? { index: frame.index } : {}) })
}

function fixture (t) {
  const dir = mkdtempSync(join(tmpdir(), 'ws-location-recovery-'))
  const path = join(dir, 'location.db')
  let store
  t.after(() => {
    if (store?.db.isOpen) store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { path, open () {
    store?.close()
    store = new Store(path)
    return store
  } }
}

test('online WAL snapshot recovers committed final order despite a stale map pointer and an open write', async t => {
  const source = fixture(t), snapshot = fixture(t)
  const writer = source.open()
  writer.db.exec('PRAGMA wal_autocheckpoint=0; PRAGMA wal_checkpoint(TRUNCATE)')
  // Task 2 is in the middle by task ID, event ID and receive time, but commits its final first.
  for (const n of [1, 2, 3]) record(writer, a, sample(fix(n), 1), at - 30000 + n * 1000)
  record(writer, a, fix(2), at)
  record(writer, a, fix(3), at + 1000)
  record(writer, a, fix(1), at - 1000)
  const expected = writer.latestLocation(a)
  assert.equal(expected.lastFix.event_id, eventId(2))
  assert.equal(expected.latest.event_id, eventId(1))
  writer.db.prepare('UPDATE location_status SET last_fix_event_id=? WHERE device_id=?').run(eventId(3), a)
  assert.equal(writer.latestLocation(a).lastFix.event_id, eventId(3))
  const rows = s => ['messages', 'location_events', 'location_samples', 'location_tasks'].map(table =>
    s.db.prepare(`SELECT rowid AS original_rowid, * FROM ${table} ORDER BY rowid`).all())
  const committed = rows(writer)
  assert.ok(statSync(source.path + '-wal').size > 32)

  const reader = new DatabaseSync(source.path, { readOnly: true })
  try {
    writer.db.exec('BEGIN IMMEDIATE; UPDATE location_events SET lat_e6=0')
    assert.equal(writer.latestLocation(a).latest.lat_e6, 0)
    await backup(reader, snapshot.path)
  } finally {
    reader.close()
    if (writer.db.isTransaction) writer.db.exec('ROLLBACK')
  }
  for (let pass = 0; pass < 2; ++pass) {
    const s = snapshot.open()
    assert.deepEqual(rows(s), committed)
    assert.deepEqual(s.latestLocation(a), expected)
    assert.equal(s.latestLocationTask(a).event_id, eventId(3))
    assert.deepEqual(history(s, a).rows.map(r => r.event_id), [3, 2, 1].map(eventId))
    assert.deepEqual(s.db.prepare('PRAGMA foreign_key_check').all(), [])
    assert.equal(s.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  }
  assert.equal(writer.latestLocation(a).lastFix.event_id, eventId(3))
})

test('reopen repairs wrong and null pointers per station using the first final receipt at +60/+61 seconds', t => {
  const db = fixture(t)
  let s = db.open()
  const edge = fix(1, '20261216020100'), ahead = fix(2, '20261216020101')
  record(s, a, sample(miss(1), 1), at - 120000)
  record(s, a, edge, at)
  record(s, a, ahead, at)
  record(s, b, ahead, at)
  record(s, b, timeout(3), at + 5000)
  record(s, c, ahead, at + 1000)
  assert.deepEqual(history(s, a).rows.map(r => [r.event_id, r.first_received_at, r.received_at, r.eligible]), [
    [ahead.event_id, at, at, false], [edge.event_id, at - 120000, at, true]
  ])
  assert.equal(s.latestLocation(a).lastFix.event_id, edge.event_id)
  assert.equal(s.latestLocation(b).lastFix, null)
  assert.equal(s.latestLocation(b).latest.reason, 'timeout')
  assert.equal(s.latestLocation(c).lastFix.received_at, at + 1000)
  const state = () => [a, b, c].map(id => [s.latestLocation(id), history(s, id)])
  const original = state()
  s.db.prepare('UPDATE location_status SET last_fix_event_id=CASE WHEN device_id=? THEN NULL ELSE ? END')
    .run(c, ahead.event_id)
  s = db.open()
  assert.deepEqual(state(), original)
  for (const id of [a, b, c]) record(s, id, ahead, at + 600000, true)
  record(s, a, edge, at + 610000, true)
  assert.deepEqual(state(), original)
  s = db.open()
  assert.deepEqual(state(), original)
})

test('interleaved station snapshots keep both page boundaries through reopen and opposite fill orders', t => {
  const db = fixture(t)
  let s = db.open()
  // Same keys, reverse task order at B. A's receive clock runs backwards.
  for (let n = 1; n <= 12; ++n) {
    record(s, a, n === 3 ? timeout(n) : sample(miss(n), 12), at - n * 1000)
    record(s, b, fix(13 - n), at + n * 1000)
  }
  const pages = (id, gpsSnapshot) => [1, 2].map(gpsPage => history(s, id, { gpsPage, gpsSnapshot }))
  const pinA = history(s, a).snapshot, pinB = history(s, b).snapshot
  assert.ok(pinB > pinA)
  assert.throws(() => history(s, a, { gpsSnapshot: pinB }), { statusCode: 400 })
  const beforeB = pages(b, pinB)
  const ids = Array.from({ length: 12 }, (_, i) => eventId(i + 1))
  assert.deepEqual(beforeB.flatMap(p => p.rows.map(r => r.event_id)), ids)
  assert.ok(beforeB.every(p => p.rows.every(r => r.samples === 0 && r.eligible)))

  record(s, a, sample(fix(13, '20261216020000'), 12), at + 1000)
  s = db.open()
  record(s, a, sample(miss(13), 1), at + 2000)
  record(s, a, sample(fix(13), 7), at + 3000)
  record(s, a, fix(2), at + 4000)
  record(s, a, sample(miss(3), 1), at + 5000)
  record(s, a, sample(fix(2), 1), at + 6000)
  record(s, a, timeout(1), at + 7000)
  s = db.open()
  const [first, second] = pages(a, pinA)
  assert.deepEqual(first.rows.map(r => r.event_id), ids.slice(2).reverse())
  assert.deepEqual(second.rows.map(r => r.event_id), [eventId(2), eventId(1)])
  assert.deepEqual([first.total, second.total, history(s, a).total], [12, 12, 13])
  assert.deepEqual([first.rows.at(-1), ...second.rows].map(r =>
    [r.first_received_at, r.received_at, r.samples, r.status, r.eligible]), [
    [at - 3000, at - 3000, 1, 'no_fix', false],
    [at - 2000, at + 4000, 2, 'fix', true],
    [at - 1000, at + 7000, 1, 'no_fix', false]
  ])
  const task = s.latestLocationTask(a)
  assert.equal(task.event_id, eventId(13))
  assert.equal(task.first_received_at, at + 1000)
  assert.equal(task.final, null)
  assert.deepEqual([task.received_count, task.valid_count], [3, 2])
  assert.deepEqual(task.samples.map(r => [r.index, r.received_at]), [[1, at + 2000], [7, at + 3000], [12, at + 1000]])
  assert.equal(s.latestLocation(a).latest.event_id, eventId(1))
  assert.equal(s.latestLocation(a).lastFix.event_id, eventId(2))
  assert.deepEqual(pages(b, pinB), beforeB)
  assert.equal(s.latestLocation(b).lastFix.event_id, eventId(12))
})

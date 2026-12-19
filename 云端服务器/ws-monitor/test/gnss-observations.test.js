import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../lib/store.js'
import { auditObservation, observation, storedObservation } from '../lib/gnss-observations.js'

const site = 'ws_obs_demo', other = 'ws_obs_peer', event = '000001d0-1'
const capture = Date.UTC(2026, 11, 16, 1), received = capture + 300000
// Fixed peer digests for the six synthetic A3O1 windows. No control, G or
// device code supplies these to the store, including in wait mode.
const golden = {
  fix6: '01a36985af1ca4119288aa7c38e3b92ed54794b89955fb81fdcf8a3bb684ec39',
  fix12: '49684736d4bf5e5f4041dec23657273e52db1007a20df68c41466d83d04e0144',
  insufficient5: '87590b1732b0877d703d962793d69e26d154c2af671ae5cfff8b3e91996cbff5',
  insufficient0: 'bd72087ce5b96eb812c991449e77d2a3ba5884d0f4b68c0bf10d28774b3566e2',
  timeout: 'ca011bc627b66af08953b3000c19abde54a40f5450d9af6002955d070d52a5aa',
  gnss_error: 'b030de87fd90ea7e08732410bec6f18cfd36d9af60b8733ec490f271bbbaffdd'
}
const indices = Array.from({ length: 12 }, (_, i) => i + 1)
const point = ({ index, elapsed_s, ...fix }) => fix
function windowOf (count) {
  const samples = indices.map(index => {
    const slot = { index, elapsed_s: index * 10 }
    if (index > count) return { ...slot, status: 'no_fix' }
    const utc = new Date(capture + (slot.elapsed_s - 1) * 1000).toISOString().slice(0, 19).replace(/\D/g, '')
    return { ...slot, status: 'fix', utc, lat_e6: 1230000, lon_e6: -2430000, hdop_x100: 110, sats_used: 8 }
  })
  return { samples, final: count >= 6 ? point(samples[0]) : { status: 'no_fix', reason: 'insufficient_samples' } }
}
const unopened = reason => ({ samples: [], final: { status: 'no_fix', reason } })
const groups = { fix6: windowOf(6), fix12: windowOf(12), insufficient5: windowOf(5), insufficient0: windowOf(0),
  timeout: unopened('timeout'), gnss_error: unopened('gnss_error') }
function memory (t) {
  const store = new Store(':memory:')
  t.after(() => store.close())
  return store
}
const frame = (p, id = event, station = site) => ({ v: 1, type: p.index ? 'location_sample' : 'location',
  device_id: station, event_id: id, ...p })
function record (store, body, { at = received, dup = false, ...extra } = {}) {
  return store.record({ deviceId: body.device_id, clientId: 'obs-demo', direction: 'up', topic: 'demo/up', qos: 1,
    receivedAt: at, dup, payload: dup ? JSON.stringify(Object.fromEntries(Object.entries(body).reverse()), null, 1) : JSON.stringify(body),
    ...extra })
}
const evidence = db => db.prepare('SELECT * FROM gnss_observation_conflicts ORDER BY rowid').all()

test('six fixed A3O1 digests, 54 finals/slots in reverse order and 54 semantic replays preserve receipts', t => {
  const store = memory(t)
  for (const [i, [name, { samples, final }]] of Object.entries(groups).entries()) {
    const id = (464 + i).toString(16).padStart(8, '0') + '-1'
    const audit = digest => auditObservation(store.db, site, id, digest)
    assert.deepEqual(audit(), { state: 'waiting', reason: 'INCOMPLETE', sampleCount: 0, hasFinal: false, missing: null, actual: null })
    for (const p of [final, ...samples.toReversed()]) {
      const body = frame(p, id), receipt = { kind: body.type, eventId: id, ...(p.index && { index: p.index }) }
      assert.deepEqual(record(store, body), receipt)
      assert.deepEqual(record(store, body, { at: received + 1000, dup: true }), { ...receipt, kind: receipt.kind + '_duplicate' })
      if (samples.length && p.index !== 1) {
        const missing = indices.slice(0, (p.index ?? 13) - 1)
        assert.deepEqual(audit(golden[name]), { state: 'waiting', reason: 'INCOMPLETE', sampleCount: 12 - missing.length,
          hasFinal: true, missing, actual: null })
        assert.throws(() => storedObservation(store, site, id))
      }
    }
    const actual = golden[name], base = { sampleCount: samples.length, hasFinal: true, missing: [], actual }
    assert.deepEqual(audit(null), { ...base, state: 'waiting', reason: 'RESULT_REFERENCE' })
    assert.deepEqual(audit(actual), { ...base, state: 'verified', reason: null })
    assert.deepEqual(audit(Buffer.from(actual, 'hex')), audit(actual))
    assert.deepEqual(audit(new Uint8Array(Buffer.from(actual, 'hex'))), audit(actual))
    const rebuilt = storedObservation(store, site, id)
    assert.equal(rebuilt.data.length, 368)
    assert.deepEqual(rebuilt, observation(samples, final))
    assert.equal(rebuilt.digest.toString('hex'), actual)
  }
  assert.deepEqual(evidence(store.db), [])
  assert.equal(store.counts(site).messages, 108)
  const { latest, lastFix } = store.latestLocation(site)
  assert.equal(latest.reason, 'gnss_error')
  assert.equal(lastFix.event_id, event)
  assert.equal(lastFix.received_at, received)
})

test('missing final or slot waits for the same station and event, read-only audits leave the caller transaction open', t => {
  const store = memory(t), { samples, final } = groups.fix6
  for (const p of samples) {
    record(store, frame(p, event, other))
    record(store, frame(p, p.index === 7 ? '000001cb-1' : event))
  }
  record(store, frame(final))
  const audit = station => auditObservation(store.db, station, event, golden.fix6)
  assert.deepEqual(audit(site), { state: 'waiting', reason: 'INCOMPLETE', hasFinal: true, sampleCount: 11, missing: [7], actual: null })
  assert.deepEqual(audit(other), { state: 'waiting', reason: 'INCOMPLETE', hasFinal: false, sampleCount: 12, missing: [], actual: null })
  record(store, frame(samples[6]))
  record(store, frame(final, event, other))
  assert.equal(record(store, frame({ ...final, sats_used: 9 }, event, other)), 'location_conflict')
  store.db.exec('DELETE FROM messages; PRAGMA query_only=ON; BEGIN')
  const before = store.db.serialize()
  assert.equal(audit(site).state, 'verified')
  assert.equal(audit(other).reason, 'CONFLICT')
  assert.equal(auditObservation(store.db, site, '000001cb-1').hasFinal, false)
  assert.deepEqual(store.db.serialize(), before)
  assert.ok(store.db.isTransaction)
  store.db.exec('ROLLBACK')
})

test('unopened and zero-valid windows differ, contradictory samples never verify', t => {
  const store = memory(t), p = groups.insufficient0.samples[0]
  record(store, frame(groups.timeout.final))
  assert.equal(auditObservation(store.db, site, event, golden.timeout).state, 'verified')
  record(store, frame(p))
  assert.equal(auditObservation(store.db, site, event).reason, 'WINDOW')
  record(store, frame(p, event, other))
  record(store, frame(groups.gnss_error.final, event, other))
  assert.equal(auditObservation(store.db, other, event, golden.gnss_error).state, 'review')
  const id = '000001d1-1'
  record(store, frame(groups.insufficient0.final, id))
  assert.deepEqual(auditObservation(store.db, site, id).missing, indices)
  for (const slot of groups.insufficient0.samples) record(store, frame(slot, id))
  assert.equal(auditObservation(store.db, site, id).actual, golden.insufficient0)
  assert.equal(auditObservation(store.db, site, id, golden.timeout).reason, 'DIGEST')
})

test('invalid independent references, changed rows and impossible A3O1 groups require review', t => {
  const store = memory(t), { samples, final } = groups.fix6
  for (const p of [...samples, final]) record(store, frame(p))
  const audit = digest => auditObservation(store.db, site, event, digest)
  for (const digest of [golden.fix12, '', golden.fix6.toUpperCase(), Buffer.alloc(32), new Uint8Array(31), 0]) {
    assert.deepEqual(audit(digest), { state: 'review', reason: 'DIGEST', actual: golden.fix6, hasFinal: true, sampleCount: 12, missing: [] })
  }
  store.db.exec('UPDATE location_samples SET sats_used=9 WHERE sample_index=2')
  assert.equal(audit(golden.fix6).reason, 'DIGEST')
  assert.notEqual(audit(golden.fix6).actual, golden.fix6)
  for (const change of ["UPDATE location_events SET utc='20261216010019'", 'UPDATE location_samples SET elapsed_s=39 WHERE sample_index=4',
    "UPDATE location_samples SET utc='20261216010009' WHERE sample_index=2", 'UPDATE location_samples SET sample_index=13 WHERE sample_index=12',
    'UPDATE location_samples SET lat_e6=1 WHERE sample_index=11', 'UPDATE location_samples SET hdop_x100=0 WHERE sample_index=4']) {
    store.db.exec('BEGIN; ' + change)
    assert.equal(audit().state, 'review', change)
    assert.equal(audit(golden.fix6).reason, 'RECOMPUTE', change)
    assert.equal(audit().actual, null)
    store.db.exec('ROLLBACK')
  }
})

test('G2.1 sample and final conflicts survive raw cleanup on both sides, migration, repeat delivery and file reopen', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ws-obs-demo-')), path = join(dir, 'demo.db')
  let store
  try {
    store = new Store(path)
    const { samples, final } = groups.fix6
    for (const p of [final, ...samples]) record(store, frame(p))
    const first = store.latestLocation(site), task = store.latestLocationTask(site)
    // Emulate a store with the original eight tables and no retained messages.
    store.db.exec('DROP TABLE gnss_observation_conflicts; DELETE FROM messages')
    store.close(); store = new Store(path)
    const audit = () => auditObservation(store.db, site, event, golden.fix6)
    assert.equal(audit().state, 'verified')
    const pairs = [[samples[1], { ...samples[1], sats_used: 9 }], [samples[1], { ...samples[1], sats_used: 10 }],
      [final, groups.timeout.final], [samples[11], { ...final, index: 12, elapsed_s: 120 }]]
    for (const [i, [original, changed]] of pairs.entries()) {
      const conflict = frame(changed)
      assert.equal(record(store, conflict, { at: received + i + 1 }), conflict.type + '_conflict')
      assert.equal(record(store, conflict, { at: received + 100, dup: true }), conflict.type + '_conflict')
      assert.equal(record(store, frame(original), { dup: true }).kind, conflict.type + '_duplicate')
      assert.equal(audit().reason, 'CONFLICT')
    }
    store.db.exec('DELETE FROM messages')
    store.close(); store = new Store(path)
    assert.equal(store.counts(site).messages, 0)
    const rows = evidence(store.db)
    assert.equal(rows.length, pairs.length)
    for (const [i, row] of rows.entries()) {
      const [original, changed] = pairs[i]
      assert.equal(row.device_id, site); assert.equal(row.event_id, event); assert.equal(row.sample_index, original.index ?? 0)
      assert.equal(row.original_received_at, received); assert.equal(row.conflict_received_at, received + i + 1)
      assert.deepEqual(JSON.parse(row.original_payload), frame(original))
      assert.deepEqual(JSON.parse(row.conflict_payload), frame(changed))
    }
    assert.equal(storedObservation(store, site, event).digest.toString('hex'), golden.fix6)
    assert.equal(audit().state, 'review'); assert.equal(audit().reason, 'CONFLICT')
    assert.deepEqual(store.latestLocation(site), first)
    assert.deepEqual(store.latestLocationTask(site), task)
    assert.equal(store.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  } finally {
    store?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('commit failure rolls back conflict evidence and raw input together, partial group conflicts take precedence', t => {
  const store = memory(t), original = groups.fix6.samples[1], changed = frame({ ...original, sats_used: 9 })
  record(store, frame(original))
  store.db.exec(`CREATE TABLE parent (id INTEGER PRIMARY KEY);
    CREATE TABLE child (id INTEGER REFERENCES parent DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER fail_at_commit AFTER INSERT ON gnss_observation_conflicts BEGIN INSERT INTO child VALUES(1); END`)
  assert.throws(() => record(store, changed), /FOREIGN KEY/)
  assert.equal(store.db.isTransaction, false)
  assert.deepEqual(evidence(store.db), [])
  assert.equal(store.counts(site).messages, 1)
  assert.equal(auditObservation(store.db, site, event).reason, 'INCOMPLETE')
  store.db.exec('DROP TRIGGER fail_at_commit')
  assert.equal(record(store, changed), 'location_sample_conflict')
  assert.equal(store.counts(site).messages, 2)
  assert.equal(auditObservation(store.db, site, event).reason, 'CONFLICT')
})

test('raw-only input and S1 retries cannot create conflict evidence or change G2.1 receipts', t => {
  const store = memory(t), original = frame(groups.timeout.final), changed = frame(groups.gnss_error.final)
  assert.deepEqual(record(store, original), { kind: 'location', eventId: event })
  for (const opts of [{ g2: false }, { direction: 'down' }, { deviceId: other }]) assert.equal(record(store, changed, opts), 'raw')
  assert.equal(record(store, { ...changed, local_id: 459 }), 'raw')
  assert.equal(record(store, changed, { payload: JSON.stringify(changed).replace('{', '{"v":1,') }), 'raw')
  const batch = '0000000100000001', end = { v: 1, device_id: site, type: 'soil_end', batch, total: 1 }
  const reading = { v: 1, device_id: site, batch, total: 1, slot: 0, boot_id: '00000001', seq: 1, valid: true,
    sampled_at: capture / 1000, temperature_c: 18, moisture_pct: 42, ec_us_cm: 10, ph: 6 }
  assert.equal(record(store, reading), 'reading')
  assert.equal(record(store, reading, { dup: true }), 'duplicate')
  assert.deepEqual(record(store, end), { kind: 'soil_end', receipt: `S1:${batch}:1:1:1:0000000001` })
  assert.deepEqual(record(store, original, { dup: true }), { kind: 'location_duplicate', eventId: event })
  assert.deepEqual(evidence(store.db), [])
  assert.equal(auditObservation(store.db, site, event).reason, 'RESULT_REFERENCE')
})

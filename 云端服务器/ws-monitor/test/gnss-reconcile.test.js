import test from 'node:test'
import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import { Store } from '../lib/store.js'
import { Control } from '../lib/control.js'
import { PermitLab, op, state } from '../tools/gnss-permit-model.mjs'
import { grantRequest } from '../tools/gnss-wire-model.mjs'
import { capture, epoch, now, windows } from '../tools/gnss-wire-vectors.mjs'
import { storedObservation } from '../tools/gnss-observation.mjs'
import { reconciliationSnapshot, reconcile } from '../tools/gnss-reconcile-model.mjs'

const site = 'ws_dev_demo', other = 'ws_obs_demo'
// Public A3O1 vectors, not computed from the rows about to be audited.
const golden = {
  fix6: '01a36985af1ca4119288aa7c38e3b92ed54794b89955fb81fdcf8a3bb684ec39',
  fix12: '49684736d4bf5e5f4041dec23657273e52db1007a20df68c41466d83d04e0144',
  insufficient5: '87590b1732b0877d703d962793d69e26d154c2af671ae5cfff8b3e91996cbff5',
  insufficient0: 'bd72087ce5b96eb812c991449e77d2a3ba5884d0f4b68c0bf10d28774b3566e2',
  timeout: 'ca011bc627b66af08953b3000c19abde54a40f5450d9af6002955d070d52a5aa',
  gnss_error: 'b030de87fd90ea7e08732410bec6f18cfd36d9af60b8733ec490f271bbbaffdd'
}

// Kept separately by the test at capture time. Recovery never manufactures it.
const pin = (snapshot, generation) => Object.freeze({ generation, digest: hash('sha256', snapshot.manifest) })
function fixture (t) {
  const store = new Store(':memory:'), ledger = new PermitLab(store.db)
  t.after(() => store.close())
  const references = [], links = new Map()
  let generation = 0, at = (now + 300) * 1000
  function bind (name, { station = site, local = 459, cmd = 0 } = {}) {
    if (!links.has(station)) {
      ledger.provision(station, epoch, 464)
      links.set(station, ledger.connect(station, epoch, true))
    }
    const link = links.get(station), expiry = cmd ? now + 30 : 0
    // Synthetic evidence of a sent L only. No scheduler, device result or start.
    if (cmd) ledger.sentL(station, epoch, cmd, expiry)
    const fields = { epoch, local, cmd, requested: cmd ? now : capture,
      ...(!cmd && { captured: capture, digest: Buffer.from(golden[name], 'hex') }) }
    const reserved = ledger.exchange(link, link.seq + 1, grantRequest(op.reserve, fields), now)
    assert.equal(reserved[3], state.reserved)
    const n = reserved.readUInt32LE(12), confirm = grantRequest(op.confirm, { ...fields, n })
    assert.equal(ledger.exchange(link, link.seq + 1, confirm, now)[3], state.bound)
    const ref = { site: station, confirm: confirm.toString('hex'), expiry, digest: null }
    references.push(ref)
    return { ref, key: { site: station, state_epoch: epoch, local, n, command_id: cmd },
      eventId: n.toString(16).padStart(8, '0') + '-1', ...windows[name] }
  }
  function record (job, point, dup = false) {
    const deviceId = job.key.site, type = point.index ? 'location_sample' : 'location'
    const frame = { v: 1, device_id: deviceId, type, event_id: job.eventId, ...point }
    return store.record({ deviceId, receivedAt: at++, clientId: 'demo', direction: 'up', topic: 'demo/up', qos: 1, dup,
      payload: JSON.stringify(dup ? Object.fromEntries(Object.entries(frame).reverse()) : frame) })
  }
  // Check the actual committed Store result. Format its existing broker receipt
  // locally, without starting a broker or delivering anything.
  function saved (job, point, dup = false) {
    const result = record(job, point, dup), type = point.index ? 'location_sample' : 'location'
    assert.deepEqual(result, { kind: type + (dup ? '_duplicate' : ''), eventId: job.eventId,
      ...(point.index && { index: point.index }) })
    const id = `${job.key.site}:${result.eventId}`
    return result.index ? `sample_saved:${id}:${result.index}` : `saved:${id}`
  }
  function checkpoint () {
    const snapshot = reconciliationSnapshot(store, ++generation, references)
    return { snapshot, latest: pin(snapshot, generation) }
  }
  function audit (job, { snapshot, latest } = checkpoint()) { return reconcile(snapshot, latest, job.key) }
  return { store, ledger, references, bind, record, saved, checkpoint, audit }
}

test('six public A3O1 groups: finals first, 12..1, 54 commits and 54 reordered duplicates, no synthetic slots', t => {
  const x = fixture(t), jobs = []
  for (const [name, digest] of Object.entries(golden)) {
    const j = x.bind(name, { local: 456 + jobs.length })
    jobs.push({ j, digest })
    for (const p of [j.final, ...j.samples.toReversed()]) {
      const receipt = x.saved(j, p)
      assert.equal(x.saved(j, p, true), receipt)
      const result = x.audit(j)
      if (j.samples.length && p.index !== 1) {
        assert.equal(result.state, 'waiting')
        assert.deepEqual(result.missing, j.samples.slice(0, (p.index ?? 13) - 1).map(s => s.index))
      } else assert.deepEqual(result, { state: 'verified', digest, eventId: j.eventId, hasFinal: true, sampleCount: j.samples.length })
    }
  }
  assert.equal(x.store.counts(site).messages, 108)
  const last = x.store.latestLocation(site), copy = x.checkpoint()
  assert.equal(last.latest.event_id, jobs.at(-1).j.eventId)
  assert.equal(last.lastFix.event_id, jobs[0].j.eventId)
  for (const { j, digest } of jobs) assert.equal(x.audit(j, copy).digest, digest)
  assert.deepEqual(x.store.latestLocation(site), last)
  assert.deepEqual(x.store.db.serialize(), copy.snapshot.image)
})

test('L 105, local 459 -> n 464: saved, complete content and command execution are separate facts', t => {
  const x = fixture(t), j = x.bind('fix6', { cmd: 105 })
  // Seed an unresolved historical command with its sent audit in the isolated
  // fixture only. No delivery, fabricated ACCEPTED, terminal or status update.
  const c = new Control(x.store.db, { keyFor: () => null, now: () => (now + 600) * 1000 })
  c.run(`INSERT INTO r2_command (device,request,epoch,command_id,actor,params,created_at,expiry,state,pending,sent_at,due)
    VALUES (?,'demo-L',?,105,'fixture',?,?,?,'unknown',1,?,?)`, site, epoch,
  JSON.stringify({ op: 'L', ttl_s: 30 }), now * 1000, now + 30, now * 1000, (now + 30) * 1000)
  c.run(`INSERT INTO r2_audit(device,at,actor,request,event) VALUES (?,?,'server','demo-L','sent')`, site, now * 1000)
  const pending = c.pending(site)
  assert.equal(pending.state, 'unknown'); assert.equal(pending.event_id, null)
  assert.equal(j.key.n, 464)
  assert.equal(x.saved(j, j.final), 'saved:ws_dev_demo:000001d0-1')
  assert.equal(x.audit(j).reason, 'INCOMPLETE')
  for (const p of j.samples.toReversed()) assert.equal(x.saved(j, p), `sample_saved:ws_dev_demo:000001d0-1:${p.index}`)
  const before = x.checkpoint()
  assert.equal(x.audit(j, before).reason, 'RESULT_REFERENCE')
  // Simulate independent result evidence after the original TTL, not a new G.
  j.ref.digest = golden.fix6
  const after = x.checkpoint()
  assert.equal(x.audit(j, after).state, 'verified')
  assert.throws(() => reconcile(before.snapshot, after.latest, j.key), /REVIEW/)
  const link = x.ledger.connect(site, epoch, true)
  const response = x.ledger.exchange(link, 1, grantRequest(op.query, { epoch, local: 459, cmd: 105, n: 464, requested: now }), now + 600)
  assert.equal(response[3], state.bound); assert.equal(response.readUInt32LE(12), 464)
  assert.equal(x.ledger.get('SELECT cursor FROM station').cursor, 465)
  assert.equal(x.ledger.get('SELECT expiry FROM orders WHERE cmd=105').expiry, now + 30)
  assert.deepEqual(c.pending(site), pending)
  assert.equal(c.one("SELECT count(*) n FROM r2_audit WHERE event='sent'").n, 1)
  assert.deepEqual(x.store.db.serialize(), after.snapshot.image)
})

test('recovery requires external latest generation AND manifest digest, rejects old or mixed copies and open writes', t => {
  const x = fixture(t), j = x.bind('timeout'), old = x.checkpoint()
  x.saved(j, j.final)
  const { snapshot, latest } = x.checkpoint()
  for (const bad of [undefined, {}, { generation: latest.generation }, { digest: latest.digest },
    { ...latest, generation: old.latest.generation }, { ...latest, digest: old.latest.digest }, old.latest]) {
    assert.throws(() => reconcile(snapshot, bad, j.key), /REVIEW/)
  }
  assert.throws(() => reconcile(old.snapshot, latest, j.key), /REVIEW/)
  assert.throws(() => reconcile({ ...snapshot, image: old.snapshot.image }, latest, j.key), /REVIEW/)
  const broken = Buffer.from(snapshot.image); broken[0] ^= 1
  assert.throws(() => reconcile({ ...snapshot, image: broken }, latest, j.key), /REVIEW/)
  const unknown = { ...snapshot, manifest: snapshot.manifest.replace('lab/1', 'lab/0') }
  assert.throws(() => reconcile(unknown, pin(unknown, latest.generation), j.key), /REVIEW_MANIFEST/)
  x.store.db.exec('BEGIN IMMEDIATE')
  try { assert.throws(() => x.checkpoint(), /REVIEW/) } finally { x.store.db.exec('ROLLBACK') }
  for (let i = 0; i < 2; i++) assert.equal(reconcile(snapshot, latest, j.key).digest, golden.timeout)
  // A coherent rollback of both inputs cannot be detected by this model.
  assert.equal(x.audit(j, old).state, 'waiting')
})

test('exact site, state_epoch, local, n, command and original confirm fingerprint required even with a fresh pin', t => {
  const x = fixture(t), j = x.bind('timeout', { cmd: 105 })
  j.ref.digest = golden.timeout; x.saved(j, j.final)
  const copy = x.checkpoint()
  for (const patch of [{ site: other }, { state_epoch: '22'.repeat(16) }, { local: 464 }, { n: 459 },
    { command_id: 0 }, { command_id: 106 }, { n: '464' }]) {
    assert.throws(() => reconcile(copy.snapshot, copy.latest, { ...j.key, ...patch }), /REVIEW_IDENTITY/)
  }
  const original = { ...j.ref }
  for (const i of [2, 5, 21, 25, 29, 33]) {
    const altered = Buffer.from(original.confirm, 'hex'); altered[i] ^= 1
    j.ref.confirm = altered.toString('hex')
    assert.throws(() => x.audit(j), /REVIEW_BINDING/)
  }
  Object.assign(j.ref, original); j.ref.expiry++
  assert.throws(() => x.audit(j), /REVIEW_BINDING/)
  Object.assign(j.ref, original); x.references.push(j.ref)
  assert.throws(() => x.audit(j), /REVIEW_DUPLICATE_REFERENCE/)
  x.references.pop()
  for (const status of [state.reserved, state.cancelled]) {
    x.ledger.run('UPDATE grants SET status=?', status)
    assert.throws(() => x.audit(j), /REVIEW_BINDING/)
  }
  x.ledger.run('UPDATE grants SET status=?', state.bound)
  x.ledger.run('DELETE FROM orders')
  assert.throws(() => x.checkpoint(), /REVIEW/)
})

test('same n at two stations and local as event number cannot fill a gap, even with matching bytes', t => {
  const x = fixture(t), a = x.bind('fix6'), b = x.bind('fix6', { station: other })
  assert.equal(a.eventId, b.eventId)
  assert.equal(x.audit(a).missing, null)
  for (const p of a.samples) {
    x.saved(b, p)
    if (p.index !== 7) x.saved(a, p)
  }
  assert.equal(x.audit(b).hasFinal, false); assert.equal(x.audit(b).state, 'waiting')
  x.saved(a, a.final); x.saved(b, b.final)
  x.saved({ ...a, eventId: '000001cb-1' }, a.samples[6])
  assert.equal(x.audit(b).state, 'verified')
  assert.deepEqual(x.audit(a).missing, [7])
  x.saved(a, a.samples[6]); assert.equal(x.audit(a).state, 'verified')
  assert.equal(x.record(b, { ...b.final, sats_used: 9 }), 'location_conflict')
  assert.equal(x.audit(b).reason, 'CONFLICT'); assert.equal(x.audit(a).state, 'verified')
})

for (const kind of ['location', 'location_sample']) {
  test(`${kind} conflict survives restart and duplicate saved even when the first rows still hash correctly`, t => {
    const x = fixture(t), j = x.bind('fix6')
    for (const p of [j.final, ...j.samples]) x.saved(j, p)
    const prior = x.checkpoint(), p = kind === 'location' ? j.final : j.samples[1]
    assert.equal(x.audit(j, prior).state, 'verified')
    assert.equal(x.record(j, { ...p, sats_used: 9 }), kind + '_conflict')
    x.saved(j, p, true)
    assert.equal(storedObservation(x.store, site, j.eventId).digest.toString('hex'), golden.fix6)
    const latest = x.checkpoint()
    assert.throws(() => reconcile(prior.snapshot, latest.latest, j.key), /REVIEW/)
    for (let i = 0; i < 2; i++) assert.equal(x.audit(j, latest).reason, 'CONFLICT')
    assert.deepEqual(x.store.db.serialize(), latest.snapshot.image)
  })
}

test('unopened timeout and zero valid fixes are distinct, contradictory window and representative require review', t => {
  const x = fixture(t), a = x.bind('timeout'), b = x.bind('insufficient0', { local: 460 }), c = x.bind('fix6', { local: 461 })
  x.saved(a, a.final); x.saved(b, b.final)
  assert.equal(x.audit(a).digest, golden.timeout); assert.equal(x.audit(b).missing.length, 12)
  for (const p of b.samples) x.saved(b, p)
  assert.equal(x.audit(b).digest, golden.insufficient0)
  x.saved(a, b.samples[0]); assert.equal(x.audit(a).reason, 'WINDOW')
  x.saved(c, { ...c.final, sats_used: 9 })
  for (const p of c.samples) x.saved(c, p)
  assert.equal(x.audit(c).detail, 'REPRESENTATIVE')
})

test('13 saved rows with a different valid digest cannot close the group or alter the original commitment', t => {
  const x = fixture(t), j = x.bind('fix6')
  assert.equal(x.record(j, { ...j.final, local_id: j.key.local }), 'raw')
  x.saved(j, j.final)
  for (const p of j.samples) x.saved(j, p.index === 2 ? { ...p, sats_used: 9 } : p)
  const result = x.audit(j)
  assert.equal(result.state, 'review'); assert.equal(result.reason, 'DIGEST')
  assert.equal(result.expected, golden.fix6); assert.notEqual(result.actual, result.expected)
  j.ref.digest = result.actual
  assert.throws(() => x.audit(j), /REVIEW_REFERENCE_DIGEST/)
  j.ref.digest = null
  x.ledger.run('DELETE FROM messages WHERE id=2')
  assert.equal(x.audit(j).reason, 'HISTORY')
})

// Node 26 in-memory design experiment. No firmware, broker, credentials or disk DB.
// G/g and the independent trusted checkpoints below are hypothetical, not rc1.
import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { observation } from './gnss_observation.mjs'
import { Store } from '../../../../云端服务器/ws-monitor/lib/store.js'
import { locationHistory } from '../../../../云端服务器/ws-monitor/lib/history.js'

const station = 'ws_dev_demo', epoch = '11'.repeat(16), MAX = 0xffffffff
const event = n => n.toString(16).padStart(8, '0') + '-1'
const sha = data => hash('sha256', data)
const utc = s => new Date(s * 1000).toISOString().slice(0, 19).replace(/\D/g, '')
const check = (ok, reason) => { if (!ok) throw new Error(reason) }
const card = new DatabaseSync(':memory:'), ledger = new DatabaseSync(':memory:')
const store = new Store(':memory:') // unchanged G2.1 validator and location tables
const one = (db, sql, ...args) => db.prepare(sql).get(...args)
const run = (db, sql, ...args) => db.prepare(sql).run(...args)
const job = id => one(card, 'SELECT * FROM job WHERE id=?', id)
const held = (site, id) => one(ledger, 'SELECT * FROM held WHERE site=? AND epoch=? AND id=?', site, epoch, id)
const [RESERVE, QUERY, CONFIRM, CANCEL] = [1, 2, 3, 4]
const [ABSENT, RESERVED, BOUND, CANCELLED] = [0, 1, 2, 3]
const [LOCAL, BOOT, REMOTE] = [1, 2, 3] // boot is a possible source, not an A3 startup action
const [WAIT, OBSERVE] = [0, 1]

// Simulate an independent, non-rollbackable witness. This is an assumption,
// not clone detection by TF, a claim of atomic cross-store writes, or a backup.
const witness = new Map()
const seal = db => witness.set(db, sha(db.serialize()))
const verify = db => check(witness.get(db) === sha(db.serialize()), 'REVIEW')
function commit (db, fn) {
  verify(db)
  db.exec('BEGIN IMMEDIATE')
  try {
    const value = fn()
    db.exec('COMMIT')
    seal(db)
    return value
  } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); throw e }
}

let session, seq, pending, starts = 0
function reboot () {
  session = pending = null
  // Re-open only the durable image. A spent start may have reached hardware.
  card.deserialize(card.serialize())
  commit(card, () => card.exec("UPDATE job SET phase='interrupted' WHERE phase='running'"))
}
function connect (salt) { session = salt; seq = 0; pending = null }
function create (at, mode, source = LOCAL, cmd = 0) {
  return commit(card, () => {
    const id = one(card, 'SELECT next FROM counter').next
    check(id > 0 && id < MAX, 'LOCAL_EXHAUSTED') // a3_app.c nextId guard
    card.exec('UPDATE counter SET next=next+1')
    if (mode === 'photo') run(card, 'INSERT INTO photo VALUES (?)', id)
    else {
      check(source === REMOTE ? cmd > 0 && mode === WAIT : !cmd, 'SOURCE')
      run(card, 'INSERT INTO job(id,requested,mode,source,cmd) VALUES(?,?,?,?,?)', id, at, mode, source, cmd)
    }
    return id
  })
}
function start (id, at) {
  commit(card, () => {
    const j = job(id)
    check(j.phase === 'waiting' && (j.mode === OBSERVE ? !j.n : session && j.state === BOUND && j.salt === session), 'NO_START')
    run(card, "UPDATE job SET phase='running',captured=? WHERE id=?", at, id)
  })
  ++starts // simulated hardware call only after durable one-use marker
}
function finish (id) {
  // Synthetic 12 closed slots. Identical positions/HDOP tie on the first slot.
  commit(card, () => {
    const j = job(id)
    check(j.phase === 'running', 'NO_CAPTURE')
    const slots = Array.from({ length: 12 }, (_, i) => ({ index: i + 1, elapsed_s: 10 * (i + 1),
      status: 'fix', utc: utc(j.captured + i * 10 + 9), lat_e6: j.mode === OBSERVE ? 1230000 : 1234567,
      lon_e6: -2430000, hdop_x100: 110, sats_used: 8 }))
    const { index, elapsed_s, ...final } = slots[0]
    run(card, "UPDATE job SET phase='complete',body=? WHERE id=?", JSON.stringify([...slots, final]), id)
  })
}

// Little-endian plaintext sketch. Authenticated station, active salt, sequence
// and state_epoch binding are supplied by the assumed established session.
// Only measure A3. + base64url lengths, without implementing a crypto channel.
const wire = (plain, overhead) => 3 + Buffer.alloc(plain.length + overhead).toString('base64url').length
function request (id, op) {
  verify(card)
  const j = job(id)
  check(session && (j.mode === WAIT || j.phase === 'complete'), 'NOT_READY')
  const b = Buffer.alloc(73)
  b.set([71, 1, op, j.mode, j.source]) // G, version, verb, mode, source
  b.write(epoch, 5, 'hex')
  const offline = j.mode === OBSERVE
  const fields = [id, j.cmd, j.n || 0, j.requested, offline ? j.captured : 0]
  fields.forEach((x, i) => b.writeUInt32LE(x, 21 + i * 4))
  if (offline) {
    const samples = JSON.parse(j.body), final = samples.pop()
    b.write(sha(observation({ samples, final })), 41, 'hex')
  }
  assert.equal(wire(b, 36), 149)
  return (pending = { site: station, salt: session, up: ++seq, b })
}
function dispatch ({ site, salt, up, b }) {
  check(session && session === salt && b.length === 73 && b[0] === 71 && b[1] === 1, 'SESSION')
  const op = b[2], id = b.readUInt32LE(21), cmd = b.readUInt32LE(25), n = b.readUInt32LE(29)
  check(b.toString('hex', 5, 21) === epoch && id && [RESERVE, QUERY, CONFIRM, CANCEL].includes(op), 'REVIEW')
  // Logical identity survives a new salt. Compare all immutable request fields,
  // excluding the verb and the possibly not-yet-known assigned number.
  const fp = sha(Buffer.concat([b.subarray(0, 2), b.subarray(3, 29), b.subarray(33)]))
  return commit(ledger, () => {
    const s = one(ledger, 'SELECT * FROM stations WHERE site=?', site)
    check(s && !s.paused, 'REVIEW')
    let row = held(site, id)
    check(!row || row.fp === fp, 'IDENTITY_CONFLICT')
    check(!n || row?.n === n, 'NUMBER_MISMATCH')
    const key = [site, epoch, salt, id]
    const seen = one(ledger, 'SELECT 1 FROM sessions WHERE site=? AND epoch=? AND salt=? AND id=?', ...key)
    check(!row || seen || op === QUERY, 'QUERY_FIRST')
    if (!seen) run(ledger, 'INSERT INTO sessions VALUES(?,?,?,?)', ...key)
    if (!row && (op === RESERVE || op === CANCEL)) {
      let number = null
      if (op === RESERVE) {
        number = s.next
        while (number <= MAX && one(ledger, 'SELECT 1 FROM held WHERE site=? AND n=?', site, number)) ++number
        check(number > 0 && number <= MAX, 'EXHAUSTED')
        run(ledger, 'UPDATE stations SET next=? WHERE site=?', number + 1, site)
      }
      run(ledger, 'INSERT INTO held VALUES(?,?,?,?,?,?,?)', site, epoch, id, cmd || null, fp, number, op === CANCEL ? CANCELLED : RESERVED)
    } else if (op === CONFIRM) {
      check(n && row && row.state !== CANCELLED, 'NO_GRANT')
      run(ledger, 'UPDATE held SET state=? WHERE site=? AND n=?', BOUND, site, n)
    } else if (op === CANCEL) {
      check(row.state !== BOUND, 'TOO_LATE')
      run(ledger, 'UPDATE held SET state=? WHERE site=? AND epoch=? AND id=?', CANCELLED, site, epoch, id)
    }
    row = held(site, id)
    const reply = Buffer.alloc(20)
    reply.set([103, 1, op, row?.state ?? ABSENT]) // g, version, verb, state
    const fields = [id, cmd, row?.n || 0, up]
    fields.forEach((x, i) => reply.writeUInt32LE(x, 4 + 4 * i))
    assert.equal(wire(reply, 20), 57)
    return { site, salt, reply }
  })
}
function accept ({ site, salt, reply }) {
  check(reply.length === 20 && reply[0] === 103 && reply[1] === 1, 'INVALID_REPLY')
  const id = reply.readUInt32LE(4), n = reply.readUInt32LE(12), state = reply[3]
  check(state === CANCELLED || (state === ABSENT && !n && reply[2] === QUERY) ||
    (n && (state === RESERVED || state === BOUND)), 'INVALID_REPLY')
  check(pending && session === salt && site === station && reply[2] === pending.b[2] &&
    reply.readUInt32LE(16) === pending.up && id === pending.b.readUInt32LE(21) &&
    reply.readUInt32LE(8) === pending.b.readUInt32LE(25), 'STALE')
  commit(card, () => {
    const j = job(id)
    check((!j.n || j.n === n) && (!j.state || j.state === state || j.state === RESERVED && state >= BOUND), 'REVIEW')
    run(card, 'UPDATE job SET n=?,state=?,salt=? WHERE id=?', n || null, state, salt, id)
  })
  pending = null
  return n
}
const exchange = (id, op) => accept(dispatch(request(id, op)))
function frames (id) {
  verify(card)
  const j = job(id)
  check(j.state === BOUND && j.phase === 'complete', 'UNMAPPED')
  return JSON.parse(j.body).map(item => ({ v: 1, type: item.index ? 'location_sample' : 'location',
    device_id: station, event_id: event(j.n), ...item }))
}
function record (m, receivedAt) {
  const payload = JSON.stringify(m)
  assert.ok(Buffer.byteLength(payload) <= 320)
  return store.record({ deviceId: station, direction: 'up', clientId: 'lab', topic: 'lab/up', qos: 1, dup: false, receivedAt, payload })
}
function receipt (r) {
  if (!r?.eventId) return null
  return r.index ? `sample_saved:${station}:${r.eventId}:${r.index}` : `saved:${station}:${r.eventId}`
}
function upload (id, at) {
  for (const [i, m] of frames(id).entries()) {
    const result = record(m, at + i * 1000)
    assert.equal(result.kind, m.type)
    const retry = record(m, at + i * 1000 + 500)
    assert.equal(retry.kind, m.type + '_duplicate')
    const expected = i < 12 ? `sample_saved:${station}:${event(job(id).n)}:${i + 1}` : `saved:${station}:${event(job(id).n)}`
    assert.equal(receipt(result), expected)
    assert.equal(receipt(retry), expected)
    assert.ok(expected.length <= 63)
  }
  const t = store.latestLocationTask(station)
  assert.equal(t.received_count, 12)
  assert.equal(t.final.utc, utc(job(id).captured + 9))
  assert.equal(t.final.received_at, at + 12000)
  t.samples.forEach((s, i) => assert.deepEqual([s.index, s.elapsed_s, s.utc], [i + 1, (i + 1) * 10, utc(job(id).captured + i * 10 + 9)]))
}

try {
  card.exec(`CREATE TABLE counter(next INTEGER); INSERT INTO counter VALUES(455);
    CREATE TABLE photo(id INTEGER PRIMARY KEY);
    CREATE TABLE job(id INTEGER PRIMARY KEY, requested INTEGER, mode INTEGER, source INTEGER, cmd INTEGER,
      n INTEGER UNIQUE, state INTEGER DEFAULT 0, salt TEXT, phase TEXT DEFAULT 'waiting', captured INTEGER, body TEXT);
    CREATE UNIQUE INDEX remote_request ON job(cmd) WHERE cmd>0;`)
  ledger.exec(`CREATE TABLE stations(site TEXT PRIMARY KEY, next INTEGER, paused INTEGER DEFAULT 0);
    CREATE TABLE sessions(site TEXT, epoch TEXT, salt TEXT, id INTEGER, PRIMARY KEY(site,epoch,salt,id));
    CREATE TABLE held(site TEXT, epoch TEXT, id INTEGER, cmd INTEGER, fp TEXT, n INTEGER, state INTEGER,
      PRIMARY KEY(site,epoch,id), UNIQUE(site,n), UNIQUE(site,epoch,cmd));`)
  run(ledger, 'INSERT INTO stations(site,next) VALUES(?,456),(?,456)', station, 'other')
  // Synthetic union of historical tasks, samples, finals, controls and unresolved grants.
  for (const n of [456, 457, 458, 459, 460, 0xfffffff0]) {
    run(ledger, "INSERT INTO held VALUES(?,'legacy',?,NULL,NULL,?,?)", station, n, n, BOUND)
  }
  seal(card); seal(ledger)
  const t = Date.UTC(2026, 11, 16, 1) / 1000
  const firstPhoto = create(t, 'photo'), immediate = create(t, OBSERVE)
  start(immediate, t); finish(immediate)
  const frozen = job(immediate).body
  assert.throws(() => frames(immediate), /UNMAPPED/)
  const waiting = create(t + 200, WAIT)
  reboot()
  assert.throws(() => start(waiting, t + 201), /NO_START/)
  assert.equal(job(waiting).captured, null)
  assert.equal(job(immediate).body, frozen)
  assert.equal(one(ledger, 'SELECT count(*) c FROM held').c, 6)
  connect('A')
  const req = request(waiting, RESERVE), lost = dispatch(req)
  assert.deepEqual(dispatch(req), lost)
  const invalid = Buffer.from(lost.reply)
  invalid.writeUInt32LE(0, 12)
  assert.throws(() => accept({ ...lost, reply: invalid }), /INVALID_REPLY/)
  assert.equal(dispatch({ ...req, site: 'other' }).reply.readUInt32LE(12), 456)
  assert.throws(() => accept(dispatch({ ...req, site: 'other' })), /STALE/)
  console.log('LAB G/g plaintext LE 73/20 B, envelope lengths 149/57 B', req.b.toString('hex'), lost.reply.toString('hex'))
  reboot(); connect('B')
  assert.throws(() => accept(lost), /STALE/)
  assert.throws(() => exchange(waiting, RESERVE), /QUERY_FIRST/)
  assert.equal(exchange(waiting, QUERY), 461)
  assert.throws(() => start(waiting, t + 400), /NO_START/)
  dispatch(request(waiting, CONFIRM)) // reply lost after binding
  reboot(); connect('C')
  assert.equal(exchange(waiting, QUERY), 461)
  assert.equal(exchange(waiting, CONFIRM), 461)
  commit(card, () => card.exec(`CREATE TRIGGER fail_start BEFORE UPDATE OF phase ON job
    WHEN NEW.phase='running' BEGIN SELECT RAISE(ABORT,'WRITE_FAILED'); END`))
  assert.throws(() => start(waiting, t + 500), /WRITE_FAILED/)
  assert.equal(job(waiting).phase, 'waiting')
  assert.equal(starts, 1)
  commit(card, () => card.exec('DROP TRIGGER fail_start'))
  const preStart = card.serialize()
  start(waiting, t + 600); finish(waiting)
  assert.equal(job(waiting).requested, t + 200)
  assert.throws(() => start(waiting, t + 700), /NO_START/)
  assert.throws(() => exchange(waiting, CANCEL), /TOO_LATE/)
  const originalObservation = request(immediate, RESERVE)
  assert.equal(originalObservation.b.toString('hex', 41), '49684736d4bf5e5f4041dec23657273e52db1007a20df68c41466d83d04e0144')
  assert.equal(accept(dispatch(originalObservation)), 462)
  assert.equal(exchange(immediate, CONFIRM), 462)
  reboot(); connect('D')
  assert.equal(exchange(immediate, QUERY), 462)
  assert.throws(() => start(immediate, t + 800), /NO_START/)
  assert.equal(job(immediate).body, frozen)
  assert.deepEqual(request(immediate, QUERY).b.subarray(41), originalObservation.b.subarray(41))
  assert.equal(accept(dispatch(pending)), 462)
  console.log('PASS A3O1 fix12 unchanged across grant, binding, reboot and query')
  assert.deepEqual([firstPhoto, immediate, waiting, create(t + 800, 'photo'), starts], [455, 456, 457, 458, 2])
  console.log('PASS photo 455/458, offline 456 -> 462, wait 457 -> 461; lost grant/confirm, reboot, two starts')

  upload(immediate, (t + 900) * 1000)
  upload(waiting, (t + 1000) * 1000)
  const [sample] = frames(immediate), final = frames(immediate).at(-1)
  assert.equal(record({ ...sample, local_id: immediate }, t * 1000), 'raw')
  assert.equal(record({ ...sample, elapsed_s: 20 }, t * 1000), 'raw')
  assert.equal(record({ ...sample, lon_e6: 1 }, t * 1000), 'location_sample_conflict')
  assert.equal(record({ ...final, lon_e6: 1 }, t * 1000), 'location_conflict')
  assert.equal(receipt(record({ ...final, lon_e6: 1 }, t * 1000)), null)
  assert.equal(store.latestLocation(station).lastFix.utc, utc(t + 609))
  console.log('PASS Store 26 originals + 26 duplicates, 12x10s per task, exact receipts, UTC', final.utc, 'vs', utc(t + 609))
  // A previously unseen older final belongs in history, without moving the map.
  function insert (site, m, at, kind = 'location') {
    const r = store.record({ deviceId: site, direction: 'up', clientId: 'lab', topic: site + '/up', qos: 1,
      dup: false, receivedAt: at, payload: JSON.stringify({ ...m, device_id: site }) })
    assert.deepEqual(r, { kind, eventId: m.event_id })
  }
  const newer = frames(waiting).at(-1)
  for (const [m, elapsed, kind] of [[newer, 1800], [final, 1860], [newer, 1920, 'location_duplicate']]) {
    insert('other', m, (t + elapsed) * 1000, kind)
    const { lastFix, latest } = store.latestLocation('other')
    assert.deepEqual([lastFix.lat_e6, lastFix.utc, lastFix.event_id], [1234567, '20261216011009', event(461)])
    assert.equal(latest.event_id, elapsed === 1800 ? event(461) : event(462))
    assert.equal(store.latestLocationTask('other').event_id, latest.event_id)
  }
  assert.equal(store.latestLocation('other').latest.utc, '20261216010009')
  const history = site => locationHistory(store, site, new URLSearchParams()).rows
  assert.deepEqual(history('other').map(r => [r.event_id, r.utc, r.lat_e6, r.received_at]), [
    [event(462), '20261216010009', 1230000, (t + 1860) * 1000],
    [event(461), '20261216011009', 1234567, (t + 1800) * 1000]])
  console.log('PASS late old fix + duplicate new fix: 2 history rows, latest 20261216010009, lastFix 20261216011009 lat_e6 1234567')

  const at = (t + 2000) * 1000
  const edge = { ...newer, event_id: event(60), utc: utc(t + 2060) }
  const future = { ...edge, event_id: event(61), utc: utc(t + 2061) }
  insert('edge', edge, at)
  insert('edge', { ...edge, event_id: event(59), lat_e6: 1230000 }, at + 1)
  insert('edge', future, at)
  insert('edge', future, at + 120000, 'location_duplicate')
  insert('edge', { v: 1, type: 'location', event_id: event(62), status: 'no_fix', reason: 'timeout' }, at + 121000)
  assert.deepEqual(history('edge').map(r => [r.event_id, r.eligible]),
    [[event(62), false], [event(61), false], [event(59), true], [event(60), true]])
  assert.equal(store.latestLocation('edge').lastFix.event_id, event(60))
  assert.equal(store.latestLocation('edge').latest.status, 'no_fix')
  console.log('PASS same-second first final wins, +60 s eligible, +61 s history only after retry, no_fix leaves map intact')

  const boot = create(t + 1300, WAIT, BOOT)
  const delayed = dispatch(request(boot, RESERVE))
  assert.equal(exchange(boot, CANCEL), 463)
  assert.throws(() => accept(delayed), /STALE/)
  assert.equal(exchange(boot, CANCEL), 463)
  assert.equal(exchange(boot, RESERVE), 463)
  assert.equal(job(boot).state, CANCELLED)
  assert.throws(() => exchange(boot, CONFIRM), /NO_GRANT/)
  assert.throws(() => start(boot, t + 1400), /NO_START/)
  const early = create(t + 1400, WAIT)
  const oldRequest = request(early, RESERVE)
  dispatch(request(early, CANCEL)) // cancellation arrives first, its acknowledgement is lost
  assert.equal(dispatch(oldRequest).reply[3], CANCELLED)
  reboot(); connect('D2')
  assert.equal(exchange(early, QUERY), 0)
  assert.equal(exchange(early, RESERVE), 0)
  assert.equal(job(early).state, CANCELLED)
  const remote = create(t + 1500, WAIT, REMOTE, 105)
  assert.throws(() => create(t + 1500, WAIT, REMOTE, 105), /UNIQUE/)
  assert.equal(exchange(remote, RESERVE), 464)
  assert.equal(exchange(remote, CONFIRM), 464)
  assert.equal(event(job(remote).n), '000001d0-1') // L status.task_id must expose n, not the card counter
  start(remote, t + 1501)
  reboot(); connect('E')
  assert.equal(exchange(remote, QUERY), 464)
  assert.equal(job(remote).phase, 'interrupted')
  assert.throws(() => start(remote, t + 1502), /NO_START/)
  assert.equal(starts, 3)
  console.log('PASS cancel before/after reservation, no recycle, late reply blocked, remote #105 interrupted once, never restarted')

  const clone = request(immediate, QUERY)
  assert.equal(dispatch(clone).reply.readUInt32LE(12), 462) // identical copy is indistinguishable
  clone.b[41] ^= 1
  assert.throws(() => dispatch(clone), /IDENTITY_CONFLICT/)
  clone.b[5] ^= 1
  assert.throws(() => dispatch(clone), /REVIEW/)
  const current = card.serialize()
  card.deserialize(preStart)
  assert.throws(() => reboot(), /REVIEW/)
  card.deserialize(current)
  assert.equal(job(waiting).phase, 'complete')
  connect('F')
  const old = ledger.serialize()
  commit(ledger, () => ledger.exec('UPDATE stations SET paused=1'))
  assert.throws(() => exchange(remote, QUERY), /REVIEW/)
  const paused = ledger.serialize()
  ledger.deserialize(old)
  assert.throws(() => exchange(remote, QUERY), /REVIEW/)
  ledger.deserialize(paused)
  witness.delete(ledger)
  assert.throws(() => exchange(remote, QUERY), /REVIEW/)
  seal(ledger) // fixture reset for the separate exhaustion case
  commit(ledger, () => ledger.exec(`UPDATE stations SET paused=0,next=${MAX}`))
  const last = create(t + 1600, WAIT), extra = create(t + 1700, WAIT)
  assert.equal(exchange(last, RESERVE), MAX)
  assert.throws(() => exchange(extra, RESERVE), /EXHAUSTED/)
  assert.equal(exchange(last, QUERY), MAX)
  commit(card, () => card.exec(`UPDATE counter SET next=${MAX}`))
  assert.throws(() => create(t + 1800, WAIT), /LOCAL_EXHAUSTED/)
  assert.throws(() => create(t + 1800, 'photo'), /LOCAL_EXHAUSTED/)
  console.log('PASS divergent clone, epoch change, old TF/ledger, absent witness, separate uint32 bounds')
  console.log('LIMIT identical clone is indistinguishable; simulated witness and negotiated G/g are not deployed')
} finally { store.close(); card.close(); ledger.close() }

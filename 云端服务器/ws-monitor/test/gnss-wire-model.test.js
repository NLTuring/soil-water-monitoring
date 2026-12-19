import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { hash, randomBytes } from 'node:crypto'
import { open, seal, parseStatus } from '../lib/a3-codec.js'
import { Store } from '../lib/store.js'
import { device, key, options, statusBody } from '../tools/r2-fixture.mjs'
import { grantRequest, offer, matchExtension, reasons, WireLab } from '../tools/gnss-wire-model.mjs'
import { capture, epoch, now, wireVectors } from '../tools/gnss-wire-vectors.mjs'
import { checkLedger, ledgerSnapshot, restoreLedger } from '../tools/gnss-ledger-recovery.mjs'
import { op, state } from '../tools/gnss-permit-model.mjs'

const max = 0xffffffff
const original = { epoch, requested: now, local: 457 }
const remote = { ...original, local: 459, cmd: 105 }
const order = { op: 'L', request: 'remote-L', ttl_s: 30 }
const immediate = { ...original, requested: capture, captured: capture, digest: Buffer.alloc(32, 2) }
function fixture (t, rules = {}, cursor = 461) {
  const policy = { migrated: true, peer: true, caps: 3, immediate: false, ...rules }
  let clock = now, db = new Store(':memory:').db, seq, salt, owner, challenge, c, at = now * 1000
  t.after(() => { if (db.isOpen) db.close() })
  const start = () => {
    c = new WireLab(db, { ...options, now: () => at, clock: () => clock }, () => policy)
  }
  start(); c.permits.provision(device, epoch, cursor, [456, 457, 458, 459, 460])
  function send (plain) {
    const frame = seal(device, key, salt, ++seq, plain, true)
    const wire = c.receive(device, frame, owner)
    const answer = open(device, key, wire, salt)
    return { seq, frame, wire, plain: answer.plain, dn: answer.seq }
  }
  const report = (patch = {}) => send(statusBody({ state_epoch: epoch, utc: Math.floor(at / 1000), last_command_id: 104, challenge, ...patch }))
  function handshake (patch) {
    owner = {}; c.connect(device, owner)
    seq = 0; salt = randomBytes(16); challenge = null
    challenge = report(patch).plain.toString('hex', 2, 18)
    assert.equal(report(patch).plain[0], 75)
  }
  function negotiate (caps = 3, deliver = true) {
    const sent = offer(epoch, caps), v = send(sent)
    if (deliver) c.observeSelection(device, v.wire)
    return { ...v, ...matchExtension(sent, v.seq, v.plain) }
  }
  function grant (verb, fields = original) {
    const request = grantRequest(verb, fields), response = send(request)
    return { ...response, request, result: matchExtension(request, response.seq, response.plain) }
  }
  function next () {
    const frame = c.next(device)
    return frame && open(device, key, frame, salt).plain
  }
  function ready () {
    const q = next()
    assert.equal(q[0], 81)
    report({ command_id: q.readUInt32LE(1), code: 12 })
    assert.equal(c.state(device).action_ready, true)
  }
  function issue () {
    const job = c.issue(device, order, 'fixture')
    assert.equal(job.command_id, 105); assert.equal(job.expiry, now + 30)
    const l = next(); assert.equal(l[0], 76); assert.equal(l.readUInt32LE(5), job.command_id)
    return job
  }
  function restore () {
    const { image, witness } = ledgerSnapshot(db)
    const copy = restoreLedger(image, witness)
    db.close(); db = copy; start()
    assert.equal(c.session(device), undefined); assert.equal(c.suite(device), undefined)
    assert.equal(c.state(device).action_ready, false)
  }
  return { get c () { return c }, get db () { return db }, get salt () { return salt }, get owner () { return owner },
    send, report, handshake, negotiate, grant, ready, issue, next, restore, policy,
    receive: frame => c.receive(device, frame, owner), setClock: value => { clock = value },
    advance: ms => { at += ms; clock = Math.floor(at / 1000) },
    sends: () => c.one("SELECT count(*) n FROM r2_audit WHERE event='sent'").n }
}

test('independent V/v/G/g/e and 25 interleaved frames match the published byte and sequence trace', () => {
  const { frames, salt } = wireVectors()
  const expected = [
    [4, '56010103' + epoch, 78], [5, '76010103' + epoch + '03000000', 62],
    [10, '4701010101' + epoch + 'c8010000000000000000000090e2216b90e2216b01a36985af1ca4119288aa7c38e3b92ed54794b89955fb81fdcf8a3bb684ec39', 149],
    [11, '67010101c801000000000000ce01000006000000', 57], [15, '65010407c801000000000000ce01000008000000', 57]
  ]
  for (const [index, hex, size] of expected) {
    assert.equal(frames[index].plain_hex, hex); assert.equal(frames[index].bytes, size)
    assert.throws(() => parseStatus(Buffer.from(hex, 'hex')))
  }
  assert.equal(frames.map(r => r.op + '#' + r.seq).join(' '),
    'S#1 B#1 S#2 K#2 V#3 v#3 G#4 g#4 G#5 g#5 G#6 g#6 G#7 g#7 G#8 e#8 Q#9 S#9 K#10 G#10 g#11 C#12 L#13 1#14 4#15')
  const counters = { up: 0, down: 0 }
  for (const frame of frames) {
    const up = frame.direction === 'up', actual = open(device, key, frame.wire, up ? null : Buffer.from(salt, 'hex'))
    assert.equal(actual.seq, ++counters[frame.direction]); assert.equal(actual.plain.toString('hex'), frame.plain_hex)
    assert.ok(frame.bytes <= (up ? 320 : 63))
  }
})

test('legacy, old peer after cutover, no review, wrong epoch and unsupported suite are not negotiated', t => {
  for (const policy of [{ migrated: false }, { peer: false }, { caps: 2 }]) {
    const x = fixture(t, policy); x.handshake()
    assert.throws(() => x.negotiate(), /NO_SUITE/)
    x.ready(); x.c.issue(device, order, 'fixture')
    if (policy.migrated === false) assert.equal(x.next()[0], 76)
    else { assert.throws(x.next, /L_NOT_NEGOTIATED/); assert.equal(x.sends(), 0) }
  }
  const x = fixture(t); x.handshake()
  for (const idx of [1, 2, 3, 4]) {
    const body = offer(epoch, 3); body[idx] ^= 128
    assert.throws(() => x.send(body), /OFFER|NO_SUITE/)
  }
  x.db.exec('UPDATE station SET reviewed=0'); assert.throws(() => x.negotiate(), /NO_SUITE/)
  assert.equal(x.c.suite(device), undefined)
  assert.throws(() => statusBody({ caps: 64 }))
  assert.throws(() => grantRequest(op.reserve, { ...original, local: max }), /G_IDENTITY/)
  assert.throws(() => grantRequest(op.reserve, { ...immediate, source: 2 }), /G_OBSERVATION/)
})

test('lost v cannot open a new L, new V matched after Q proof, negotiation does not authorize immediate capture', t => {
  const x = fixture(t); x.handshake()
  const lost = x.negotiate(3, false)
  assert.equal(x.receive(lost.frame), lost.wire)
  assert.throws(() => x.grant(op.reserve), /NO_SUITE/)
  x.ready(); x.c.issue(device, order, 'fixture')
  assert.throws(x.next, /L_NOT_NEGOTIATED/)
  assert.equal(x.sends(), 0); assert.equal(x.c.pending(device).sent_at, null)
  assert.throws(() => x.c.observeSelection(device, lost.wire), /UNMATCHED_V/)
  x.negotiate()
  assert.throws(() => x.grant(op.reserve, immediate), /NO_IMMEDIATE/)
  assert.equal(x.next()[0], 76); assert.equal(x.sends(), 1)
  const y = fixture(t, { caps: 1, immediate: true }); y.handshake()
  assert.equal(y.negotiate().caps, 1)
  assert.throws(() => y.grant(op.reserve, immediate), /NO_IMMEDIATE/)
  assert.equal(y.grant(op.reserve).result.status, state.reserved)
})

test('all eleven e reasons come from ledger decisions, echo the original n and preserve grant state', t => {
  const x = fixture(t); x.handshake(); x.negotiate()
  const errors = new Set()
  function expect (name, verb, fields) {
    const r = x.grant(verb, fields)
    assert.deepEqual(r.result, { error: name })
    assert.equal(r.plain[0], 101); assert.equal(r.plain[3], reasons.indexOf(name) + 1)
    assert.equal(r.plain.readUInt32LE(12), fields.n ?? 0)
    assert.equal(r.plain.readUInt32LE(16), r.seq); assert.equal(r.wire.length, 57)
    const before = x.c.session(device); assert.equal(x.receive(r.frame), r.wire)
    assert.deepEqual(x.c.session(device), before)
    errors.add(name); return r
  }
  const first = x.grant(op.reserve); assert.equal(first.result.n, 461)
  const known = { ...original, n: 461 }
  x.handshake(); x.negotiate()
  expect('QUERY_FIRST', op.reserve, known)
  x.grant(op.query, known); x.grant(op.confirm, known)
  const error = expect('TOO_LATE', op.cancel, known)
  for (const index of [0, 1, 2, 3, 4, 8, 12, 16]) {
    const altered = Buffer.from(error.plain); altered[index] ^= 128
    assert.throws(() => matchExtension(error.request, error.seq, altered))
  }
  expect('NUMBER_MISMATCH', op.query, { ...known, n: 460 })
  expect('IDENTITY_CONFLICT', op.query, { ...known, requested: now + 1 })
  expect('NO_SENT_L', op.reserve, remote)
  x.setClock(0); expect('CLOCK', op.query, known); x.setClock(now)
  x.db.exec('UPDATE station SET reviewed=0'); expect('REVIEW', op.query, known); x.db.exec('UPDATE station SET reviewed=1')
  const local = { ...original, local: 458 }
  x.grant(op.reserve, local); x.grant(op.cancel, local)
  expect('NO_GRANT', op.confirm, { ...local, n: 462 })
  x.ready(); x.issue(); x.grant(op.reserve, remote)
  expect('COMMAND_CONFLICT', op.reserve, { ...remote, local: 460 })
  x.advance(30000); expect('EXPIRED', op.confirm, { ...remote, n: 463 })
  x.c.run('UPDATE station SET cursor=?', max + 1)
  expect('EXHAUSTED', op.reserve, { ...original, local: 462 })
  assert.deepEqual([...errors].sort(), [...reasons].sort())
  assert.deepEqual(x.grant(op.query, known).result, { status: state.bound, n: 461 })
  assert.equal(x.c.pending(device).state, 'unknown')
})

test('replay only the current exact exchange, reject stale identities and require new salt at exhaustion', t => {
  const x = fixture(t); x.handshake(); const v = x.negotiate()
  const first = x.grant(op.reserve), link = x.c.session(device)
  assert.equal(x.receive(first.frame), first.wire)
  assert.deepEqual(x.c.session(device), link)
  assert.throws(() => x.receive(v.frame), /SEQUENCE/)
  assert.throws(() => x.c.receive(device, first.frame, {}), /DISCONNECTED/)
  x.report(); assert.throws(() => x.receive(first.frame), /SEQUENCE/)
  x.handshake(); assert.throws(() => x.receive(first.frame), /NO_SESSION/)
  assert.throws(() => x.grant(op.query), /NO_SUITE/)
  const response = x.negotiate()
  for (const index of [0, 1, 2, 3, 4, 20]) {
    const changed = Buffer.from(response.plain); changed[index] ^= 128
    assert.throws(() => matchExtension(offer(epoch, 3), response.seq, changed))
  }
  const bad = grantRequest(op.query, original); bad[2] = 0
  assert.throws(() => x.send(bad), /G_FORMAT/)
  assert.throws(() => x.send(bad.subarray(0, 70)), /G_FORMAT/)
  x.c.run('UPDATE r2_session SET dn=? WHERE phase=?', max, 'active')
  assert.throws(() => x.grant(op.query), /SEQUENCE/)
  x.handshake(); x.negotiate(); x.c.run('UPDATE r2_session SET up=? WHERE phase=?', max, 'active')
  assert.throws(() => x.grant(op.query), /SEQUENCE/)
  x.handshake(); x.negotiate(); assert.equal(x.grant(op.query).result.n, 461)
})

test('failed response-cache write rolls back the grant, seen flag, allocation cursor and both counters', t => {
  const x = fixture(t); x.handshake(); x.negotiate()
  const originalSession = x.c.session(device)
  x.db.exec("CREATE TRIGGER reject_reply BEFORE UPDATE OF reply ON r2_session BEGIN SELECT RAISE(ABORT,'cache failure'); END")
  assert.throws(() => x.grant(op.reserve), /cache failure/)
  assert.deepEqual(x.c.session(device), originalSession)
  for (const table of ['seen_grant', 'grants']) assert.equal(x.c.one(`SELECT count(*) n FROM ${table}`).n, 0)
  assert.equal(x.c.one('SELECT cursor FROM station').cursor, 461)
  x.db.exec('DROP TRIGGER reject_reply')
  assert.equal(x.grant(op.reserve).result.n, 461)
})

function sentRemote (t) {
  const x = fixture(t, {}, 464)
  x.handshake(); x.negotiate(); x.ready(); x.issue()
  x.advance(10000); assert.equal(x.next().toString('hex'), '5169000000')
  x.report({ command_id: 105, code: 12 })
  assert.deepEqual(x.grant(op.reserve, remote).result, { status: state.reserved, n: 464 })
  assert.deepEqual(x.grant(op.confirm, { ...remote, n: 464 }).result, { status: state.bound, n: 464 })
  return x
}

const bound = { ...remote, n: 464 }
const terminal = { command_id: 105, last_command_id: 105, command_op: 'L', task_id: 464, code: 7, reason: 10 }
function verifyRelease (x, result) {
  const k = x.report(result).plain
  assert.equal(k[0], 75); assert.equal(k.readUInt32LE(9), 105)
  assert.equal(x.c.pending(device).awaiting_confirmation, true)
  assert.equal(x.c.pending(device).state, result.code === 9 ? 'expired' : 'interrupted')
  assert.throws(() => x.c.issue(device, { op: '1', request: 'no-repeat' }, 'fixture'), /DEVICE_BUSY/)
  x.advance(799); assert.equal(x.next(), null); x.advance(1)
  assert.equal(x.next().toString('hex'), '5100000000')
  x.report({ last_command_id: 105 }); assert.equal(x.c.pending(device), null)
  assert.equal(x.sends(), 1)
}

test('trusted integrated checkpoint restores one unresolved L, requires new handshake, negotiation and original query', t => {
  const x = sentRemote(t), old = x.grant(op.query, bound)
  x.restore(); x.handshake()
  assert.equal(x.c.pending(device).state, 'unknown')
  assert.equal(x.next().toString('hex'), '5169000000')
  assert.throws(() => x.receive(old.frame), /NO_SESSION/)
  assert.throws(() => x.grant(op.query, bound), /NO_SUITE/)
  x.negotiate(); assert.equal(x.c.state(device).action_ready, false)
  assert.deepEqual(x.grant(op.confirm, bound).result, { error: 'QUERY_FIRST' })
  assert.deepEqual(x.grant(op.query, bound).result, { status: state.bound, n: 464 })
  assert.equal(x.c.pending(device).state, 'unknown')
  assert.throws(() => x.report({ ...terminal, task_id: 459 }), /L_MISMATCH/)
  assert.throws(() => x.report({ ...terminal, code: 9 }), /L_MISMATCH/)
  verifyRelease(x, terminal)
  assert.equal(x.c.get(device, order.request).event_id, '000001d0-1')
  assert.equal(x.c.get(device, order.request).gnss_status, null)
  checkLedger(x.db)
})

// Independent one-use model. The card image and the server's DB are never
// restored together. The observed hardware counter cannot influence recovery.
function admission (t) {
  const card = new DatabaseSync(':memory:')
  t.after(() => card.close())
  card.exec(`CREATE TABLE job (cmd INTEGER PRIMARY KEY, local INTEGER, n INTEGER, expiry INTEGER, phase TEXT, intent INTEGER, high INTEGER);
    INSERT INTO job VALUES (105,459,464,${now + 30},'bound',0,104)`)
  const read = () => card.prepare('SELECT * FROM job').get()
  const expiry = (now + 30) * 1000
  let calls = 0, accepted = 0
  function attempt (before, after, cut) {
    const job = read()
    if (job.phase !== 'bound' || job.intent || !Number.isSafeInteger(before)) return
    if (before >= expiry) {
      card.exec("UPDATE job SET phase='expired', high=cmd")
      return
    }
    card.exec("BEGIN IMMEDIATE; UPDATE job SET phase='intent',intent=1,high=cmd")
    if (cut === 'rollback') { card.exec('ROLLBACK'); return }
    card.exec('COMMIT')
    if (cut === 'readback') return
    const saved = read()
    if (!saved.intent || saved.n !== job.n || !Number.isSafeInteger(after) || after < before || after >= expiry) return
    if (cut === 'before-call') return
    accepted++; calls++
    if (cut === 'complete') card.exec("UPDATE job SET phase='complete'")
  }
  function recover () {
    const image = card.serialize()
    card.deserialize(image)
    card.exec("UPDATE job SET phase='interrupted' WHERE phase='intent' AND intent=1")
    return read()
  }
  return { read, attempt, recover, expiry, counts: () => [calls, accepted] }
}

for (const [scenario, delay, cut, expected] of [
  ['readback at deadline', 0, '', 0], ['readback after deadline', 1, '', 0],
  ['clock moved back', -20, '', 0], ['lost readback', -1, 'readback', 0],
  ['power loss before invocation', -1, 'before-call', 0], ['power loss after invocation', -1, 'after-call', 1]
]) {
  test(`L spent intent: ${scenario} resolves to interrupted with original n, no retry`, t => {
    const x = sentRemote(t), a = admission(t)
    a.attempt(a.expiry - 10, a.expiry + delay, cut)
    assert.equal(a.read().intent, 1); assert.deepEqual(a.counts(), [expected, expected])
    x.advance(20001)
    assert.equal(x.c.pending(device).state, 'unknown')
    assert.equal(x.c.pending(device).event_id, null)
    assert.deepEqual(x.grant(op.query, bound).result, { status: state.bound, n: 464 })
    const recovered = a.recover()
    assert.deepEqual([recovered.phase, recovered.n, recovered.high], ['interrupted', 464, 105])
    a.attempt(a.expiry - 1, a.expiry - 1)
    assert.deepEqual(a.counts(), [expected, expected])
    assert.equal(a.recover().phase, 'interrupted')
    verifyRelease(x, terminal)
    assert.equal(x.c.get(device, order.request).task_id, 464)
  })
}

test('bound without intent, clean rollback and original cutoff permit only proven EXPIRED with task_id=0', t => {
  const x = sentRemote(t), a = admission(t)
  a.attempt(a.expiry - 10, a.expiry - 1, 'rollback')
  assert.deepEqual([a.recover().phase, a.read().high], ['bound', 104])
  x.advance(20000); x.restore(); x.handshake(); x.negotiate()
  assert.equal(x.grant(op.query, bound).result.status, state.bound)
  assert.equal(x.c.pending(device).state, 'unknown')
  assert.throws(() => x.report({ command_id: 105, command_op: 'L', code: 4 }), /L_MISMATCH/)
  a.attempt(a.expiry, a.expiry)
  assert.deepEqual([a.recover().phase, a.read().intent, a.read().high], ['expired', 0, 105])
  verifyRelease(x, { ...terminal, task_id: 0, code: 9, reason: 0 })
  assert.equal(x.c.get(device, order.request).event_id, null)
  assert.equal(x.grant(op.query, bound).result.n, 464)
  assert.deepEqual(a.counts(), [0, 0])
})

test('bound without intent within TTL allows exactly one start after original query, completion survives expiry', t => {
  const x = sentRemote(t), a = admission(t)
  x.restore(); x.handshake(); x.negotiate()
  assert.equal(a.recover().phase, 'bound')
  assert.equal(x.grant(op.query, bound).result.n, a.read().n)
  a.attempt(a.expiry - 20, a.expiry - 1, 'complete')
  x.advance(19999); x.report({ ...terminal, reason: 0, code: 1 }); x.advance(120000)
  assert.equal(x.c.pending(device).state, 'accepted')
  assert.equal(a.recover().phase, 'complete')
  a.attempt(a.expiry + 10000, a.expiry + 10000)
  assert.deepEqual(a.counts(), [1, 1])
  const saved = { ...terminal, code: 2, reason: 0, gps_progress: 12 }
  x.report(saved); x.restore(); x.handshake(saved)
  assert.equal(x.c.pending(device).awaiting_confirmation, true)
  x.advance(800); assert.equal(x.next().toString('hex'), '5100000000')
  x.report({ last_command_id: 105 }); assert.equal(x.c.pending(device), null)
  assert.equal(x.c.get(device, order.request).state, 'done'); assert.equal(x.sends(), 1)
})

test('missing or stale independent witness, damaged image, lost numbers, orders, audit or reverted cursor fail review', t => {
  const x = sentRemote(t), prior = ledgerSnapshot(x.db)
  x.grant(op.cancel, { ...original, local: 460 })
  const current = ledgerSnapshot(x.db)
  assert.throws(() => restoreLedger(current.image), /REVIEW/)
  assert.throws(() => restoreLedger(prior.image, current.witness), /REVIEW/)
  const corrupt = Buffer.from(current.image); corrupt[0] ^= 1
  assert.throws(() => restoreLedger(corrupt, current.witness), /REVIEW/)
  for (const change of ["DELETE FROM numbers WHERE n=464", 'DELETE FROM orders', 'UPDATE station SET cursor=464',
    'UPDATE station SET reviewed=0', 'UPDATE orders SET expiry=expiry+1', 'DELETE FROM grants WHERE cmd=105; DELETE FROM orders',
    "DELETE FROM r2_audit WHERE event='sent'", "UPDATE r2_command SET event_id='000001cb-1'", "UPDATE grants SET status=0"]) {
    const db = restoreLedger(current.image, current.witness)
    try {
      db.exec(change)
      const image = db.serialize()
      assert.throws(() => restoreLedger(image, hash('sha256', image)), /REVIEW/, change)
    } finally { db.close() }
  }
  x.restore(); x.handshake(); x.negotiate()
  assert.deepEqual(x.grant(op.query, { ...original, local: 460 }).result, { status: state.cancelled, n: 0 })
  assert.deepEqual(x.grant(op.reserve, { ...original, local: 460 }).result, { status: state.cancelled, n: 0 })
  assert.equal(x.c.pending(device).state, 'unknown')
})

// Device proposal only. The two extra messages are routed inside this test.
// No callback from the receiving device can set the server's consumed flag.
import assert from 'node:assert/strict'
import test from 'node:test'
import { open, seal } from '../Bridge/codec.mjs'
import * as server from '../../../../云端服务器/ws-monitor/lib/a3-codec.js'
import { Store } from '../../../../云端服务器/ws-monitor/lib/store.js'
import { device, key, options, statusBody, bytes } from '../../../../云端服务器/ws-monitor/tools/r2-fixture.mjs'
import { WireLab, grantRequest, matchExtension, offer } from '../../../../云端服务器/ws-monitor/tools/gnss-wire-model.mjs'
import { op, state } from '../../../../云端服务器/ws-monitor/tools/gnss-permit-model.mjs'
import { ledgerSnapshot, restoreLedger } from '../../../../云端服务器/ws-monitor/tools/gnss-ledger-recovery.mjs'

assert.equal(process.permission?.has('net'), false)
assert.equal(process.permission.has('fs.write'), false)
const epoch = '11'.repeat(16), start = 1797383000, max = 0xffffffff
const order = { op: 'L', request: 'lab-selection', ttl_s: 30 }
const original = { epoch, local: 459, cmd: 105, requested: start }
const windowMs = 10000 // provisional, both ends time their own exchanges
let linkNumber = 0
const requireMatch = (condition, reason) => { if (!condition) throw new Error(reason) }

// Track the exact v downlink in the same in-memory transaction as WireLab's
// suite insertion. Later Q/K traffic is allowed to replace its reply cache.
class ConfirmationLab extends WireLab {
  constructor (db, opts, policy) {
    super(db, opts, policy)
    db.function('selection_ms', () => this.now())
    db.exec(`CREATE TEMP TABLE selection(device TEXT, salt TEXT, offer_up INTEGER, selection_dn INTEGER,
        issued INTEGER, PRIMARY KEY(device,salt));
      CREATE TEMP TRIGGER remember_selection AFTER INSERT ON suite BEGIN
        INSERT INTO selection SELECT NEW.device, NEW.salt, NEW.offer_seq, dn+1, selection_ms()
          FROM r2_session WHERE device=NEW.device AND salt=NEW.salt AND phase='active';
      END`)
  }
  observeSelection () { throw new Error('NO_TEST_CALLBACK') }
  // A station enrolled in this experiment must never silently fall through
  // to rc1 L after a policy change. A new session is needed to select again.
  guard (id) {
    const p = this.policy(id), row = this.suite(id)
    requireMatch(p?.migrated && p.peer && [1, 3].includes(p.caps) && row?.consumed &&
      (p.caps & row.capabilities) === row.capabilities, 'L_NOT_NEGOTIATED')
  }
  encode (link, plain) {
    if (plain.op === 'L') this.guard(link.device)
    return super.encode(link, plain)
  }
  receive (id, frame, owner) {
    requireMatch(this.connections.get(id) === owner, 'DISCONNECTED')
    const { plain, salt, seq } = server.open(id, this.keyFor(id), frame)
    if (plain[0] === 71) this.guard(id)
    if (plain[0] !== 86 || plain.length === 20) {
      // A second application offer must use a fresh salt. Identical last-frame
      // replays still use the unmodified WireLab cache.
      if (plain[0] === 86 && this.suite(id)) requireMatch(this.session(id).last_frame === frame, 'REKEY')
      return super.receive(id, frame, owner)
    }
    return this.tx(() => {
      const s = this.session(id), hex = salt.toString('hex'), suite = this.suite(id), policy = this.policy(id)
      const enrolled = this.one('SELECT * FROM station WHERE id=?', id)
      const ref = this.one('SELECT * FROM selection WHERE device=? AND salt=?', id, hex)
      requireMatch(s?.salt === hex && this.state(id)?.handshake_verified && s.phase === 'active' &&
        suite && ref && policy.migrated && policy.peer && enrolled?.reviewed && enrolled.epoch === s.epoch &&
        (policy.caps & suite.capabilities) === suite.capabilities, 'NO_SELECTION')
      if (seq === s.up) {
        requireMatch(s.last_frame === frame && s.reply, 'SEQUENCE_REUSE')
        return s.reply
      }
      requireMatch(seq > s.up && seq > ref.offer_up && s.dn < max, 'SEQUENCE')
      requireMatch(this.now() >= ref.issued && this.now() - ref.issued < windowMs, 'REKEY')
      requireMatch(plain.length === 28 && plain[1] === 1 && plain[2] === 1 && plain[3] === suite.capabilities &&
        plain.toString('hex', 4, 20) === s.epoch && plain.readUInt32LE(20) === ref.offer_up &&
        plain.readUInt32LE(24) === ref.selection_dn && suite.offer_seq === ref.offer_up, 'WRONG_SELECTION')
      // v acknowledges this confirmation's UP sequence. No third confirmation.
      const receipt = Buffer.from(plain.subarray(0, 24))
      receipt[0] = 118; receipt.writeUInt32LE(seq, 20)
      const wire = server.seal(id, this.keyFor(id), salt, s.dn + 1, receipt)
      this.run('UPDATE suite SET consumed=1 WHERE device=? AND salt=?', id, hex)
      if (!suite.consumed) this.audit(id, 'device', null, 'selection_confirmed')
      this.run('UPDATE r2_session SET up=?,dn=?,last_frame=?,reply=? WHERE device=? AND salt=?',
        seq, s.dn + 1, frame, wire, id, hex)
      return wire
    })
  }
}

function rig (t, caps = 3) {
  let at = start * 1000, db = new Store(':memory:').db, c, owner, salt, up, dn, challenge, ready
  let pending, installed, awaiting, confirmed, boot = 1
  const policy = { migrated: true, peer: true, caps, immediate: false }
  const setup = () => { c = new ConfirmationLab(db, { ...options, now: () => at }, () => policy) }
  setup(); c.permits.provision(device, epoch, 464)
  t.after(() => db.close())
  function transmit (b) { return seal(device, key, salt, ++up, b, true) }
  function route (wire) { return c.receive(device, wire, owner) }
  function deliver (wire) {
    const m = open(device, key, wire, salt)
    requireMatch(m.seq > dn, 'STALE_DOWN')
    dn = m.seq
    return m.plain
  }
  function report (patch = {}) {
    const body = statusBody({ state_epoch: epoch, boot_id: boot, last_command_id: 104, challenge,
      utc: Math.floor(at / 1000), ...patch })
    const response = deliver(route(transmit(body)))
    if (challenge) {
      assert.equal(response[0], 75); assert.equal(response.readUInt32LE(1), up)
      assert.equal(response.readUInt32LE(9), patch.command_id ?? 0)
    }
    return response
  }
  function connect () {
    owner = {}; salt = bytes(++linkNumber); up = dn = 0; challenge = null
    ready = confirmed = false; pending = installed = awaiting = null
    c.connect(device, owner)
    challenge = report().toString('hex', 2, 18); report(); ready = true
  }
  function propose (mask = 3) {
    requireMatch(ready && !installed && !pending, 'REKEY')
    const body = offer(epoch, mask), frame = transmit(body)
    pending = { seq: up, started: at, mask, frame }
    return route(frame)
  }
  function consume (wire) {
    const b = deliver(wire)
    requireMatch(pending && at >= pending.started && at - pending.started < windowMs && b.length === 24 &&
      b[0] === 118 && b[1] === 1 && b[2] === 1 && [1, 3].includes(b[3]) && !(b[3] & ~pending.mask) &&
      b.toString('hex', 4, 20) === epoch && b.readUInt32LE(20) === pending.seq, 'UNMATCHED_V')
    // Only the device installs the selection, before sending any evidence.
    installed = { body: b, dn, started: pending.started }; pending = null
  }
  function proof (change) {
    requireMatch(ready && installed && at >= installed.started && at - installed.started < windowMs, 'NO_V')
    const b = Buffer.alloc(28); b.set(installed.body); b[0] = 86; b.writeUInt32LE(installed.dn, 24)
    change?.(b)
    const frame = transmit(b); awaiting = up
    assert.equal(frame.length, 89)
    return frame
  }
  function accept (wire) {
    const b = deliver(wire)
    requireMatch(installed && awaiting && at >= installed.started && at - installed.started < windowMs &&
      b.length === 24 && b.subarray(0, 20).equals(installed.body.subarray(0, 20)) &&
      b.readUInt32LE(20) === awaiting, 'UNMATCHED_ACK')
    awaiting = null; confirmed = true
  }
  function negotiate () { consume(propose()); accept(route(proof())) }
  function query (id = max) {
    const b = deliver(c.next(device));assert.equal(b[0], 81);assert.equal(b.readUInt32LE(1), id)
    report({ command_id: id, code: 12 })
  }
  function issue () { return c.issue(device, order, 'fixture') }
  function action () {
    const b = deliver(c.next(device))
    // No ACK-of-ACK gate: a valid L can arrive even when the returning v was lost.
    assert(installed && ready && b[0] === 76 && b.readUInt32LE(5) === 105)
    return b.readUInt32LE(1)
  }
  function grant (verb, n = 0) {
    requireMatch(confirmed, 'WAIT_CONFIRMATION')
    const b = grantRequest(verb, { ...original, n })
    return matchExtension(b, up + 1, deliver(route(transmit(b))))
  }
  function restore () {
    const { image, witness } = ledgerSnapshot(db), copy = restoreLedger(image, witness)
    db.close(); db = copy; setup(); ++boot; connect()
  }
  connect()
  return { propose, consume, proof, accept, negotiate, route, query, issue, action, grant, connect, report, restore,
    transmit, policy, get c () { return c }, get owner () { return owner }, get salt () { return salt },
    get selected () { return installed?.body[3] }, get consumed () { return !!c.suite(device)?.consumed },
    get sent () { return c.one("SELECT count(*) n FROM r2_audit WHERE event='sent'").n },
    get confirmed () { return confirmed }, next: () => c.next(device), advance: ms => { at += ms } }
}

test('old peer can prove K by Q, but no V proof means no migrated L', t => {
  const x = rig(t); x.query(); assert(x.c.state(device).action_ready); x.issue()
  assert.throws(x.next, /L_NOT_NEGOTIATED/);assert.equal(x.sent, 0)
  assert.equal(x.c.pending(device).sent_at, null);assert(!x.consumed)
})
test('lost v then ordinary Q, stale v cannot install a selection, TTL never extends', t => {
  const x = rig(t); const late = x.propose(); x.query(); x.issue()
  assert.throws(x.proof, /NO_V/);assert.throws(() => x.consume(late), /STALE_DOWN/)
  assert.throws(x.next, /L_NOT_NEGOTIATED/);assert.equal(x.sent, 0)
  x.advance(30000); assert.equal(x.next(), null);assert.equal(x.c.get(device, order.request).state, 'expired')
})
test('10 s exclusive at each end, fresh salt required, queued expiry unchanged', t => {
  const x = rig(t), v = x.propose(); x.advance(10000);assert.throws(() => x.consume(v), /UNMATCHED_V/)
  x.connect();x.consume(x.propose());const proof = x.proof();x.advance(10000)
  assert.throws(() => x.route(proof), /REKEY/);assert(!x.consumed)
  x.connect();x.query(); const { expiry } = x.issue();x.consume(x.propose());x.advance(9999)
  x.accept(x.route(x.proof()));assert.equal(x.action(), expiry);assert.equal(x.sent, 1)
})
test('receipt lost, proof repeats from cache, later application retry has fresh seq, one L', t => {
  const x = rig(t, 1);x.consume(x.propose());assert.equal(x.selected, 1)
  const dropped = x.proof();assert(!x.consumed);assert.throws(() => x.grant(op.reserve), /WAIT_CONFIRMATION/)
  x.query();x.issue();assert.throws(x.next, /L_NOT_NEGOTIATED/);assert.equal(x.sent, 0)
  assert.throws(() => x.route(dropped), /SEQUENCE/)
  const f = x.proof(), receipt = x.route(f);assert.equal(x.route(f), receipt)
  assert(x.consumed && !x.confirmed);assert.equal(x.action(), start + 30)
  const again = x.proof();assert.notEqual(again, f);x.accept(x.route(again))
  assert.equal(x.c.one("SELECT count(*) n FROM r2_audit WHERE event='selection_confirmed'").n, 1)
  assert.equal(x.sent, 1);assert.equal(x.next(), null)
})
test('selected evidence survives interleaved Q, exact offer and v sequence, 28/89 B', t => {
  const x = rig(t);x.consume(x.propose());x.query();assert(!x.consumed)
  const wire = x.proof(), p = open(device,key,wire).plain
  assert.equal(p.toString('hex'), '56010103' + epoch + '0300000003000000')
  const receipt = x.route(wire);assert.equal(receipt.length, 62);x.accept(receipt)
  assert.equal(open(device,key,receipt,x.salt).plain.readUInt32LE(20),5)
  x.issue();x.action();assert.equal(x.sent, 1)
  console.log('VECTOR proof', p.toString('hex'), '28/89 receipt', open(device,key,receipt,x.salt).plain.toString('hex'), '24/62')
})
test('v consumed without Q cannot send L; malformed proofs never commit', t => {
  const x = rig(t);x.consume(x.propose())
  for (const offset of [1,2,3,4,19,20,24,27]) {
    const frame = x.proof(b => { b[offset] ^= 1 })
    assert.throws(() => x.route(frame), /WRONG_SELECTION/);assert(!x.consumed)
  }
  x.accept(x.route(x.proof()));x.issue();assert(!x.c.state(device).action_ready);x.query();x.action();assert.equal(x.sent,1)
})
test('proof cache failure rolls back consumed, audit, both sequence counters and reply', t => {
  const x=rig(t);x.consume(x.propose());const f=x.proof(), before=x.c.session(device)
  x.c.db.exec("CREATE TEMP TRIGGER offline BEFORE UPDATE OF reply ON r2_session BEGIN SELECT raise(ABORT,'cache unavailable'); END")
  assert.throws(() => x.route(f),/cache unavailable/);assert(!x.consumed);assert.deepEqual(x.c.session(device),before)
  assert.equal(x.c.one("SELECT count(*) n FROM r2_audit WHERE event='selection_confirmed'").n, 0)
  x.c.db.exec('DROP TRIGGER offline');x.accept(x.route(f));assert(x.consumed)
})
test('owner replacement, old salt, policy change, stale receipt and re-offer fail closed', t => {
  const x=rig(t);x.consume(x.propose());const old=x.proof(), owner=x.owner
  x.connect();assert.throws(() => x.c.receive(device,old,owner),/DISCONNECTED/)
  x.consume(x.propose());assert.throws(() => x.route(old),/NO_SELECTION/)
  x.policy.peer=false;assert.throws(() => x.route(x.proof()),/NO_SELECTION/);assert(!x.consumed)
  x.policy.peer=true;x.connect();x.consume(x.propose());const delayed=x.route(x.proof())
  const current=x.proof();assert.throws(() => x.accept(delayed), /UNMATCHED_ACK/);x.accept(x.route(current))
  assert.throws(() => x.route(x.transmit(offer(epoch,3))), /REKEY/)
})
test('restored UNKNOWN checks old L and bound grant before Q readiness, no second L', t => {
  const x=rig(t);x.negotiate();x.query();x.issue();x.action();x.advance(10000);x.query(105)
  assert.deepEqual(x.grant(op.reserve),{status:state.reserved,n:464})
  assert.deepEqual(x.grant(op.confirm,464),{status:state.bound,n:464})
  x.restore();assert(!x.consumed);assert.equal(x.c.pending(device).state,'unknown');x.query(105)
  assert.throws(() => x.grant(op.query,464), /WAIT_CONFIRMATION/)
  x.negotiate();assert(!x.c.state(device).action_ready)
  assert.deepEqual(x.grant(op.query,464),{status:state.bound,n:464});assert.equal(x.sent,1)
  assert.equal(x.c.pending(device).state,'unknown')
  x.report({ command_id:105,command_op:'L',code:7,reason:10,task_id:464,last_command_id:105 })
  x.advance(799);assert.equal(x.next(),null);x.advance(1)
  const idle=open(device,key,x.next(),x.salt).plain;assert.equal(idle.toString('hex'),'5100000000')
  x.report({last_command_id:105});assert.equal(x.c.pending(device),null);assert.equal(x.sent,1)
})

test('direct G before proof, including a Q-ready session, cannot bypass negotiation', t => {
  const x=rig(t);x.consume(x.propose());x.query()
  const local = grantRequest(op.reserve,{epoch,local:457,requested:start})
  assert.throws(() => x.route(x.transmit(local)), /L_NOT_NEGOTIATED/)
  assert.equal(x.c.one('SELECT COUNT(*) AS n FROM grants').n,0)
  x.accept(x.route(x.proof()));assert(x.confirmed)
  const accepted=x.route(x.transmit(local));assert.equal(open(device,key,accepted,x.salt).plain[3],state.reserved)
})
test('late return receipt does not reopen G, fresh exchange and original query recover one L', t => {
  const x=rig(t);x.query();x.issue();x.consume(x.propose());const stale=x.route(x.proof())
  x.advance(10000);assert.throws(() => x.accept(stale),/UNMATCHED_ACK/)
  assert.throws(() => x.grant(op.reserve), /WAIT_CONFIRMATION/)
  x.connect();assert(!x.consumed);x.negotiate();x.query();assert.equal(x.action(),start+30)
  assert.equal(x.sent,1)
})
test('review loss, migration change, peer removal or mask downgrade after proof block first L', t => {
  for (const change of [{peer:false},{migrated:false},{caps:1},{caps:2},null]) {
    const x=rig(t);x.query();x.negotiate();x.issue()
    if (change) Object.assign(x.policy,change)
    else x.c.db.exec('UPDATE station SET reviewed=0')
    assert.throws(x.next,/L_NOT_NEGOTIATED/);assert.equal(x.sent,0)
    assert.equal(x.c.pending(device).sent_at,null)
  }
})
test('invalid proof shape, same seq with changed content, and a retired salt cannot grant twice', t => {
  const x=rig(t);x.consume(x.propose());const good=x.proof(), message=open(device,key,good)
  const ack=x.route(good);x.accept(ack)
  const changed=Buffer.from(message.plain);changed[3]=1
  const reused=seal(device,key,x.salt,message.seq,changed,true)
  assert.throws(() => x.route(reused),/SEQUENCE_REUSE/)
  assert.throws(() => x.route(x.transmit(message.plain.subarray(0,27))),/WRONG_SELECTION/)
  x.connect();assert.throws(() => x.route(good),/NO_SELECTION/);assert(!x.consumed)
})

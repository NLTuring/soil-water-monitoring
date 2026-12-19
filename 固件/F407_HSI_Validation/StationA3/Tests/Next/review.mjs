// Run only through review.py. stdin/stdout are the actual C device's pipes.
// No archived reply, mock grant, service entry point or network transport.
import assert from 'node:assert/strict'
import { hash } from 'node:crypto'
import { createInterface } from 'node:readline'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { device, key, edit } from '../../../../../云端服务器/ws-monitor/tools/r2-fixture.mjs'
import { FileStation, order, start, epoch } from '../../../../../云端服务器/ws-monitor/tools/r2-next-fixture.mjs'
import { open, down, parseStatus } from '../../../../../云端服务器/ws-monitor/lib/a3-codec.js'
import { parseGrantRequest } from '../../../../../云端服务器/ws-monitor/lib/gnss-codec.js'

assert(process.permission && !process.permission.has('net') && !process.permission.has('child'))
assert.equal(device, 'ws_dev_demo')
const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })[Symbol.asyncIterator]()
async function ask (command, expected) {
  process.stdout.write(command + '\n')
  const { value, done } = await lines.next()
  assert(!done, `C host stopped at ${command}`)
  if (expected !== undefined) assert.equal(value, String(expected), command)
  return value
}
const counts = { sent: 1, numbers: 1, reserved: 1, bound: 1, accepted: 0, confirmed: 0, review: 0 }
const results = []

async function run (reason, probe) {
  const code = reason === 'NUMBER_MISMATCH' ? 3 : 8
  const name = `${reason}/${probe}`
  const x = new FileStation()
  const frames = [], steps = []
  const result = () => x.control.get(device, order.request)
  let salt, upSeq, downSeq, original, fingerprint
  async function link (command) {
    salt = Buffer.from(hash('sha256', `${name}/${command}`).slice(0, 32), 'hex')
    await ask(`${command} ${salt.toString('hex')}`, 'OK')
    upSeq = downSeq = 0
    x.attach()
  }
  async function mark (step, expected = {}) {
    const state = JSON.parse(await ask('STATS'))
    for (const [k, v] of Object.entries({ starts: 0, invoked: 0, high: 104, last: 104, unconfirmed: 0,
      local: 459, originalPolicy: 7, requested: start, cmd: 105, expiry: start + 30, L: original,
      ms: x.ms, ...expected })) assert.equal(state[k], v, `${name} / ${step} / ${k}`)
    const { state: command, pending, permit } = result()
    steps.push({ step, frame: frames.length, state, command, pending, permit, counts: x.counts(),
      revision: x.control.ledger.verify(device).revision })
    return state
  }
  function note (wire, direction, op) {
    const { plain, seq, salt: actual } = open(device, key, wire, direction === 'up' ? null : salt)
    assert(actual.equals(salt))
    assert.equal(seq, direction === 'up' ? ++upSeq : ++downSeq)
    assert.equal(String.fromCharCode(plain[0]), op, `${name} #${frames.length + 1}`)
    frames.push({ direction, op, seq, elapsed_ms: x.ms, salt: salt.toString('hex'), plain_hex: plain.toString('hex'), wire })
    return plain
  }
  async function receive (op) {
    const packet = x.sent.shift()
    assert(packet, `${name} expected ${op}, ${x.errors}`)
    const plain = note(packet.wire, 'down', op)
    await ask(`IN ${packet.wire}`, downSeq)
    packet.done()
    assert.deepEqual(x.errors, [])
    return plain
  }
  async function exchange (op, reply) {
    const wire = await ask('NEXT')
    const body = note(wire, 'up', op)
    x.receive(wire)
    const response = await receive(reply)
    if (reply === 'K') {
      const s = parseStatus(body)
      assert(response.equals(down({ op: 'K', ack_up_seq: upSeq, actual_version: s.config.version, command_id: s.command_id })))
    }
    return [body, response]
  }
  async function hello () {
    await exchange('S', 'B')
    await exchange('S', 'K')
    assert(x.control.state(device).handshake_verified)
  }
  async function query (id) {
    assert((await receive('Q')).equals(down({ op: 'Q', command_id: id })))
    const s = parseStatus((await exchange('S', 'K'))[0])
    assert.deepEqual([s.command_id, s.command_op, s.code, s.task_id, s.last_command_id], [id, null, 12, 0, 104])
  }
  async function grant (verb, reply, status) {
    const [body, response] = await exchange('G', reply)
    const request = parseGrantRequest(body)
    fingerprint ??= request.fingerprint
    assert.deepEqual(request, { verb, epoch, local: 459, cmd: 105, n: verb === 1 ? 0 : 464, mode: 0, source: 3, fingerprint })
    assert.equal(body.readUInt32LE(33), start)
    assert.deepEqual([response.length, response[1], response[2], response[3], response.readUInt32LE(4),
      response.readUInt32LE(8), response.readUInt32LE(12), response.readUInt32LE(16)], [20, 1, verb, status, 459, 105, 464, upSeq])
  }
  async function time (ms) {
    await ask(`TIME ${ms}`, 'OK')
    x.tick(ms)
    assert.deepEqual(x.errors, [])
    assert.equal(x.sent.length, 0)
  }
  try {
    await link('SEED')
    await hello()
    await exchange('V', 'v')
    assert.equal(x.issue().command_id, 105)
    x.queue.kick(device)
    await query(0xffffffff)
    await exchange('V', 'v')
    original = (await receive('L')).toString('hex')
    assert.equal(original, down({ op: 'L', command_id: 105, expiry: start + 30 }).toString('hex'))
    await mark('L saved', { n: 0, nextId: 460, phase: 1 })
    await ask('ADMIT', 0)
    const old = join(x.dir, 'before-G.sqlite')
    const tip = x.anchor.read(device)
    if (code === 3) x.db.prepare('VACUUM INTO ?').run(old)
    await grant(1, 'g', 1)
    await mark('reserved', { phase: 2, n: 464, highest_n: 464, max_n: 464, nextId: 460 })
    await grant(3, 'g', 2)
    const known = { phase: 3, n: 464, highest_n: 464, max_n: 464, nextId: 460 }
    await mark('bound before first admission', { ...known, permit_ok: 1, review: 0 })
    assert.deepEqual(x.counts(), counts)
    const binding = x.control.ledger.byCommand(device, epoch, 105)
    assert.deepEqual([binding.n, binding.local, binding.status, binding.generation], [464, 459, 2, 7])
    if (code === 3) {
      // Roll back both temporary cloud copies as in lostMapping. Only the C
      // device retains n. Never edit an actual business or mapping row.
      x.file = old
      x.anchor.tips.set(device, tip)
    } else {
      // Change the cloud policy while the mounted device still has its
      // authenticated generation. The live QUERY/GRANT must receive e/REVIEW.
      x.control.ledger.changePolicy(device, 8, 0)
      x.control.ledger.changePolicy(device, 9, 3)
    }
    x.reopen()
    assert.equal(x.control.ledger.review(device), null)
    await link('BOOT 2')
    await hello()
    await query(105)
    assert.equal(x.control.ledger.review(device), null)
    await exchange('V', 'v')
    await exchange('V', 'v')
    await mark('old command checked', { ...known, checked: 1, installed: 1, permit_ok: 0 })
    await grant(2, 'e', code)
    assert.equal(frames.length, 29)
    assert.equal(frames.at(-1).plain_hex, `6501020${code}cb01000069000000d001000006000000`)
    assert.equal(downSeq, 7)
    assert.equal(x.control.ledger.review(device), reason)
    assert.equal(result().state, 'unknown')
    assert(result().pending)
    const paused = { ...known, review: code, permit_ok: 0, policy: 7 }
    const held = await mark('e persisted / review cold mount', paused)
    console.error('pre-boot', JSON.stringify(frames.map(f => f.op + f.seq)), frames.at(-1).plain_hex, JSON.stringify(held))
    await ask('ADMIT', 0)
    await ask('LOCATE', 0)
    await ask('CANCEL', 0)
    await ask('NEXT', '-')
    if (probe === 'main') {
      for (const op of ['L', '1', '4', 'C']) {
        const job = op === 'C' ? edit : { ...order, op, request: `blocked-${op}` }
        assert.throws(() => x.control.issue(device, job, 'fixture'), { code: 'PERMIT_REVIEW' })
      }
      for (const [ms, command] of [[1, 'BOOT 3'], [29999, 'REKEY'], [30000, null], [31000, 'BOOT 4'], [91000, 'REKEY']]) {
        await time(ms)
        if (command) {
          x.reopen()
          await link(command)
          const mounted = JSON.parse(await ask('STATS'))
          assert.equal(mounted.active, 0)
          assert.equal(mounted.review, code)
          assert.equal(mounted.n, 464)
          assert.equal(mounted.high, 104)
          assert.equal(mounted.starts, 0)
          assert.equal(await ask('NEXT'), '-')
          await ask('ADMIT', 0)
          await ask('LOCATE', 0)
          await ask('CANCEL', 0)
          await ask('POLL', 0)
          assert.equal(await ask('NEXT'), '-')
          await mark(`${command} persisted stop-control`, { ...paused, active: 0, planned: 0, op: 0, tip: held.tip })
        }
        await ask('ADMIT', 0)
        await ask('POLL', 0)
        await ask('NEXT', '-')
        assert(!x.sent.length && !x.errors.length)
        await mark(`${command ?? 'original expiry'} / ${ms}ms`, { ...paused, tip: held.tip, generation: held.generation })
      }
    } else {
      if (probe === 'POLL') await time(25000000) // 16:00 local, default daily photo
      const response = await ask(probe)
      const changed = await mark(`probe ${probe} returned ${response}`)
      console.error('BOUNDARY', name, response, 'mediaReady', held.mediaReady, 'generation', held.generation, '->', changed.generation,
        'nextId', changed.nextId, 'queued', changed.queued, 'source', changed.groupSource, 'config', changed.version, 'uploaded', changed.uploaded)
      await link('BOOT 3')
      await mark('probe remounted', { tip: changed.tip, review: code, nextId: changed.nextId, queued: changed.queued,
        version: changed.version, uploaded: changed.uploaded, groupSource: changed.groupSource })
    }
    assert.deepEqual(x.control.ledger.byCommand(device, epoch, 105), code === 3 ? undefined : binding)
    assert.deepEqual(x.counts(), { ...counts, ...(code === 3 ? { numbers: 0, reserved: 0, bound: 0 } : {}), review: 1 })
    assert.deepEqual(frames.filter(f => f.op === 'G').map(f => f.plain_hex.slice(4, 6)), ['01', '03', '02'])
    assert.equal(frames.filter(f => f.op === 'L').length, 1)
    assert(result().pending && result().state === 'unknown' && x.control.ledger.review(device) === reason)
    results.push({ name, frames, steps, audit: x.db.prepare('SELECT at,event,detail FROM r2_audit ORDER BY id').all() })
    console.error('PASS', name, frames.length, 'frames', JSON.stringify(x.counts()))
  } finally { x.close() }
}

try {
  for (const reason of ['NUMBER_MISMATCH', 'REVIEW']) {
    for (const probe of ['main', 'PHOTO', 'POLL', 'CONFIG', 'MEDIA']) await run(reason, probe)
  }
  writeFileSync('trace.json', JSON.stringify({ device, transport: 'pipes', results }, null, 2) + '\n', { flag: 'wx' })
} finally {
  process.stdout.write('QUIT\n')
  await lines.return()
}

// Real host C process with simulated FAT32, no serial device or network.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { Store } from '../lib/store.js'
import { Control } from '../lib/control.js'
import { open, parseStatus } from '../lib/a3-codec.js'
import { device, key, options, fixed, edit } from './r2-fixture.mjs'

if (!process.argv[2]) throw Error('Pass a compiled control_host test executable')
const child = spawn(process.argv[2], [], { stdio: ['pipe', 'pipe', 'inherit'] })
const timer = setTimeout(() => child.kill(), 30000)
const exit = once(child, 'exit')
const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]()
const store = new Store(':memory:')
let now = options.now()
const c = new Control(store.db, { ...options, now: () => now })
const owner = {}
c.connect(device, owner)
let salt
async function call (cmd) {
  child.stdin.write(cmd + '\n')
  const line = await lines.next()
  assert.equal(line.done, false, cmd[0])
  return line.value
}
async function act (cmd) { assert.equal(await call(cmd), 'OK') }
async function send (frame) {
  assert.ok(frame && frame.length <= 63)
  await act('I' + frame)
  return open(device, key, frame, salt).plain
}
async function report (ms = 701, deliver = true) {
  const frame = await call('N' + ms)
  assert.equal(frame.length, 185)
  const packet = open(device, key, frame)
  salt = packet.salt
  const s = parseStatus(packet.plain)
  const reply = c.receive(device, frame, owner)
  if (deliver) await send(reply)
  return { s, frame, reply }
}
async function handshake (first = false) {
  const hello = await report()
  const echo = await report()
  if (first) assert.deepEqual([hello.frame, hello.reply, echo.reply], fixed.slice(0, 3))
  assert.equal(c.state(device).ready, true)
  return echo.s
}
async function release () {
  await send(c.query(device, 0))
  const { s } = await report()
  assert.equal(s.command_id, 0)
  assert.equal(c.pending(device), null)
}
async function issue (p) {
  const job = c.issue(device, p, 'fixture')
  const frame = c.next(device)
  await send(frame)
  return { job, frame }
}
const stats = async () => (await call('Q')).split(' ').map(Number)
try {
  await handshake(true)
  const cfg = await issue(edit)
  assert.equal(cfg.frame, fixed[3])
  await act('I' + cfg.frame)
  assert.equal((await report()).reply, fixed[4])
  assert.equal(c.get(device, edit.request).applied_version, 8)
  assert.deepEqual((await stats()).slice(0, 2), [8, 1])
  assert.equal((await stats())[6], 80)
  await release()
  console.log('PASS C host + cloud: 5/5 exact vectors, one config commit, local display preserved')
  // Edit on the screen after the website captured V8 but before delivery.
  const conflict = { ...edit, request: 'conflict', base_version: 8 }
  c.issue(device, conflict, 'fixture')
  const old = c.next(device)
  await act('L55'); await send(old)
  assert.equal((await report()).s.code, 5)
  assert.equal(c.state(device).config.version, 9)
  await release()
  for (let i = 103; i < 107; i++) {
    await issue({ ...edit, base_version: i - 94, request: 'plan-' + i,
      config: { ...edit.config, minute: i % 2 ? [0] : [] } })
    assert.equal((await report()).s.code, 2)
    await release()
  }
  console.log('PASS local version conflict, midnight and clearing schedules, exact K + Q(0)')
  const four = { op: '4', request: 'four', ttl_s: 300 }
  assert.equal((await issue(four)).job.command_id, 107)
  const accepted = (await report()).s
  assert.equal(accepted.code, 1)
  for (let i = 0; i < 30 && (await stats())[3] < 2; i++) await act('P100')
  await act('P220')
  const q = await send(c.query(device, 107))
  assert.equal(q.toString('hex'), '516b000000')
  assert.equal((await report()).s.saved_mask, 3)
  await act('M0')
  const resumed = await handshake()
  assert.equal(resumed.task_id, accepted.task_id)
  assert.equal(resumed.saved_mask, 3)
  await act('P2500')
  const lost = await report(701, false)
  assert.equal(lost.s.saved_mask, 15)
  assert.equal(c.pending(device).awaiting_confirmation, true)
  await act('M0')
  const repeated = await handshake()
  assert.equal(repeated.task_id, accepted.task_id)
  assert.equal(repeated.code, 2)
  assert.equal((await stats())[3], 4)
  await release()
  assert.equal(c.issue(device, four, 'fixture').state, 'done')
  assert.equal(c.next(device), null)
  console.log('PASS Q(107), reboot after 2/4, mask 3 -> 15, lost terminal K, four total shutters')
  await issue({ op: '1', request: 'one' }); await report(); await act('P1200')
  assert.equal((await report()).s.saved_mask, 1)
  await release()
  await issue({ op: 'L', request: 'locate' }); await report(); await act('G5')
  await send(c.query(device, 109)); assert.equal((await report()).s.gps_progress, 5)
  await act('M0'); assert.equal((await handshake()).code, 7)
  await release()
  assert.equal((await stats())[2], 1)
  console.log('PASS single, GNSS 5/12 -> interrupted on reboot, no second GNSS request')
  // A modem can acknowledge K at transport level before the MCU consumes it.
  // Lose the first handshake K and deliver the following action too early.
  const before = await stats()
  await act('R')
  await report()
  const missing = await report(701, false)
  const uncertain = { op: '4', request: 'lost-first-k' }
  const { job } = await issue(uncertain)
  assert.equal(await call('N701'), '-')
  now += 11000
  const renewed = await report(10001)
  assert.notEqual(renewed.reply, missing.reply)
  const query = await send(c.next(device))
  assert.equal(query[0], 81)
  assert.equal(query.readUInt32LE(1), job.command_id)
  const unknown = (await report()).s
  assert.equal(unknown.command_id, job.command_id)
  assert.equal(unknown.command_op, null)
  assert.equal(unknown.code, 12)
  assert.equal(c.issue(device, uncertain, 'fixture').state, 'unknown')
  now += 61000
  assert.equal((await send(c.next(device)))[0], 81)
  await act('P1200')
  assert.deepEqual(await stats(), before)
  console.log('PASS lost handshake K: fresh echo K, original ID queried, UNKNOWN holds, no extra shutter')
} finally {
  store.close(); child.stdin.end()
  const [rc] = await exit
  clearTimeout(timer)
  assert.equal(rc, 0)
}

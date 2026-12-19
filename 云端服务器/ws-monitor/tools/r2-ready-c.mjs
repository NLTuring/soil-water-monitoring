// Exercise the same scheduler as MQTT with the public --ready C host.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { Store } from '../lib/store.js'
import { ActionControl } from '../lib/action-control.js'
import { open } from '../lib/a3-codec.js'
import { device, key, options } from './r2-fixture.mjs'

const child = spawn(process.argv[2], ['--ready'], { stdio: ['pipe', 'pipe', 'inherit'] })
const timeout = setTimeout(() => child.kill(), 30000)
const exit = once(child, 'exit')
const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]()
const store = new Store(':memory:')
let now = options.now(), salt
const c = new ActionControl(store.db, { keyFor: options.keyFor, now: () => now })
const owner = {}
c.connect(device, owner)
async function call (command) {
  child.stdin.write(command + '\n')
  const line = await lines.next()
  assert.equal(line.done, false)
  return line.value
}
async function send (frame) {
  const plain = open(device, key, frame, salt).plain
  assert.equal(await call('I' + frame), 'OK')
  return plain
}
async function receive (frame, drop = false) {
  salt = open(device, key, frame).salt
  const response = c.receive(device, frame, owner)
  if (!drop) await send(response)
  return response
}
async function probe (id) {
  const q = await send(c.next(device))
  assert.equal(q[0], 81); assert.equal(q.readUInt32LE(1), id)
  assert.equal(c.next(device), null)
  assert.equal(c.state(device).action_ready, false)
  assert.equal(c.pending(device).sent_at, null)
}
const shutters = async () => Number((await call('Q')).split(' ')[3])
try {
  await receive(await call('N701'))
  const lost = await receive(await call('N701'), true)
  assert.equal(c.state(device).handshake_verified, true)
  const order = c.issue(device, { op: '4', request: 'guarded-four' }, 'fixture')
  assert.equal(order.command_id, 105)
  await probe(0xffffffff)
  assert.equal(await call('N701'), '-')
  now += 11000
  await receive(await call('N10001'))
  await send(lost)
  await probe(0xfffffffe)
  const delayed = await call('N701')
  now += 11000
  await probe(0xfffffffd)
  await receive(delayed)
  assert.equal(c.next(device), null)
  assert.equal(c.state(device).action_ready, false)
  const current = await call('N701')
  await receive(current)
  assert.equal(c.state(device).action_ready, true)
  assert.equal(await shutters(), 0)
  const action = await send(c.next(device))
  assert.equal(action[0], 52); assert.equal(action.readUInt32LE(5), 105)
  await receive(await call('N701'))
  assert.equal(c.pending(device).state, 'accepted')
  assert.equal(await call('W4'), 'OK')
  await receive(await call('N701'))
  assert.equal(c.pending(device).saved_mask, 15)
  assert.equal(await shutters(), 4)
  assert.equal(await call('R'), 'OK')
  await receive(await call('N701'))
  assert.equal(c.state(device).action_ready, false)
  await receive(await call('N701'))
  assert.throws(() => c.receive(device, current, owner), { code: 'STALE_SESSION' })
  assert.equal(c.pending(device), null)
  assert.equal(c.state(device).action_ready, false)
  assert.equal(c.one("SELECT count(*) n FROM r2_audit WHERE event='sent'").n, 1)
  console.log('PASS ActionControl + C: first K lost, late K, stale proof ignored, three probes, one delivery #105, 0 -> 4 shutters, mask 15, salt rotated')
} finally {
  store.close(); child.stdin.end()
  const [rc] = await exit
  clearTimeout(timeout)
  assert.equal(rc, 0)
}

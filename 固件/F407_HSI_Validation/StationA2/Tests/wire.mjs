// An in-memory production Store with synthetic identities, no socket or user DB.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Store } from '../../../../云端服务器/ws-monitor/lib/store.js'

const run = (...args) => execFileSync(process.argv[2], args, { encoding: 'utf8' }).trim()
const id = 'ws_dev_demo'
const frames = run().split(/\r?\n/)
assert.equal(frames.length, 48)
for (const f of frames) assert(/^[ -~]{1,320}$/.test(f))
const store = new Store(':memory:')
const write = (payload, deviceId = id) => store.record({
  deviceId, clientId: 'ws_air_demo', direction: 'up', receivedAt: 1797127200000,
  topic: 'ws/test/demo/up', qos: 1, dup: false, payload
})
function checkAck (end, bits, valid) {
  const { batch } = JSON.parse(end)
  const { receipt } = write(end)
  assert(receipt && receipt.length < 64)
  assert.equal(run(batch, receipt), bits + ' ' + valid)
  return store.soilBatch(id, batch)
}
try {
  const [cap, end] = frames
  const capability = write(cap).receipt
  assert.equal(capability, 'S1_CAP:ws_dev_demo:40:320')
  run(capability)
  assert.equal(write(frames[2], 'ws_dev_other'), 'raw')
  checkAck(end, '0000000000', 0)
  const rows = frames.slice(2, 42)
  for (const [i, row] of rows.entries()) {
    if (i !== 7 && i !== 39 && i !== 32) assert.equal(write(row), 'reading')
  }
  assert.equal(checkAck(end, '7effffff7f', 37).enough, false)
  assert.equal(write(rows[32]), 'reading')
  const partial = checkAck(end, '7fffffff7f', 38)
  assert.equal(partial.enough, true)
  assert.deepEqual(partial.missing, [7, 39])
  for (const slot of partial.missing) assert.equal(write(rows[slot]), 'reading')
  for (const row of rows) assert.equal(write(row), 'duplicate')
  assert.equal(checkAck(end, 'ffffffffff', 40).saved, 40)

  for (const row of frames.slice(43, 47)) assert.equal(write(row), 'reading')
  const short = checkAck(frames[42], '000000000f', 2)
  assert.equal(short.unset, 4)
  assert.equal(short.threshold, 4)
  assert.deepEqual(short.faults, [{ slot: 1, error: 'probe_1' }, { slot: 2, error: 'range' }])
  assert.equal(store.counts(id).readings, 44)
  const stored = store.db.prepare('SELECT * FROM soil_history WHERE device_id=? ORDER BY seq').all(id)
  assert.equal(stored[0].temperature_c, -0.1)
  assert.equal(stored[0].ec_us_cm, 0)
  assert.equal(stored[39].observed_at, (1797120000 + 39 * 30) * 1000)
  assert.equal(stored[41].ph, null)
  assert.equal(stored[43].observed_at, null)
  assert.equal(stored[43].uptime_ms - stored[42].uptime_ms, 300000)
  const max = JSON.parse(frames[47])
  assert.equal(max.temperature_c, -3276.8)
  assert.equal(max.seq, 0xffffffff)
  assert.equal(write(frames[47], max.device_id), 'reading')
  console.log('PASS S1 wire C <-> ws-monitor Store in memory: 37/38/40, bits 32+39, duplicate x40, 4-slot unset, probe/range, malformed frames, max payload', Math.max(...frames.map(x => x.length)))
} finally {
  store.close()
}

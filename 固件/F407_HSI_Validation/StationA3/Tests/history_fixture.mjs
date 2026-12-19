// Only use firmware fixtures from the temporary host test directory.
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { Store } from '../../../../云端服务器/ws-monitor/lib/store.js'
import { stationHistory } from '../../../../云端服务器/ws-monitor/lib/history.js'

const frames = readFileSync(process.argv[2], 'utf8').trim().split(/\r?\n/)
assert.equal(frames.length, 40)
const deviceId = 'ws_dev_demo'
const { batch } = JSON.parse(frames[0])
const store = new Store(':memory:')
function record (payload) {
  assert.equal(JSON.parse(payload).device_id, deviceId)
  store.record({ deviceId, clientId: 'ws_air_demo', direction: 'up', receivedAt: 1797213600000,
    topic: 'ws/test/demo/up', qos: 1, dup: false, payload })
}
try {
  frames.forEach((f, i) => { if (i !== 7 && i !== 39) record(f) })
  assert.deepEqual(store.soilBatch(deviceId, batch).missing, [7, 39])
  for (const i of [7, 39, 0, 7, 39]) record(frames[i])
  assert.equal(store.counts(deviceId).readings, 40)
  const page = stationHistory(store, deviceId, new URLSearchParams({ device: deviceId, batch, limit: '40' }))
  process.stdout.write(JSON.stringify(page))
} finally { store.close() }

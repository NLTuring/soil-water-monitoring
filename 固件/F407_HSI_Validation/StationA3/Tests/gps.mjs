import { execFileSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { Store } from '../../../../云端服务器/ws-monitor/lib/store.js'

const frames = execFileSync(process.argv[2], [], {encoding:'utf8', timeout:15000}).trim().split(/\r?\n/)
const id = 'ws_dev_g2test'
const db = new Store(':memory:')
try {
  assert.equal(frames.length, 32)
  for (const [i,payload] of frames.entries()) {
    // gps.c observes 2026-12-15 00:00 UTC. Model a later replay, not Unix epoch + i ms.
    const info = { receivedAt: Date.UTC(2026,11,15,0,5)+i*1000, direction:'up', deviceId:id, clientId:'ws_air_g2test',
      topic:'ws/test/g2test/up',qos:1,dup:false,payload }
    const m = JSON.parse(payload)
    const result = db.record(info)
    assert.equal(result.eventId, m.event_id)
    assert.equal(result.kind, m.type)
    assert.equal(db.record(info).kind, m.type+'_duplicate')
    if (i===12) {
      const t = db.latestLocationTask(id)
      assert.equal(t.valid_count, 12)
      assert.equal(t.final.status, 'fix')
    }
    if (i===25) {
      const t = db.latestLocationTask(id)
      assert.equal(t.valid_count, 1)
      assert.equal(t.final.reason,'insufficient_samples')
    }
    if (i===26) assert.equal(db.latestLocation(id).latest.reason,'timeout')
  }
  assert.equal(db.latestLocation(id).latest.event_id, '00000008-1')
  assert.equal(db.latestLocation(id).latest.reason,'gnss_error')
  assert.equal(db.latestLocation(id).lastFix.event_id,'00000001-1')
  assert.equal(db.latestLocation(id).lastFix.lat_e6, 1230000)
  assert.equal(db.latestLocation(id).lastFix.lon_e6, -2430000)
  console.log('PASS GPS: idle startup, online repeat, 12 slots, UTC guard, retry, ACK, no SIM, timeout, OFF warning, FIFO, 32 frames + 32 duplicates, real in-memory Store retains last fix.')
} finally { db.close() }

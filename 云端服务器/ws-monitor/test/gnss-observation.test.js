import test from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../lib/store.js'
import { observation, storedObservation } from '../tools/gnss-observation.mjs'
import { capture, windowOf, windows } from '../tools/gnss-wire-vectors.mjs'

// Published by the other implementation. The inputs come from our own window generator.
const golden = {
  fix6: '01a36985af1ca4119288aa7c38e3b92ed54794b89955fb81fdcf8a3bb684ec39',
  fix12: '49684736d4bf5e5f4041dec23657273e52db1007a20df68c41466d83d04e0144',
  insufficient5: '87590b1732b0877d703d962793d69e26d154c2af671ae5cfff8b3e91996cbff5',
  insufficient0: 'bd72087ce5b96eb812c991449e77d2a3ba5884d0f4b68c0bf10d28774b3566e2',
  timeout: 'ca011bc627b66af08953b3000c19abde54a40f5450d9af6002955d070d52a5aa',
  gnss_error: 'b030de87fd90ea7e08732410bec6f18cfd36d9af60b8733ec490f271bbbaffdd'
}
const point = ({ index, elapsed_s, ...fix }) => fix

test('A3O1 independent six SHA-256 digests and binary zero tails distinguish empty and closed windows', () => {
  for (const [name, expected] of Object.entries(golden)) {
    const { samples, final } = windows[name]
    const { data, digest } = observation(samples, final)
    assert.equal(data.length, 368); assert.equal(data.toString('ascii', 0, 4), 'A3O1')
    assert.equal(digest.toString('hex'), expected, name)
    for (let i = 0; i < 13; i++) {
      const p = 4 + 28 * i, index = (i + 1) % 13
      const field = index ? samples[i] : final
      const kind = !field ? 0 : field.status === 'fix' ? 2 : index ? 1 : ({ timeout: 3, gnss_error: 4, insufficient_samples: 5 })[field.reason]
      assert.deepEqual([...data.subarray(p, p + 3)], [index, index * 10, kind])
      if (kind !== 2) assert.deepEqual(data.subarray(p + 3, p + 28), Buffer.alloc(25))
      else {
        assert.equal(data.toString('ascii', p + 3, p + 17), field.utc)
        assert.equal(data.readInt32LE(p + 21), -2430000)
      }
    }
  }
})

test('rebuild all six digests by station and event after 54 first commits plus 54 duplicates, finals first', t => {
  const store = new Store(':memory:'), deviceId = 'ws_obs_demo'
  t.after(() => store.close())
  const record = (site, event_id, x, dup = false) => store.record({ deviceId: site, receivedAt: (capture + 700 + Number(dup)) * 1000,
    clientId: 'demo', direction: 'up', topic: 'demo/up', qos: 1, dup,
    payload: JSON.stringify({ v: 1, device_id: site, type: x.index ? 'location_sample' : 'location', event_id, ...x }) })
  const ids = new Map()
  for (const [name, { samples, final }] of Object.entries(windows)) {
    const id = (462 + ids.size).toString(16).padStart(8, '0') + '-1'
    ids.set(id, name)
    for (const x of [final, ...samples.toReversed()]) {
      const result = record(deviceId, id, x), again = record(deviceId, id, x, true)
      assert.equal(result.eventId, id); assert.equal(again.kind, result.kind + '_duplicate')
      if (x === final && samples.length) assert.throws(() => storedObservation(store, deviceId, id))
    }
    record('another_site', id, windows.timeout.final)
  }
  assert.equal(store.counts(deviceId).messages, 108)
  for (const [id, name] of ids) {
    assert.equal(storedObservation(store, deviceId, id).digest.toString('hex'), golden[name])
    assert.equal(storedObservation(store, 'another_site', id).digest.toString('hex'), golden.timeout)
  }
  const id = '000001ce-1'
  assert.equal(record(deviceId, id, { ...windows.fix6.final, sats_used: 9 }), 'location_conflict')
  assert.equal(record(deviceId, id, { ...windows.fix6.final, local_id: 456 }), 'raw')
  assert.equal(storedObservation(store, deviceId, id).digest.toString('hex'), golden.fix6)
  store.db.prepare('UPDATE location_samples SET sats_used=9 WHERE device_id=? AND event_id=? AND sample_index=2').run(deviceId, id)
  assert.notEqual(storedObservation(store, deviceId, id).digest.toString('hex'), golden.fix6)
})

test('reject gaps, invented data, repeated or invalid UTC and inconsistent finals before hashing', () => {
  for (const change of [s => s.pop(), s => { s[7] = s[6] }, s => s.reverse(), s => { s[2].utc = s[1].utc },
    s => { s[1].utc = '20260229010010' }, s => { s[1].lon_e6 = -180000001 }, s => { s[1].sats_used = 3 },
    s => { s[1].hdop_x100 = 9991 }, s => { s[2].extra = true }, s => { s[9].utc = null },
    s => { s[11].elapsed_s = 119 }, s => { s[0].status = 'no_fix' }]) {
    const { samples, final } = windowOf(6); change(samples)
    assert.throws(() => observation(samples, final))
  }
  for (const [a, b] of [['timeout', 'insufficient0'], ['insufficient0', 'timeout'], ['insufficient5', 'fix6'], ['fix6', 'gnss_error']]) {
    assert.throws(() => observation(windows[a].samples, windows[b].final))
  }
  assert.throws(() => observation(windows.fix6.samples, { ...windows.fix6.final, reason: null }))
})

test('date line cluster, polar longitudes, HDOP and original slot decide the representative', () => {
  const { samples } = windowOf(7)
  const lon = [0, 179999997, -179999998, -179999997, 179999999, -179999999, 179999998]
  for (const [i, value] of lon.entries()) samples[i].lon_e6 = value
  // Equal largest gaps around 0: first gap in sorted order wins. Moving
  // the outlier west by one microdegree moves the cut to 179999997.
  observation(samples, point(samples[4]))
  samples[0].lon_e6 = -1
  observation(samples, point(samples[5]))
  assert.throws(() => observation(samples, point(samples[0])), /REPRESENTATIVE/)
  for (const item of samples.slice(0, 7)) item.lat_e6 = 90000000
  samples[2].hdop_x100 = samples[4].hdop_x100 = 50
  observation(samples, point(samples[2]))
  assert.throws(() => observation(samples, point(samples[4])), /REPRESENTATIVE/)
  const six = windowOf(6).samples
  for (let i = 0; i < 6; ++i) six[i].lat_e6 += i
  six[3].hdop_x100 = 100
  observation(six, point(six[3]))
  assert.throws(() => observation(six, point(six[2])), /REPRESENTATIVE/)
})

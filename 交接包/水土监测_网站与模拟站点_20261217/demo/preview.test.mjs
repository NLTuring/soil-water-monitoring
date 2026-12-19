import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../lib/store.js'
import { regionTrend } from '../lib/analytics.js'
import { createDemo, stations } from './preview.mjs'

const password = 'offline-fixture-only'
async function request (demo, url, authorized = true) {
  const req = Object.assign(Readable.from([]), { url, method: 'GET', headers: authorized
    ? { authorization: 'Basic ' + Buffer.from(`demo:${password}`).toString('base64') } : {} })
  const res = { setHeader () {}, writeHead (status) { this.status = status; return this }, end (value) { this.body = String(value ?? '') } }
  await demo.handle(req, res)
  return res
}

test('server-side demo samples persist, advance once per slot and survive reopen', t => {
  const dir = mkdtempSync(join(tmpdir(), 'soil-demo-'))
  const file = join(dir, 'demo.sqlite'), at = Date.now()
  let store = new Store(file)
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  const demo = createDemo(store, password, at)
  const rows = () => stations.map(s => store.counts(s.id).readings)
  assert.deepEqual(rows(), [721, 721, 721])
  demo.tick(at); assert.deepEqual(rows(), [721, 721, 721])
  demo.tick(at + 30000); assert.deepEqual(rows(), [722, 722, 722])
  store.close(); store = new Store(file)
  createDemo(store, password, at + 30000)
  assert.deepEqual(rows(), [722, 722, 722])
  for (const [region, count] of [['上海', 2], ['杭州', 1], ['无站点', 0]]) {
    for (const period of ['24h', '7d', '30d']) {
      const trend = regionTrend(store, stations.filter(s => s.region === region).map(s => s.id), period, at + 30000)
      assert.equal(trend.stationCount, count)
      assert.equal(trend.buckets.some(b => b.coverage === count && b.temperature_c != null), count > 0)
    }
  }
})

test('original pages render demo labels, filters and history without any network', async t => {
  const store = new Store(':memory:'); t.after(() => store.close())
  const demo = createDemo(store, password)
  assert.equal((await request(demo, '/', false)).status, 401)
  for (const path of ['/', '/station?id=sim_sh_pudong', '/map', '/history?device=sim_sh_pudong', '/region?region=%E4%B8%8A%E6%B5%B7&period=7d']) {
    const res = await request(demo, path)
    assert.equal(res.status, 200, path)
    assert.match(res.body, /非现场实测/)
  }
  const region = await request(demo, '/region?region=%E4%B8%8A%E6%B5%B7&period=7d')
  assert.match(region.body, /value="上海" selected/)
  assert.match(region.body, /<svg/)
  assert.equal((await request(demo, '/api/v1/stations/sim_sh_pudong/commands')).status, 404)
})

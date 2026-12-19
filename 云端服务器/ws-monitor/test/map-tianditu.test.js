import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../lib/store.js'
import { startWeb } from '../lib/web.js'
import { startBroker } from '../lib/broker.js'
import { hashPassword } from '../lib/auth.js'
import { validateConfig } from '../lib/config.js'

const KEY = '0123456789abcdef0123456789abcdef'
const device = { id: 'x', username: 'x', clientId: 'x', up: 'ws/x/up', down: 'ws/x/down', passwordHash: 'x' }
const base = { db: ':memory:', mqtt: { host: '127.0.0.1', port: 0 }, web: { host: '127.0.0.1', port: 0 }, devices: [device] }

async function site (map, withFix = true) {
  const config = { mqtt: { host: '127.0.0.1', port: 0 }, devices: [], observers: [], web: { host: '127.0.0.1', port: 0, users: [{ username: 'admin', passwordHash: hashPassword('pw') }] }, ...(map ? { map } : {}) }
  const store = new Store(':memory:')
  const broker = await startBroker({ config, store, log: () => {} })
  const web = await startWeb({ config, store, broker, log: () => {} })
  const { station } = broker.stations.create({ id: 'm1', name: '</script><img src=x onerror=alert(1)>站', region: '测区', note: '' })
  if (withFix) store.record({ receivedAt: Date.now(), direction: 'up', deviceId: station.id, clientId: station.clientId, topic: station.up, qos: 1, dup: false,
    payload: JSON.stringify({ v: 1, type: 'location', device_id: station.id, event_id: '1234abcd-1', status: 'fix', utc: '20261202000000', lat_e6: 30259100, lon_e6: 120130200, hdop_x100: 120, sats_used: 7 }) })
  const url = 'http://127.0.0.1:' + web.port
  const get = path => fetch(url + path, { headers: { Authorization: 'Basic ' + Buffer.from('admin:pw').toString('base64') } })
  return { url, get, close: async () => { await web.close(); await broker.close(); store.close() } }
}

test('map key is optional, strictly validated and only accepts lowercase hex', () => {
  assert.doesNotThrow(() => validateConfig({ ...base }))
  assert.doesNotThrow(() => validateConfig({ ...base, map: { tiandituKey: KEY } }))
  for (const map of [{ tiandituKey: 'short' }, { tiandituKey: KEY.toUpperCase() }, { tiandituKey: KEY, extra: 1 }, [], null]) {
    assert.throws(() => validateConfig({ ...base, map }), /map/)
  }
})

test('without a key the map page keeps the offline plot, no script and no tiles', async () => {
  const s = await site(null)
  try {
    const r = await s.get('/map')
    const body = await r.text()
    assert.equal(r.status, 200)
    assert.match(body, /离线坐标图/)
    assert.doesNotMatch(body, /<script|tianditu\.gov\.cn\/|tk=/)
    assert.doesNotMatch(r.headers.get('content-security-policy'), /script-src/)
  } finally { await s.close() }
})

test('station without a location does not make the offline map fail', async () => {
  const s = await site(null, false)
  try {
    const r = await s.get('/map')
    const body = await r.text()
    assert.equal(r.status, 200)
    assert.match(body, /离线坐标图/)
    assert.doesNotMatch(body, /服务暂时无法处理请求/)
  } finally { await s.close() }
})

test('with a key only /map loads local Leaflet and Tianditu layers; station text stays inert', async () => {
  const s = await site({ tiandituKey: KEY })
  try {
    const r = await s.get('/map')
    const body = await r.text()
    const csp = r.headers.get('content-security-policy')
    assert.match(csp, /script-src 'self';/)
    assert.match(csp, /img-src 'self' data: https:\/\/\*\.tianditu\.gov\.cn;/)
    assert.doesNotMatch(csp, /unsafe-eval|script-src[^;]*unsafe-inline|script-src[^;]*tianditu/)
    assert.match(body, /<script src="\/static\/leaflet\.js"><\/script><script src="\/static\/map-client\.js"><\/script>/)
    assert.match(body, /标准地图/); assert.match(body, /卫星影像/); assert.match(body, /地形晕渲/); assert.match(body, /行政境界/)
    // Only the closing tags of the two same-origin scripts and the data block may appear.
    assert.equal(body.split('</script>').length - 1, 3)
    const json = JSON.parse(body.match(/<script type="application\/json" id="tdt-map-data">([^<]*)<\/script>/)[1])
    assert.equal(json.key, KEY)
    assert.equal(json.stations.length, 1)
    assert.equal(json.stations[0].name, '</script><img src=x onerror=alert(1)>站')
    assert.equal(json.stations[0].href, '/station?id=ws_dev_m1')
    assert.deepEqual([json.stations[0].lat, json.stations[0].lon], [30.2591, 120.1302])
    for (const path of ['/', '/station?id=ws_dev_m1', '/region', '/ops', '/stations']) {
      const other = await s.get(path)
      const text = await other.text()
      assert.ok(!text.includes(KEY), `${path} must not expose the key`)
      assert.doesNotMatch(text, /<script/)
      assert.doesNotMatch(other.headers.get('content-security-policy'), /script-src/)
    }
    const js = await s.get('/static/map-client.js')
    assert.equal(js.status, 200)
    assert.match(js.headers.get('content-type'), /javascript/)
    assert.doesNotMatch(await js.text(), /\.innerHTML|insertAdjacentHTML|\beval\(/)
    assert.equal((await s.get('/static/leaflet.js')).status, 200)
    assert.equal((await s.get('/static/leaflet.css')).status, 200)
    assert.equal((await s.get('/static/../package.json')).status, 404)
    assert.equal((await fetch(s.url + '/static/leaflet.js')).status, 401)
  } finally { await s.close() }
})

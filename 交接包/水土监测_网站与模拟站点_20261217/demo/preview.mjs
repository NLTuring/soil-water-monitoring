// Standalone website demo. No MQTT, production config, board identity or DB input.
import { randomBytes } from 'node:crypto'
import { mkdirSync, lstatSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Store } from '../lib/store.js'
import { hashPassword } from '../lib/auth.js'
import { dashboardHandler } from '../lib/web-router.js'
import { startWeb, locationSummary, sampleSummary } from '../lib/web.js'

export const stations = [
  ['sim_sh_pudong', '上海浦东（模拟）', '上海', 31.23, 121.54],
  ['sim_sh_songjiang', '上海松江（模拟）', '上海', 31.04, 121.23],
  ['sim_hz_xihu', '杭州西湖（模拟）', '杭州', 30.25, 120.13]
].map(([id, name, region, lat, lon]) => ({ id, name, region, lat, lon, clientId: `preview_${id}`,
  up: `sim/${id}/up`, down: null, note: '合成数据；不可下发控制' }))
const bucket = 30000, hour = 3600000, day = 24 * hour

export function createDemo (store, password, now = Date.now()) {
  const config = { web: { host: '127.0.0.1', port: 13418, users: [{ username: 'demo', passwordHash: hashPassword(password), role: 'viewer' }] } }
  // The web renderer reads this registry, but no broker or device account exists.
  const broker = { stations: { list: () => stations }, aedes: { clients: {} } }
  function tick (at) {
    if (!Number.isSafeInteger(at) || at < 31 * day || at / 1000 >= 0xffffffff) throw new RangeError('invalid demo time')
    const current = Math.floor(at / bucket) * bucket
    for (const [i, station] of stations.entries()) {
      const put = (t, object) => store.record({ receivedAt: t, deviceId: station.id, clientId: station.clientId,
        topic: station.up, direction: 'up', qos: 1, payload: JSON.stringify({ v: 1, device_id: station.id, ...object }) })
      const last = store.latestReadings(station.id, 1)[0]?.received_at
      const sample = t => {
        const phase = (t % day) / day * 2 * Math.PI + i * 0.6
        const slow = Math.sin(t / (5 * day) * 2 * Math.PI + i)
        const seq = Math.floor(t / bucket)
        const fixed = n => Number(n.toFixed(2))
        const result = put(t, { boot_id: 'd3a00001', seq, batch: 'd3a00001' + seq.toString(16).padStart(8, '0'), slot: 0, total: 1,
          sampled_at: t / 1000, valid: true, temperature_c: fixed(18 + i * 2 + 4 * Math.sin(phase) + slow),
          moisture_pct: fixed(35 + i * 4 + 4 * Math.cos(phase) + slow * 2), ec_us_cm: Math.round(330 + i * 45 + 35 * slow),
          ph: fixed(6.5 + i * 0.2 + 0.15 * Math.sin(phase)) })
        if (result !== 'reading') throw Error(`demo write: ${result}`)
      }
      // Seed 30 days on first run; later ticks append, without manufacturing
      // a continuous stream for the hours that the demo process was stopped.
      if (last == null) {
        for (let h = 30 * 24; h >= 1; h--) sample(current - h * hour)
        put(current, { type: 'location', event_id: 'd3a00001-1', status: 'fix',
          utc: new Date(current).toISOString().slice(0, 19).replace(/\D/g, ''),
          lat_e6: Math.round(station.lat * 1e6), lon_e6: Math.round(station.lon * 1e6), hdop_x100: 100, sats_used: 8 })
      }
      if (last == null || current > last) sample(current)
    }
  }
  tick(now)
  return { config, broker, tick, handle: dashboardHandler({ config, store, broker, locationSummary, sampleSummary, log: console.error }) }
}

if (import.meta.main) {
  if (process.argv.length !== 2) throw Error('The demo accepts no paths or credentials')
  const dir = new URL('../.demo-state/', import.meta.url), db = new URL('simulation.sqlite', dir)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!lstatSync(dir).isDirectory() || lstatSync(dir).isSymbolicLink()) throw Error('Invalid demo directory')
  try { const f = lstatSync(db); if (!f.isFile() || f.isSymbolicLink() || f.nlink !== 1) throw Error('Invalid demo database') } catch (error) { if (error.code !== 'ENOENT') throw error }
  const store = new Store(fileURLToPath(db)), password = randomBytes(12).toString('hex')
  try {
    const demo = createDemo(store, password)
    const web = await startWeb({ ...demo, store })
    const timer = setInterval(() => {
      try { demo.tick(Date.now()) } catch (error) { clearInterval(timer); console.error('模拟入库已停止：', error.message) }
    }, 1000)
    console.log(`只限本机演示：http://127.0.0.1:${web.port}/region · 用户 demo · 临时密码 ${password}`)
    console.log('每 30 秒生成一组服务器端样本，页面手动刷新即可看到更新；未启动 MQTT。按 Ctrl+C 停止。')
    let stopping = false
    async function stop () {
      if (stopping) return
      stopping = true
      clearInterval(timer)
      try { await web.close() } finally { store.close() }
    }
    process.on('SIGINT', stop); process.on('SIGTERM', stop)
  } catch (error) { store.close(); throw error }
}

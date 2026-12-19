// Local-only disposable preview: never loads config.json or a production DB.
// Optional: set WS_TIANDITU_KEY to a browser key whitelisted for 127.0.0.1
// to see the Tianditu base maps; without it /map shows the offline plot.
import { randomBytes } from 'node:crypto'
import { Store } from '../lib/store.js'
import { startBroker } from '../lib/broker.js'
import { startWeb } from '../lib/web.js'
import { hashPassword } from '../lib/auth.js'
import { validateConfig } from '../lib/config.js'

const key = process.env.WS_TIANDITU_KEY?.trim()
const password = randomBytes(12).toString('hex')
const config = { db: ':memory:', mqtt: { host: '127.0.0.1', port: 0 }, web: { host: '127.0.0.1', port: 0, users: [{ username: 'admin', passwordHash: hashPassword(password) }] }, devices: [], observers: [], rawRetentionDays: 30, ...(key ? { map: { tiandituKey: key } } : {}) }
if (key) validateConfig({ ...config, devices: [{ id: 'x', username: 'x', clientId: 'x', up: 'ws/x/up', down: 'ws/x/down', passwordHash: 'x' }] })
const store = new Store(':memory:')
const broker = await startBroker({ config, store, log: () => {} })
const now = Date.now()
// Fictional stations at well-known public places, not real deployment sites.
const demo = [
  ['演示东坡站', '河谷区', 30.25910, 120.13020],
  ['演示河岸站', '河谷区', 30.24420, 120.15580],
  ['演示苗圃站', '苗圃区', null, null]
]
for (const [i, [name, region, lat, lon]] of demo.entries()) {
  const { station } = broker.stations.create({ id: `demo${i + 1}`, name, region, note: '仅本机虚构数据' })
  const add = (t, object) => store.record({ receivedAt: t, direction: 'up', deviceId: station.id, clientId: station.clientId, topic: station.up, qos: 1, dup: false, payload: JSON.stringify({ v: 1, device_id: station.id, ...object }) })
  // Pre-S1 rows remain visible below a recent 20-minute observation window.
  for (let j = 0; j < 71; j++) add(now - (71 - j) * 3600000, { boot_id: '1234abcd', seq: j + 1, valid: true, temperature_c: 18 + i + 2 * Math.sin(j / 5), moisture_pct: 33 + i * 3 + j % 4, ec_us_cm: 320 + i * 50, ph: 6.8 + i / 10 })
  const batch = 'ab12000700000001'
  const start = Math.floor(now / 60000) * 60 - 1200
  const order = Array.from({ length: 40 }, (_, slot) => slot)
  if (i === 2) order.push(7, 39) // only the last station refills both slots
  for (const [n, slot] of order.entries()) {
    if (i !== 1 && n < 40 && (slot === 7 || slot === 39)) continue
    const fault = i === 1 && [5, 16, 33].includes(slot)
    const result = add(now - 5000 + n * 100, {
      boot_id: 'ab120007', seq: slot + 1, batch, slot, total: 40, sampled_at: start + slot * 30,
      uptime_ms: 3000 + slot * 30000, valid: !fault,
      ...(fault ? { error: 'timeout' } : { temperature_c: 18 + i + Math.round(13 * Math.sin(slot / 6)) / 10,
        moisture_pct: 33 + i * 3 + Math.round(9 * Math.cos(slot / 7)) / 10, ec_us_cm: 320 + i * 50 + slot, ph: (68 + i + slot % 2) / 10 })
    })
    if (result !== 'reading') throw new Error('Invalid demo batch')
  }
  add(now - 600, { type: 'soil_end', batch, total: 40 })
  add(now - 500, { boot_id: 'ab120008', seq: 1, batch: 'ab12000800000001', slot: 0, total: 1, sampled_at: 0,
    time_valid: false, uptime_ms: 3000, valid: true, temperature_c: 18, moisture_pct: 0, ec_us_cm: 0, ph: 7 })
  if (lat != null) add(now, { type: 'location', event_id: '1234abcd-1', status: 'fix', utc: '20261202000000', lat_e6: Math.round(lat * 1e6), lon_e6: Math.round(lon * 1e6), hdop_x100: 120, sats_used: 7 })
}
const web = await startWeb({ config, store, broker, log: () => {} })
console.log(`仅本机演示 http://127.0.0.1:${web.port}/   用户名 admin   临时密码 ${password}`)
console.log(key ? '已加载天地图 Key：地图页显示天地图底图。' : '未设置 WS_TIANDITU_KEY：地图页显示离线坐标图。')
console.log('不连接任何真实板子；结束进程后，所有演示数据和账号失效。')

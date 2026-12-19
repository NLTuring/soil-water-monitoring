// Local-only unified UI preview. No MQTT listener, production DB, secrets or device identity.
import http from 'node:http'
import { randomBytes } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { Store } from '../lib/store.js'
import { hashPassword } from '../lib/auth.js'
import { dashboardHandler } from '../demo-site/lib/web-router.js'
import { createDemo, stations as virtualStations } from '../demo-site/demo/preview.mjs'

const port = 13419
const password = randomBytes(12).toString('hex')
const real = new Store(':memory:')
const simulationDir = fileURLToPath(new URL('../demo-site/.unified-preview-state/', import.meta.url))
mkdirSync(simulationDir, { recursive: true, mode: 0o700 })
const simulation = createDemo(new Store(join(simulationDir, 'simulation.sqlite')), password)
const realStation = { id: 'preview_field_offline', username: 'preview_field_offline', clientId: 'preview_field_offline',
  up: 'preview/field/up', down: 'preview/field/down', ack: 'preview/field/ack', g2: true,
  name: '现场站（离线预览）', region: '青岛', note: '仅用于查看真实站页面布局；没有现场数据或 MQTT 连接' }
const config = { web: { unifiedUi: true, host: '127.0.0.1', port, users: [{ username: 'admin', passwordHash: hashPassword(password), role: 'admin' }] },
  map: { venueFallback: { name: '青岛人工智能国际客厅', lat: 36.16, lon: 120.49, source: '项目默认近似坐标，未权威核实' } } }
const broker = { stations: { list: () => [realStation] }, aedes: { clients: {} } }
const handler = dashboardHandler({ config, store: real, broker, simulation: simulation.simulation,
  r2Adapter: { handleR2: async () => {}, r2Links: () => null, r2Page: () => false },
  locationSummary: () => '<p>现场站尚无真实定位上报。</p>', sampleSummary: () => '<p>现场站尚无真实采样任务。</p>', log: console.error })
const server = http.createServer(handler)
server.headersTimeout = 10000
server.requestTimeout = 15000
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve) })
console.log(`融合版网站：http://127.0.0.1:${port}/`)
console.log(`用户名：admin   临时密码：${password}`)
console.log('包含 17 个虚拟站和 1 个现场站离线预览；没有 MQTT、没有生产库、没有真实设备连接。按 Ctrl+C 停止。')
let stopping = false
async function stop () {
  if (stopping) return
  stopping = true
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
  simulation.store.close()
  real.close()
}
process.once('SIGINT', stop)
process.once('SIGTERM', stop)

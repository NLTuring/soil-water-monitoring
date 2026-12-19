// Isolated loopback-only launcher; never reads production configuration or databases.
import { randomBytes } from 'node:crypto'
import { mkdirSync, lstatSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { Store } from '../../ws-monitor/demo-site/lib/store.js'
import { createDemo as createFusionDemo } from '../../ws-monitor/demo-site/demo/preview.mjs'
import { startWeb } from '../../ws-monitor/demo-site/lib/web.js'

export function createLocalDemo (store, password, now = Date.now()) {
  const demo = createFusionDemo(store, password, now)
  demo.config.web.port = 13419
  demo.config.web.users[0].role = 'admin'
  // Prevent external map tile/key requests from the local demo.
  demo.config.map.tiandituKey = ''
  return demo
}

if (import.meta.main) {
  if (process.argv.length !== 2) throw Error('This demo accepts no paths or credentials')
  const dir = new URL('../.local-demo-state/', import.meta.url)
  const db = new URL('simulation.sqlite', dir)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!lstatSync(dir).isDirectory() || lstatSync(dir).isSymbolicLink()) throw Error('Invalid isolated demo directory')
  try {
    const f = lstatSync(db)
    if (!f.isFile() || f.isSymbolicLink() || f.nlink !== 1) throw Error('Invalid isolated demo database')
  } catch (error) { if (error.code !== 'ENOENT') throw error }
  const store = new Store(fileURLToPath(db))
  const password = randomBytes(12).toString('hex')
  try {
    const demo = createLocalDemo(store, password)
    const web = await startWeb({ ...demo, store })
    const timer = setInterval(() => {
      try { demo.tick(Date.now()) } catch (error) { clearInterval(timer); console.error('模拟入库已停止：', error.message) }
    }, 1000)
    console.log(`只限本机演示：http://127.0.0.1:${web.port}/ · 用户 demo · 临时密码 ${password}`)
    console.log('仅使用本地模拟数据，不启动 MQTT；按 Ctrl+C 停止。')
    let stopping = false
    async function stop () {
      if (stopping) return
      stopping = true
      clearInterval(timer)
      try { await web.close() } finally { store.close() }
    }
    process.on('SIGINT', stop)
    process.on('SIGTERM', stop)
  } catch (error) { store.close(); throw error }
}

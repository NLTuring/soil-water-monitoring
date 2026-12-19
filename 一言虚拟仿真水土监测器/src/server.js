// 本机服务：静态界面 + 状态/日志推送（SSE）+ 指令接口。
// 只监听 127.0.0.1；默认端口 8791（可用 --port 改）。不访问任何外部网络，除用户配置的 MQTT/HTTP 端点外。
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { loadConfig, saveLocalLink, ROOT, normalizeLink, linkFromLab } from './config.js'
import { VirtualDevice } from './sim/device.js'

const cfg = loadConfig()
const dev = new VirtualDevice(cfg, cfg.dataDir)
const UI_DIR = path.join(ROOT, 'src', 'ui')
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.stl': 'application/octet-stream',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.map': 'application/json',
}
const sse = new Set()

function send (res, status, body, headers = {}) {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': MIME['.json'], 'Cache-Control': 'no-store', ...headers })
  res.end(data)
}
function serveFile (res, base, rel) {
  const file = path.normalize(path.join(base, rel))
  if (!file.startsWith(base)) return send(res, 403, { error: 'forbidden' })
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(res, 404, { error: 'not_found' })
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' })
  fs.createReadStream(file).pipe(res)
}
async function readBody (req, max = 4 * 1024 * 1024) {
  const chunks = []
  let size = 0
  for await (const chunk of req) { size += chunk.length; if (size > max) throw new Error('body_too_large'); chunks.push(chunk) }
  return Buffer.concat(chunks)
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  const p = url.pathname
  try {
    if (p === '/api/state') return send(res, 200, dev.snapshot())
    if (p === '/api/config') return send(res, 200, cfg)
    if (p === '/api/manifest') return serveFile(res, path.join(ROOT, 'assets', 'models'), 'manifest.json')
    if (p === '/api/lab') {
      try { return send(res, 200, JSON.parse(fs.readFileSync(path.join(ROOT, 'config', 'lab.json'), 'utf8'))) } catch { return send(res, 200, null) }
    }
    if (p === '/api/logs') {
      const since = Number(url.searchParams.get('since') || 0)
      return send(res, 200, dev.events.filter(e => e.id > since).slice(-400))
    }
    if (p === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' })
      const replay = Number(url.searchParams.get('replay') || 0)
      if (replay) for (const ev of dev.events.slice(-replay)) res.write(`event: log\ndata: ${JSON.stringify(ev)}\n\n`)
      res.write(`event: state\ndata: ${JSON.stringify(dev.snapshot())}\n\n`)
      sse.add(res)
      req.on('close', () => sse.delete(res))
      return
    }
    if (p === '/api/cmd' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
      const r = await dev.command(body.name, body.args || {})
      return send(res, 200, r)
    }
    if (p === '/api/camera/frame' && req.method === 'POST') {
      const jpeg = await readBody(req, 2 * 1024 * 1024)
      dev.camera.setBrowserFrame(jpeg)
      return send(res, 200, { ok: true, bytes: jpeg.length })
    }
    if (p === '/api/link' && req.method === 'POST') {
      const body = JSON.parse((await readBody(req)).toString('utf8') || '{}')
      const link = normalizeLink({ ...cfg.link, ...(body.patch || {}) })
      if (body.persist) saveLocalLink(body.patch || {})
      Object.assign(cfg.link, link)
      await dev.command('link', { patch: link })
      return send(res, 200, { ok: true, link })
    }
    if (p === '/api/photo/thumb') {
      const id = Number(url.searchParams.get('id'))
      const t = dev.camera.thumbs.get(id)
      if (!t) return send(res, 404, { error: 'not_found' })
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' })
      return res.end(t.jpeg)
    }
    if (p === '/api/photo/jpeg') {
      const id = Number(url.searchParams.get('id'))
      const jpeg = dev.tf.readPhoto(id)
      if (!jpeg) return send(res, 404, { error: 'not_found' })
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' })
      return res.end(jpeg)
    }
    if (p.startsWith('/vendor/three/')) return serveFile(res, path.join(ROOT, 'node_modules', 'three'), p.slice('/vendor/three/'.length))
    if (p.startsWith('/assets/')) return serveFile(res, path.join(ROOT, 'assets'), p.slice('/assets/'.length))
    return serveFile(res, UI_DIR, p === '/' ? 'index.html' : p.slice(1))
  } catch (e) {
    return send(res, 500, { error: e.message })
  }
})

dev.on('event', ev => {
  const line = `event: log\ndata: ${JSON.stringify(ev)}\n\n`
  for (const res of sse) res.write(line)
})
const stateTimer = setInterval(() => {
  dev.uiOnline = sse.size > 0
  const line = `event: state\ndata: ${JSON.stringify(dev.snapshot())}\n\n`
  for (const res of sse) res.write(line)
}, 250)
const tickTimer = setInterval(() => dev.tick(50), 50)

// 实验站启动器会重写 config/lab.json（端口与密码每次随机）：文件变化时自动切换链路
const labFile = path.join(ROOT, 'config', 'lab.json')
let labMtime = 0
const labTimer = cfg.profile ? null : setInterval(async () => {
  try {
    const m = fs.statSync(labFile).mtimeMs
    if (m === labMtime) return
    labMtime = m
    const lab = JSON.parse(fs.readFileSync(labFile, 'utf8'))
    const patch = linkFromLab(lab)
    if (!patch) return
    if (cfg.link.mqttUrl === patch.mqttUrl && cfg.link.password === patch.password) return
    Object.assign(cfg.link, normalizeLink({ ...cfg.link, ...patch }))
    await dev.command('link', { patch: cfg.link })
    console.log(`已切换到实验站 ${patch.mqttUrl}（${lab.page}）`)
  } catch { /* 文件尚未就绪 */ }
}, 1500)

function openWindow (url) {
  // 优先用独立窗口（--app）打开；先试浏览器绝对路径，最后退回系统默认浏览器。
  const edge = path.join(process.env['ProgramFiles(x86)'] || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe')
  const chrome = path.join(process.env.ProgramFiles || '', 'Google', 'Chrome', 'Application', 'chrome.exe')
  for (const [cmd, arg] of [[edge, '--app=' + url], [chrome, '--app=' + url]]) {
    if (!cmd || !fs.existsSync(cmd)) continue
    try {
      const child = spawn(cmd, [arg], { detached: true, stdio: 'ignore' })
      child.on('error', () => {})
      child.unref()
      return cmd
    } catch { /* 试下一个 */ }
  }
  try {
    const child = spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' })
    child.on('error', () => {})
    child.unref()
    return 'default browser'
  } catch { return null }
}
server.listen(cfg.server.port, cfg.server.host, async () => {
  const url = `http://${cfg.server.host}:${cfg.server.port}/`
  console.log(`一言虚拟仿真水土监测器 已启动：${url}`)
  console.log(`设备 ${cfg.link.deviceId} → ${cfg.link.mqttUrl}（${cfg.link.mode}${cfg.link.permits ? '，许可模式' : ''}${cfg.profile ? '，配置档 ' + cfg.profile : ''}），时间倍率 ${cfg.sim.timeScale}×`)
  if (cfg.sim.autoPowerOn !== false) await dev.powerOn()
  if (cfg.server.open) {
    const via = openWindow(url)
    console.log(via ? `已用 ${via} 打开窗口；若未弹出请手动访问 ${url}` : `未能自动打开窗口，请手动访问 ${url}`)
  }
})

async function shutdown () {
  clearInterval(stateTimer); clearInterval(tickTimer); if (labTimer) clearInterval(labTimer)
  for (const res of sse) res.end()
  await dev.powerCut().catch(() => {})
  server.close(() => process.exit(0))
  setTimeout(() => process.exit(0), 1500).unref()
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

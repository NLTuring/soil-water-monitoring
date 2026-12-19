// Protected dashboard routes. Registry and R2 mutations share the same form checks.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { verifyPassword } from './auth.js'
import { webRole } from './config.js'
import { renderDashboard, renderHistory, renderProvisioned } from './dashboard.js'
import { regionTrend, operationsSnapshot, lastUplinkAt } from './analytics.js'
import { stationHistory, stationBatches, locationHistory } from './history.js'
import { handleR2, r2Links, r2Page } from './r2-web.js'

const pages = new Map(Object.entries({ '/': 'overview', '/station': 'detail', '/history': 'history', '/stations': 'stations', '/map': 'map', '/region': 'region', '/ops': 'ops' }))
// Display preference only. The return path is restricted to dashboard pages.
const THEMES = ['light', 'dark', 'auto']
function themeOf (req) {
  const m = /(?:^|;\s*)ws_theme=(light|dark|auto)(?:;|$)/.exec(req.headers.cookie || '')
  return m ? m[1] : 'auto'
}
function safeBack (value) {
  try {
    const u = new URL(value || '/', 'http://localhost')
    return u.origin === 'http://localhost' && (pages.has(u.pathname) || r2Page(u.pathname)) ? u.pathname + u.search : '/'
  } catch { return '/' }
}
const escape = v => String(v).replace(/[&<>"']/g, c => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[c]))
function sameOrigin (req) {
  try {
    const source = new URL(req.headers.origin)
    return ['http:', 'https:'].includes(source.protocol) && source.host === req.headers.host && source.origin === req.headers.origin
  } catch { return false }
}
async function formData (req) {
  const chunks = []; let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > 8192) throw Object.assign(new Error('表单过大'), {statusCode:413, formError:true})
    chunks.push(chunk)
  }
  const f = new URLSearchParams(Buffer.concat(chunks).toString('utf8'))
  for (const k of f.keys()) if (f.getAll(k).length !== 1) throw Object.assign(new Error('重复字段'), {statusCode:400, formError:true})
  return f
}

// Fixed allow-list of browser assets; no path from the URL reaches the file system.
const leaflet = dirname(createRequire(import.meta.url).resolve('leaflet/package.json'))
const assets = new Map([
  ['/static/leaflet.js', [join(leaflet, 'dist/leaflet.js'), 'text/javascript; charset=utf-8']],
  ['/static/leaflet.css', [join(leaflet, 'dist/leaflet.css'), 'text/css; charset=utf-8']],
  ['/static/map-client.js', [fileURLToPath(new URL('./map-client.js', import.meta.url)), 'text/javascript; charset=utf-8']]
].map(([path, [file, type]]) => [path, { body: readFileSync(file), type }]))
const LOCKED = "default-src 'none'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
// Only the map page runs scripts (same-origin files only) and loads Tianditu tiles.
const MAP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://*.tianditu.gov.cn; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"

export function dashboardHandler ({ config, store, broker, log, locationSummary, sampleSummary }) {
  const users = new Map((config.web.users || []).map(u => [u.username, u]))
  const mapKey = config.map?.tiandituKey || null
  const key = randomBytes(32)
  const token = (user, host, slot) => createHmac('sha256', key).update(JSON.stringify([user, host, slot])).digest('hex')
  const interval = () => Math.floor(Date.now() / 1800000)
  return async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cache-Control', 'no-store')
    // Keep same-origin form POSTs verifiable, but send no referrer off-site.
    res.setHeader('Referrer-Policy', 'same-origin')
    res.setHeader('Content-Security-Policy', LOCKED)
    const html = (code, body) => res.writeHead(code, { 'Content-Type': 'text/html; charset=utf-8' }).end(body)
    const json = obj => res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(obj))
    const error = (code, msg) => html(code, `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>水土监测</title><h1>请求未完成</h1><p>${escape(msg)}</p><p><a href="/stations">返回站点管理</a></p></html>`)
    try {
      const m = /^Basic ([A-Za-z0-9+/=]+)$/.exec(req.headers.authorization || '')
      const text = m ? Buffer.from(m[1], 'base64').toString('utf8') : ''
      const i = text.indexOf(':'); const user = i >= 0 && users.get(text.slice(0,i))
      if (!user || !(await verifyPassword(text.slice(i+1), user.passwordHash))) return res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="ws-monitor", charset="UTF-8"' }).end()
      const isAdmin = webRole(user) === 'admin'
      const url = new URL(req.url, 'http://localhost'); const path = url.pathname
      const checkedForm = async (identity = user.username) => {
        const reject = (statusCode, message) => { throw Object.assign(new Error(message), { statusCode, formError: true }) }
        if (!sameOrigin(req)) reject(403, '必须从本站表单提交')
        if (!/^application\/x-www-form-urlencoded(?:;|$)/i.test(req.headers['content-type'] || '')) reject(415, '仅接受网页表单')
        if (Number(req.headers['content-length']) > 8192) reject(413, '表单过大')
        const f = await formData(req); const supplied = f.get('csrf') || ''; const slot = interval()
        if (!/^[a-f0-9]{64}$/.test(supplied) || ![slot,slot-1].some(n => timingSafeEqual(Buffer.from(supplied), Buffer.from(token(identity, req.headers.host, n))))) reject(403, '表单已失效，请刷新后重新提交')
        return f
      }
      if (broker.r2 && (r2Page(path) || path.startsWith('/api/v1/stations/'))) {
        const identity = id => [user.username, 'r2', id]
        return await handleR2({ req, res, url, broker, user, isAdmin, log, html, theme: themeOf(req),
          csrf: id => token(identity(id), req.headers.host, interval()), form: id => checkedForm(identity(id)) })
      }
      if (req.method === 'POST') {
        if (path !== '/stations/create' && path !== '/stations/edit') return error(404, '没有此操作')
        if (!isAdmin) return error(403, '需要管理员身份且必须从本站表单提交')
        const f = await checkedForm()
        const data = { name: f.get('name'), region: f.get('region'), note: f.get('note') ?? '' }
        if (path === '/stations/create') return html(201, renderProvisioned({ ...broker.stations.create({ id:f.get('id'), ...data }), theme: themeOf(req) }))
        broker.stations.edit(f.get('stationId'), data)
        return res.writeHead(303, { Location: '/stations' }).end()
      }
      if (req.method !== 'GET') return error(405, '不支持该请求方法')
      if (path === '/theme') {
        const set = url.searchParams.get('set')
        if (!THEMES.includes(set)) return error(400, '未知显示模式')
        return res.writeHead(303, { Location: safeBack(url.searchParams.get('back')), 'Set-Cookie': `ws_theme=${set}; Path=/; Max-Age=31536000; SameSite=Lax; HttpOnly` }).end()
      }
      const theme = themeOf(req)
      const asset = assets.get(path)
      if (asset) return res.writeHead(200, { 'Content-Type': asset.type, 'Cache-Control': 'private, max-age=3600' }).end(asset.body)
      const stations = broker.stations.list(); const region = url.searchParams.get('region') || ''
      const period = url.searchParams.get('period') || '24h'; const stationId = url.searchParams.get('id'); const deviceId = url.searchParams.get('device')
      const active = pages.get(path)
      if (active === 'region' && !['24h','7d','30d'].includes(period)) return error(400, '未知统计时段')
      if (active === 'detail' && !stations.some(d => d.id === stationId)) return error(404, '找不到站点')
      if (active === 'history' || path === '/api/history' || path === '/api/batches') {
        const station = stations.find(s => s.id === deviceId)
        if (!station) return error(404, '找不到站点')
        if (path === '/api/batches') return json(stationBatches(store, deviceId, url.searchParams))
        const history = stationHistory(store, deviceId, url.searchParams)
        if (path === '/api/history') return json(history)
        const batches = stationBatches(store, deviceId, url.searchParams)
        return html(200, renderHistory({ station, history, batches, isAdmin, theme, back: path + url.search }))
      }
      if (active === 'map' && mapKey) res.setHeader('Content-Security-Policy', MAP)
      if (active) return html(200, renderDashboard({ config, store, broker, stations, active, region, period, stationId, isAdmin, mapKey, theme, back: path + url.search,
        locations: active === 'detail' && stations.some(d => d.id === stationId && d.g2 !== false)
          ? locationHistory(store, stationId, url.searchParams) : null,
        r2: active === 'detail' && broker.r2 ? r2Links(broker.r2, user, stationId) : null,
        csrfToken: isAdmin && active === 'stations' ? token(user.username, req.headers.host, interval()) : '', locationSummary, sampleSummary,
        lastUplinkAt: id => lastUplinkAt(store, id), trend: active === 'region' ? regionTrend(store, stations.filter(d => !region || d.region === region).map(d=>d.id), period) : null,
        ops: active === 'ops' ? operationsSnapshot(store, config) : null }))
      if (path === '/api/location-task') {
        if (!stations.some(d => d.id === deviceId && d.g2 !== false)) return res.writeHead(404).end()
        return json(store.latestLocationTask(deviceId))
      }
      if (path === '/api/readings') {
        if (!stations.some(d => d.id === deviceId)) return res.writeHead(404).end()
        const limit = Math.min(Math.max(Math.trunc(Number(url.searchParams.get('limit'))) || 100, 1), 1000)
        return json(store.latestReadings(deviceId, limit))
      }
      return error(404, '页面不存在')
    } catch (err) {
      if (err.formError || [400,404,409,413].includes(err.statusCode)) return error(err.statusCode, err.message)
      log('web request failed'); return error(500, '服务暂时无法处理请求')
    }
  }
}

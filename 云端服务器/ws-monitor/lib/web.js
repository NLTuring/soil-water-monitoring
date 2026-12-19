// Authenticated monitoring dashboard. Listens on 127.0.0.1 only; reach it through an SSH
// tunnel now, later through the owner's cloudflared. HTTP Basic login is
// checked even on loopback because cloudflared forwards public traffic there.
import http from 'node:http'
import { dashboardHandler } from './web-router.js'
import { dashboardHandler as unifiedDashboardHandler } from '../demo-site/lib/web-router.js'
import { handleR2, r2Links, r2Page } from './r2-web.js'
import { mapEligible } from './store.js'
function escape (s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}

function time (ms) {
  return new Date(ms).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })
}

export function locationSummary (location) {
  if (!location) return '<p>定位：尚无上报</p>'
  const { latest, lastFix } = location
  const status = latest.status === 'fix' ? '已定位 (fix)' : `未定位 (no_fix) · ${escape(latest.reason)}`
  const observed = latest.status === 'fix' ? ` · 观测 UTC ${escape(latest.utc)}` : ''
  const note = latest.status !== 'fix' || latest.event_id === lastFix?.event_id ? '' : !mapEligible(latest)
    ? ' · 时间或数据待核对，仅列历史' : latest.utc === lastFix?.utc ? ' · 同秒定位，保留先入库点' : ' · 较早观测补传，地图未变'
  const summary = `<p>最近入库的定位终态 · ${status} · ${escape(latest.event_id)}${observed} · 接收时间 ${time(latest.received_at)}${note}</p>`
  if (!lastFix) return summary + '<p>无有效定位记录</p>'
  return summary + `<p>最近有效定位 (WGS-84)：纬度 ${(lastFix.lat_e6 / 1e6).toFixed(6)}°，经度 ${(lastFix.lon_e6 / 1e6).toFixed(6)}°` +
    ` · UTC ${escape(lastFix.utc)} · HDOP ${(lastFix.hdop_x100 / 100).toFixed(2)} · 使用卫星 ${lastFix.sats_used} · ${escape(lastFix.event_id)} · 接收时间 ${time(lastFix.received_at)}</p>`
}

export function sampleSummary (task) {
  if (!task) return '<p>尚无采样任务</p>'
  const result = task.final ? `最终结果 ${escape(task.final.status)} · 接收时间 ${time(task.final.received_at)}` : '尚未收到最终结果'
  const summary = `<p>任务 ${escape(task.event_id)} · 首次接收 ${time(task.first_received_at)} · ${result}</p>` +
    `<p>已收到 ${task.received_count}/12 · 有效样本 ${task.valid_count}</p>`
  if (!task.received_count) return summary + '<p>无过程样本记录</p>'
  const rows = task.samples.map(s => {
    const fix = s.status === 'fix'
      ? `纬度 ${(s.lat_e6 / 1e6).toFixed(6)}°，经度 ${(s.lon_e6 / 1e6).toFixed(6)}° · HDOP ${(s.hdop_x100 / 100).toFixed(2)} · 使用卫星 ${s.sats_used}` : ''
    return `<tr><td>${s.index}</td><td>${s.elapsed_s}</td><td>${time(s.received_at)}</td><td>${s.status}</td><td>${escape(s.utc)}</td><td>${fix}</td></tr>`
  })
  return summary + '<table><tr><th>序号</th><th>经过时间 (秒)</th><th>接收时间</th><th>状态</th><th>UTC</th><th>样本定位 (WGS-84)</th></tr>' + rows.join('') + '</table>'
}

export async function startWeb ({ config, store, broker, simulation = null, log = console.log }) {
  const handler = config.web?.unifiedUi === true ? unifiedDashboardHandler : dashboardHandler
  const server = http.createServer(handler({ config, store, broker, log, locationSummary, sampleSummary,
    ...(config.web?.unifiedUi === true ? {
      simulation,
      r2Adapter: { handleR2, r2Links, r2Page }
    } : {}) }))
  server.headersTimeout = 10000
  server.requestTimeout = 15000

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.web.port, config.web.host, resolve)
  })
  log(`web listening ${config.web.host}:${server.address().port}`)
  return {
    server,
    port: server.address().port,
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()) })
  }
}

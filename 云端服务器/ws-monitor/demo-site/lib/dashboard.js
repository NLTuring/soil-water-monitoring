// Server-rendered dashboard. Interactive field controls are confined to the demo.
import { readFileSync } from 'node:fs'
import { latestObservations, localInput } from './history.js'
import { regionTrend } from './analytics.js'
import { fieldView, fieldData, icon, metrics } from './field.js'

const css = readFileSync(new URL('./dashboard.css', import.meta.url), 'utf8')
const fieldCss = readFileSync(new URL('./field.css', import.meta.url), 'utf8')
const pages = {
  overview: ['/', '监测总览', '按城市对照各站最新的土壤观测。', '站网图志'],
  map: ['/map', '站点地图', '按最近一次正式有效定位查看站点分布。', '空间分布'],
  region: ['/region', '区域趋势', '读数变化、时段分布与来源构成。', '土壤观测图志'],
  ops: ['/ops', '运行维护', '检查存储保留策略、数据分层预览与消息服务限额。', '系统运维'],
  stations: ['/stations', '站点管理', '查阅站点档案、所属区域与接入状态。', '站点名录'],
  detail: ['/station', '站点详情', '站点档案、土壤读数与定位记录。', '站点档案']
}
const themes = { light: '浅色', dark: '深色', auto: '自动' }
const logo = `<svg class="brand-mark" viewBox="0 0 48 44" aria-hidden="true">
  <circle cx="31" cy="12" r="8" fill="#eca842"/>
  <path fill="#a2c766" d="M1 28C8 15 20 10 31 18l14 10-18 8z"/>
  <path fill="none" stroke="currentColor" stroke-width="3.2" stroke-linecap="round" d="M3 24c14-12 25 2 40 1M2 30c16-9 25 7 43 1M6 36c11-4 17 8 32 3M10 15c5-4 9-6 12-6"/>
</svg>`
const periods = { '24h': '近 24 小时', '7d': '近 7 天', '30d': '近 30 天' }
const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
const h = v => String(v ?? '').replace(/[&<>"']/g, c => entities[c])
const num = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })
const number = n => Number.isFinite(n) ? num.format(n) : '—'
const clock = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
const time = n => Number.isFinite(n) && Math.abs(n) <= 8.64e15 ? clock.format(n) : '—'
const href = (path, params = {}) => {
  const q = new URLSearchParams(Object.entries(params).filter(([, v]) => v != null && v !== ''))
  return h(path + (q.size ? '?' + q : ''))
}
const historyHref = (device, params = {}) => href('/history', { device, ...params })
const observationLabel = r => r.time_source === 'legacy' ? `旧版接收 ${time(r.received_at)}` :
  r.time_source === 'unset' ? `未校时 · 开机后 ${r.uptime_ms} ms` : time(r.observed_at)
const stationHref = id => href('/station', { id })
const stationLink = s => `<a class="listlink" href="${stationHref(s.id)}">${h(s.name || s.id)}</a><small>${h(s.id)}</small>`
const tag = (label, type = '') => `<span class="tag ${type}">${h(label)}</span>`
const onlineTag = yes => yes ? tag('在线', 'ok') : tag('离线')
const empty = text => `<p class="empty">${h(text)}</p>`
const metric = (label, value, caption) => `<div class="metric"><span>${h(label)}</span><b>${h(value)}</b><small>${h(caption)}</small></div>`
const valueUnit = (value, unit) => `${number(value)}${unit ? `<small class="readout-unit">${h(unit)}</small>` : ''}`
const readingValue = (r, key) => r?.valid ? r[key] : null
const fold = (title, body) => `<details class="fold"><summary>${h(title)}</summary><div class="fold-body">${body}</div></details>`
const head = (title, sub) => `<div class="head"><div><h2>${h(title)}</h2>${sub ? `<p class="hint">${h(sub)}</p>` : ''}</div></div>`
const panel = (title, sub, body) => `<section class="panel">${head(title, sub)}${body}</section>`
// table cells are markup built by the caller; headers are always plain text.
function table (headers, rows, none = '暂无记录') {
  if (!rows.length) return empty(none)
  return `<div class="scroller"><table><thead><tr>${headers.map(v => `<th scope="col">${h(v)}</th>`).join('')}</tr></thead><tbody>${rows.map(row => `<tr>${row.map(v => `<td>${v}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`
}
const definitions = pairs => `<dl>${pairs.map(([k, v]) => `<dt>${h(k)}</dt><dd>${h(v ?? '—')}</dd>`).join('')}</dl>`
function themeSwitch (theme, back) {
  return `<details class="theme"><summary aria-label="显示模式：${themes[theme]}" title="切换显示模式">${icon(theme)}${icon('down')}</summary><div>${Object.entries(themes).map(([key, text]) =>
    `<a href="${href('/theme', { set: key, back })}"${key === theme ? ' aria-current="true"' : ''}>${icon(key)}${text}</a>`).join('')}</div></details>`
}
function frame ({ active, title, body, isAdmin, mode, filters = {}, confidential = false, mapAssets = false, theme = 'auto', back = '/', view = '', demo = false, unified = false, stationSource = '' }) {
  if (!Object.hasOwn(themes, theme)) theme = 'auto'
  const compact = { overview: '总览', map: '地图', region: '趋势', ops: '运维', stations: '站点' }
  const nav = Object.entries(pages).filter(([key]) => key !== 'detail').map(([key, [path, text]]) => {
    const current = key === active || (key === 'stations' && active === 'detail')
    return `<a href="${href(path, key === 'ops' ? {} : { region: filters.region, period: key === 'region' ? filters.period : null, metric: key === 'region' ? filters.metric : null })}" aria-label="${text}"${current ? ' aria-current="page"' : ''}><span>${text}</span><span class="nav-short">${compact[key]}</span></a>`
  }).join('')
  const source = demo ? `<span class="source-note" role="note">${icon('flask')}模拟数据<span>非现场实测</span></span>` : unified ? `<span class="source-note" role="note">${icon('flask')}真实 + 模拟<span>模拟站有明确标识</span></span>` : `<span class="mode">${h(mode || (isAdmin ? '管理视图' : '只读视图'))}</span>`
  const playback = demo && ['overview', 'region', 'detail', 'stations', 'ops', 'history'].includes(view)
  return `<!doctype html><html lang="zh-CN" data-theme="${theme}" data-zcode-design><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${confidential ? '<meta name="referrer" content="no-referrer">' : ''}<title>${h(title)} · 水土监测</title><style>${css}${view === 'overview' ? fieldCss : ''}</style>${mapAssets ? '<link rel="stylesheet" href="/static/leaflet.css">' : ''}</head><body${view ? ` data-view="${h(view)}"` : ''}${stationSource ? ` data-source="${h(stationSource)}"` : ''}><a class="skip" href="#main">跳到内容</a>
    <header class="console-bar"><div class="wrap console-bar-inner"><a class="brand" href="/">${logo}<strong>水土监测平台</strong></a><nav aria-label="主导航">${nav}</nav><div class="tools">${source}${confidential ? '' : themeSwitch(theme, back)}</div></div></header>
    <main id="main">${body}</main><footer><span>${demo ? '只读演示 · MQTT 未接入' : unified ? '真实探针 + 虚拟演示' : '水土信息检测系统'}</span><span>北京时间（UTC+8） · GNSS 原始时间为 UTC</span></footer>${mapAssets ? `<script src="/static/leaflet.js"></script>${demo || (unified && active === 'map') ? '<script src="/static/terrain.js?v=station-columns-3"></script>' : ''}<script src="/static/map-client.js?v=unified-analysis-1"></script>` : ''}${demo || (unified && active === 'overview') ? '<script src="/static/field-client.js?v=live-5s-1"></script>' : ''}</body></html>`
}
function filtersForm (active, stations, region, period, metricKey) {
  const regions = [...new Set(stations.map(s => s.region).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-CN'))
  const option = (v, text, selected) => `<option value="${h(v)}"${selected ? ' selected' : ''}>${h(text)}</option>`
  const report = active === 'overview' || active === 'region'
  const isRegion = active === 'region'
  const selected = isRegion && metricKey !== metrics[0][0] ? metricKey : null
  const reset = report && (region || (isRegion && period !== '24h')) ? `<a class="filter-reset" href="${href(pages[active][0], { metric: selected })}">重置筛选</a>` : ''
  const unknown = region && !regions.includes(region) ? option(region, '未知区域', true) : ''
  return `<form class="filters${report ? ' report-filters' : ''}" method="get" action="${pages[active][0]}">
    ${selected ? `<input type="hidden" name="metric" value="${h(selected)}">` : ''}<label>所属区域<select name="region">${option('', '全部区域', !region)}${regions.map(r => option(r, r, region === r)).join('')}${unknown}</select></label>${isRegion ? `<label>观测周期<select name="period">${Object.entries(periods).map(([v, text]) => option(v, text, period === v)).join('')}</select></label>` : ''}<button type="submit">应用筛选</button>${reset}</form>`
}
function fixPoint (location) {
  const f = location?.lastFix
  if (!f || !Number.isInteger(f.lat_e6) || !Number.isInteger(f.lon_e6) || Math.abs(f.lat_e6) > 90e6 || Math.abs(f.lon_e6) > 180e6 || (f.status && f.status !== 'fix')) return null
  return { lat: f.lat_e6 / 1e6, lon: f.lon_e6 / 1e6 }
}
function signals (s, location, ctx) {
  if (s.g2 === false) return '<p class="hint">本站未启用 G2 定位上报。</p>'
  // Internal web.js helpers return HTML; their interpolations are escaped or validated numbers.
  const history = ctx.locations ? '<a href="#locations">查看定位历史</a>' : `<a href="${stationHref(s.id)}#locations">查看定位历史</a>`
  return `<h3>正式定位</h3>${ctx.locationSummary(location)}${history}<h3>最近采样任务（按首次接收顺序）</h3><div class="scroller">${ctx.sampleSummary(ctx.store.latestLocationTask(s.id))}</div>`
}
function positionHistory (s, location, history) {
  if (!history) return ''
  const { rows, page, pages: count, snapshot, total } = history
  const current = location?.lastFix
  const navigation = pageLinks(page, count, gpsPage => href('/station', { id: s.id, gpsPage, gpsSnapshot: snapshot }), 'locations')
  const records = rows.map(r => {
    const fix = r.status === 'fix'
    const label = !r.status ? '等待终态' : !fix ? `未定位 · ${r.reason}` : !r.eligible ? '待核对 · 仅历史' :
      r.event_id === current?.event_id ? '当前地图点' : r.utc === current?.utc ? '同秒记录' : '历史有效点'
    const coordinates = fix && Number.isInteger(r.lat_e6) && Number.isInteger(r.lon_e6)
      ? `${(r.lat_e6 / 1e6).toFixed(6)}°, ${(r.lon_e6 / 1e6).toFixed(6)}°` : '—'
    return [h(r.event_id), time(r.first_received_at), `${r.samples}/12`, tag(label, r.event_id === current?.event_id ? 'ok' : ''),
      h(r.utc || '—'), coordinates, time(r.received_at)]
  })
  const heading = `共 ${total} 个任务，按云端首次接收倒序。翻页保留原任务范围，样本和结果随补传更新。地图只取观测 UTC 最新的正式有效点，同秒保留先入库点。`
  return `<div id="locations">${panel('定位历史', heading, `<div class="actions"><a href="${stationHref(s.id)}#locations">刷新任务范围</a></div>` +
    table(['事件号', '首次接收', '样本', '定位结果', '观测 UTC', '纬度、经度', '终态接收'], records, '尚无定位任务。') + navigation)}</div>`
}
function stationRow ({ s, r }, ctx) {
  const state = r && (!r.valid || metrics.some(([key]) => !Number.isFinite(r[key]))) ? readingState(r) : ''
  return `<li class="station-row"><div class="station-identity">${stationLink(s)}${s._source === 'virtual' ? tag('模拟站 · 非现场', 'warn') : ctx.demo ? '' : onlineTag(ctx.online(s))}</div>
    <div class="station-observed"><span class="compact-label">观测时间</span>${r ? h(observationLabel(r)) : '暂无读数'}${state}</div>
    <dl class="station-readings">${metrics.map(([key, label, unit]) => `<div><dt>${h(label)}</dt><dd>${valueUnit(readingValue(r, key), unit)}</dd></div>`).join('')}</dl></li>`
}

function overview (list, ctx, controls) {
  const views = list.map(s => ({ s, r: latestObservations(s._source === 'virtual' ? ctx.simulation.store : ctx.store, s.id, 1)[0] }))
  const groups = new Map()
  for (const v of views) {
    const region = v.s.region || ''
    if (!groups.has(region)) groups.set(region, [])
    groups.get(region).push(v)
  }
  const sections = [...groups].sort(([a], [b]) => !a ? 1 : !b ? -1 : a.localeCompare(b, 'zh-CN')).map(([region, stations]) =>
    `<section class="station-group"><h3>${h(region || '未分区')}<small>${number(stations.length)} 站</small></h3>
    <ul>${stations.map(v => stationRow(v, ctx)).join('')}</ul></section>`).join('')
  if (ctx.demo || ctx.unified) {
    const data = views.map(({ s, r }) => {
      const source = s._source === 'virtual' ? ctx.simulation.store : ctx.store
      const { buckets } = regionTrend(source, [s.id], '24h')
      return { id:s.id,name:(s.name||s.id).replace(/（模拟）$/,''),region:s.region||'',simulated:s._source==='virtual',
        at:r?.observed_at??null,valid:Boolean(r?.valid),values:metrics.map(([key])=>r?.valid&&Number.isFinite(r[key])?r[key]:null),
        timestamps:buckets.map(b=>b.at),series:metrics.map(([key])=>buckets.map(b=>b[key]==null?null:+b[key].toFixed(3))) }
    })
    return fieldView(data, controls, sections, { h, stationHref, time, valueUnit, inertJson })
  }
  return `<div class="metrics report-metrics">${metric('站点数量', number(list.length), ctx.region || '全部区域')}${metric('有读数站点', number(views.filter(v => v.r).length), '以带时间的土壤记录为准')}${metric('当前在线', number(list.filter(s => ctx.online(s)).length), '按站点 MQTT 会话')}</div>
    <section class="panel"><div class="section-intro"><h2>最新站点观测</h2></div>
    <div class="station-index">${sections || empty('筛选范围内没有站点。')}</div></section>`
}

// Cut the longitude axis at its largest empty arc, not at ±180°. Keep true
// positions; nearby points share a numbered marker with a linked member list.
function distribution (list, ctx) {
  const fallback = ctx.venue
  const views = list.map(s => {
    const source = s._source === 'virtual' ? ctx.simulation.store : ctx.store
    const loc = s.g2 === false ? null : source.latestLocation(s.id)
    const actual = fixPoint(loc)
    const useFallback = !actual && s.g2 !== false && s._source !== 'virtual'
    return { s, loc, p: actual || (useFallback ? { lat: fallback.lat, lon: fallback.lon } : null), fallback: useFallback }
  })
  const known = views.filter(v => v.p), groups = []
  let map = empty('没有可绘制的正式有效定位。不会以过程样本或默认坐标代替。')
  if (known.length) {
    const sorted = known.map(v => (v.p.lon + 360) % 360).sort((a, b) => a - b)
    let gap = -1, start = sorted[0]
    sorted.forEach((x, i) => {
      const next = sorted[(i + 1) % sorted.length] + (i + 1 === sorted.length ? 360 : 0)
      if (next - x > gap) { gap = next - x; start = sorted[(i + 1) % sorted.length] }
    })
    const spanX = Math.max(0, 360 - gap)
    const [south, north] = known.reduce(([a, b], v) => [Math.min(a, v.p.lat), Math.max(b, v.p.lat)], [90, -90])
    const extentX = Math.min(360, Math.max(0.002, spanX * 1.16)), west = start + (spanX - extentX) / 2
    const extentY = Math.min(180, Math.max(0.002, (north - south) * 1.23)), bottom = Math.max(-90, Math.min(90 - extentY, (north + south - extentY) / 2))
    const left = 120, top = 30, width = 710, height = 232
    const lonLabel = v => ((v + 540) % 360 - 180).toFixed(extentX < 1 ? 4 : 2) + '°'
    let grid = ''
    for (let i = 0; i <= 4; i++) {
      const x = left + width * i / 4, y = top + height * i / 4
      grid += `<line class="gridline" x1="${x}" y1="${top}" x2="${x}" y2="${top + height}"/><line class="gridline" x1="${left}" y1="${y}" x2="${left + width}" y2="${y}"/><text x="${x}" y="284" text-anchor="middle">${lonLabel(west + extentX * i / 4)}</text><text x="112" y="${y + 4}" text-anchor="end">${(bottom + extentY * (1 - i / 4)).toFixed(extentY < 1 ? 4 : 2)}°</text>`
    }
    for (const v of known) {
      const delta = (((v.p.lon + 360) % 360) - start + 360) % 360
      const x = left + width * (start + delta - west) / extentX, y = top + height * (1 - (v.p.lat - bottom) / extentY)
      let g = groups.find(g => Math.hypot(g.x - x, g.y - y) < 36)
      if (!g) { g = { x, y, members: [], n: groups.length + 1 }; groups.push(g) }
      g.members.push(v); v.group = g.n
    }
    const marks = groups.map(g => {
      const target = g.members.length === 1 ? stationHref(g.members[0].s.id) : `#cluster-${g.n}`
      const label = g.members.length === 1 ? g.members[0].s.name || g.members[0].s.id : `${g.members.length} 个相邻站点，查看成员`
      return `<a href="${target}" aria-label="${h(label)}"><title>${h(label)}</title><circle class="mark" cx="${g.x}" cy="${g.y}" r="15"/><text class="number" x="${g.x}" y="${g.y + 4}" text-anchor="middle">${g.n}</text></a>`
    }).join('')
    map = `<p class="map-directions">纬度 / 北 ↑<span>经度 / 东 →</span></p><div class="map-scroll"><svg class="plot" viewBox="0 0 880 307" role="group" aria-label="WGS-84 站点分布，编号对应下方站点索引">${grid}${marks}</svg></div><p class="axisnote">点击单站编号进入档案；相邻站点共用编号，点击后转到站点索引。坐标轴独立缩放，不表示实际距离。</p>`
  }
  const first = new Set()
  const rows = [...known].sort((a, b) => a.group - b.group).map(v => {
    const target = !first.has(v.group) ? ` id="cluster-${v.group}"` : ''; first.add(v.group)
    const state = !v.loc?.lastFix ? tag('场馆默认位置 · 无设备定位', 'warn') :
      v.loc.latest?.status === 'no_fix' ? tag('最近未定位 · 保留历史点', 'warn') :
      v.loc.latest?.event_id !== v.loc.lastFix.event_id ? tag('已保留原地图点') : tag('有效定位', 'ok')
    const fixUtc = v.loc?.lastFix?.utc ?? '无设备定位'
    return [`<span${target}>${v.group}</span>`, stationLink(v.s), h(v.s.region || '未分区'), `${v.p.lat.toFixed(6)}°`, `${v.p.lon.toFixed(6)}°`, h(fixUtc), state]
  })
  const unknown = views.filter(v => !v.p)
  const top = ctx.mapKey
    ? panel('天地图', `已定位 ${known.length} 站 / 未绘制 ${unknown.length} 站 · 底图来源：天地图（国家地理信息公共服务平台）`, tiandituMap(known, ctx))
    : panel('离线坐标图', `WGS-84 · 已定位 ${known.length} 站 / 未绘制 ${unknown.length} 站 · 无第三方底图（未配置天地图 Key）`, map)
  return top + panel('站点索引', '按正式有效点的观测 UTC 选取最新坐标。补传旧点和过程样本不移动地图标记。', table(['图上编号', '站点', '区域', '纬度', '经度', '定位 UTC', '状态'], rows, '尚无有效坐标。')) + (unknown.length ? panel('未绘制站点', '定位未知或未启用的站点不出现在图上。', table(['站点', '区域', '原因'], unknown.map(v => [stationLink(v.s), h(v.s.region || '未分区'), v.s.g2 === false ? '未启用定位' : v.loc?.latest?.status === 'no_fix' ? h(v.loc.latest.reason || '最近未定位') : '尚无正式有效定位']))) : '')
}

// JSON inside <script type="application/json"> must not contain "<", or a
// station name such as "</script>" could end the block. Escape it and the
// line separators that some parsers treat as newlines.
const inertJson = v => JSON.stringify(v).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
function tiandituMap (known, ctx) {
  const stations = known.map(v => {
    const sourceStore = v.s._source === 'virtual' ? ctx.simulation.store : ctx.store
    const r = latestObservations(sourceStore, v.s.id, 1)[0]
    const lines = [
      `区域：${v.s.region || '未分区'}`,
      `连接：${v.fallback ? '无设备定位 · 场馆默认位置' : v.s._source === 'virtual' ? '模拟设备' : ctx.online(v.s) ? '在线' : '离线'}`,
      `坐标 (WGS-84)：${v.p.lat.toFixed(6)}°, ${v.p.lon.toFixed(6)}°`,
      `定位 UTC：${v.fallback ? '无设备有效定位；显示场馆默认位置' : (v.loc?.lastFix?.utc ?? '—')}`,
      r ? `最近读数 ${observationLabel(r)}：` + (r.valid ? metrics.map(([k, label, unit]) => `${label} ${number(r[k])}${unit}`).join('，') : '无效读数') : '最近读数：无'
    ]
    if (v.fallback) lines.push(`位置来源：${ctx.venue.name}（${ctx.venue.source}，非GNSS结果）`)
    if (v.s._source === 'virtual') lines.push('模拟站点 · 非现场实测')
    return { id: v.s.id, region: v.s.region || '', source: v.fallback ? 'venue-default-approximate' : v.s._source === 'virtual' ? 'simulated' : 'gnss-fix', observedAt: r?.observed_at ?? null, valid: Boolean(r?.valid), ...Object.fromEntries(metrics.map(([k]) => [k, r?.valid && Number.isFinite(r[k]) ? r[k] : null])), elevation_m: null, elevationSource: 'unavailable', name: v.s.name || v.s.id, href: `/station?${new URLSearchParams({ id: v.s.id })}`, lat: v.p.lat, lon: v.p.lon, online: ctx.online(v.s), lines }
  })
  const radio = (value, text, checked) => `<label><input type="radio" name="base" value="${value}"${checked ? ' checked' : ''}>${text}</label>`
  const toggle = (name, text, checked) => `<label class="toggle"><input type="checkbox" name="${name}"${checked ? ' checked' : ''}>${text}</label>`
  const controls = `<form id="tdt-layers" class="layerbar" aria-label="地图图层"><span class="seg" role="radiogroup" aria-label="底图">${radio('vec', '标准地图', true)}${radio('img', '卫星影像')}${radio('ter', '地形晕渲')}</span>${toggle('labels', '地名注记', true)}${toggle('border', '行政境界')}</form>`
  const analysisEnabled = ctx.demo || ctx.unified
  const analysis = analysisEnabled ? `<div class="map-analysis-tools" role="group" aria-label="区域分析工具">
    <button type="button" id="map-select" aria-pressed="false">${icon('expand')}框选分析</button>
    <button type="button" id="map-view">分析当前视野</button><button type="button" id="map-clear" disabled>清除框选</button>
    <span id="map-live" role="status">每 5 秒刷新站点观测</span><button type="button" id="map-pause" aria-pressed="false">暂停更新</button>
    </div><p class="axisnote" id="map-selection-hint">点击“框选分析”，在地图上拖动矩形选取站点；也可直接分析当前视野。拖拽柱图可旋转，滚轮可缩放；悬停或轻点查看读数。</p>` : ''
  const surface = analysisEnabled ? `<section id="terrain-panel" class="terrain-panel" aria-labelledby="terrain-heading">
    <div class="terrain-heading"><div><h2 id="terrain-heading">站点三维柱图</h2><p id="terrain-summary">框选地图区域后，在这里查看站点指标分布。</p></div>
      <button type="button" id="terrain-reset" disabled>复位视角</button></div>
    <div class="terrain-tabs" role="group" aria-label="三维图指标">${metrics.map(([key,label]) => `<button type="button" data-terrain-metric="${key}" aria-pressed="${key === metrics[0][0]}" disabled>${label}</button>`).join('')}</div>
    <div class="terrain-layout"><div class="terrain-viewport"><canvas id="terrain-canvas" aria-label="站点三维柱图，可拖动旋转、滚轮缩放、悬停或轻点查看读数，Home复位，站点列表支持键盘读数" role="img" tabindex="0" aria-describedby="terrain-source"></canvas>
      <p id="terrain-empty">请先框选一个包含站点的区域</p><div class="terrain-axis" hidden><span>共享高度比例 · 零线起算</span><span>拖拽旋转 · 悬停读数</span></div></div>
      <aside class="terrain-side"><h3 id="terrain-metric-label">土壤温度 · ℃</h3>
        <div class="terrain-color-key"><i id="terrain-color" aria-hidden="true"></i><span id="terrain-unit">高度单位 ℃</span></div>
        <div class="terrain-scale-numbers" aria-label="共享高度范围"><b id="terrain-min">—</b><span>至</span><b id="terrain-max">—</b></div>
        <dl><div><dt>区域站点</dt><dd id="terrain-count">0</dd></div><div><dt>当前均值</dt><dd id="terrain-mean">—</dd></div><div><dt>读数范围</dt><dd id="terrain-range">—</dd></div><div><dt>最新观测</dt><dd id="terrain-updated">—</dd></div></dl>
        <p id="terrain-source" class="terrain-disclosure">每站一柱，柱高表示当前指标，颜色区分指标，悬停显示读数</p>
        <p id="terrain-message" role="status"></p>
      </aside></div>
    <details class="terrain-records"><summary>查看框内站点实时读数</summary><div class="scroller"><table><thead><tr><th scope="col">站点</th><th scope="col">观测时间</th>${metrics.map(([,label,unit])=>`<th scope="col">${label}${unit ? `（${unit}）` : ''}</th>`).join('')}</tr></thead><tbody id="terrain-stations"></tbody></table></div></details>
    <p class="axisnote">负值从零线向下延伸，零值显示圆形底盘。每 5 秒同步柱高并保留框选与视角，支持暂停。展开站点列表，可用键盘查看读数。</p>
  </section>` : ''
  return controls + analysis + '<p id="tdt-status" class="map-status" role="status">正在加载天地图底图…</p><div id="tdt-map" class="tdt-map" data-base="vec" role="region" aria-label="天地图站点分布"></div>' +
    `<script type="application/json" id="tdt-map-data">${inertJson({ key: ctx.mapKey, stations, demo: ctx.demo, analysis: analysisEnabled, live: Boolean(ctx.simulation) })}</script>` +
    `<p class="axisnote">底图坐标为 CGCS2000，与 GNSS 的 WGS-84 差异通常远小于定位误差，站点未做加偏转换。无有效定位的真实站使用场馆近似坐标，非 GNSS 实测。${ctx.demo ? '黄棕色标记为模拟站点，不表示设备在线。' : '实心圆点为在线站点，空心为离线。'}地形晕渲最高 14 级。地图服务由天地图提供，需联网。</p>` + surface
}

const trendAxis = { left: 76, width: 536, view: 640 }
const axisDate = (t, period) => period === 'page' ? time(t) : period === '24h' ? time(t).slice(-8, -3) : time(t).split(' ')[0].replace(/^\d{4}\D/, '')
function axisLabels (buckets, period, left, width, y) {
  const first = buckets[0].at, span = buckets.at(-1).at - first
  const last = buckets.length - 1
  const ticks = period !== 'page' && last > 1 ? [[0, 'start'], [Math.floor(last / 2), 'middle'], [last, 'end']]
    : [[0, 'start'], [last, 'end']]
  return ticks.map(([i, align]) => {
    const x = span ? left + width * (buckets[i].at - first) / span : align === 'end' ? left + width : left
    return `<text x="${x}" y="${y}" text-anchor="${align}">${axisDate(buckets[i].at, period)}</text>`
  }).join('')
}

function trendChart (buckets, key, label, unit, stationCount, period) {
  const vals = buckets.map(b => b[key]).filter(Number.isFinite)
  if (!vals.length) return empty('本时段没有该指标的有效读数。')
  const scale = Math.max(1, ...vals.map(Math.abs))
  let min = Math.min(...vals) / scale, max = Math.max(...vals) / scale
  // Scale before interpolation. For a flat series use a bounded interval,
  // even if the sole finite measurement is near Number.MAX_VALUE.
  if (min === max) {
    const pad = Math.max(0.05 / scale, Math.abs(max) * 0.03)
    min = Math.max(-Number.MAX_VALUE / scale, min - pad)
    max = Math.min(Number.MAX_VALUE / scale, max + pad)
  }
  const regional = period !== 'page'
  const plotLeft = regional ? trendAxis.left : 68, plotWidth = regional ? trendAxis.width : 421
  const plotTop = regional ? 18 : 24, plotHeight = regional ? 158 : 114
  const lines = regional ? 3 : 2
  let path = '', dots = '', grid = '', down = false
  for (let i = 0; i <= lines; i++) {
    const f = i / lines
    const y = plotTop + plotHeight * f, val = (max * (1 - f) + min * f) * scale
    const tick = Math.abs(val) > 99999 ? val.toExponential(1) : number(val)
    grid += `<line class="gridline" x1="${plotLeft}" x2="${plotLeft + plotWidth}" y1="${y}" y2="${y}"/><text x="${plotLeft - 8}" y="${y + 4}" text-anchor="end">${tick}</text>`
  }
  const first = buckets[0].at
  const span = buckets.at(-1).at - first
  const latest = regional ? buckets.findLast(b => Number.isFinite(b[key])) : null
  buckets.forEach(b => {
    if (!Number.isFinite(b[key])) { down = false; return }
    const x = plotLeft + plotWidth * (span ? (b.at - first) / span : 0.5)
    const y = plotTop + plotHeight * (1 - (b[key] / scale - min) / (max - min))
    path += `${down && !b.gap ? 'L' : 'M'}${x.toFixed(2)},${y.toFixed(2)} `; down = true
    const coverage = regional ? ` · ${number(b.metricCounts[key])} 条 / ${number(b.metricCoverage[key])} 站` : ''
    dots += `<circle class="dot${b === latest ? ' latest-dot' : ''}" cx="${x}" cy="${y}" r="${b === latest ? 4.5 : 3.3}"><title>${h(b.source ?? time(b.at))} · ${h(label)} ${number(b[key])} ${h(unit)}${coverage}</title></circle>`
  })
  const labels = axisLabels(buckets, period, plotLeft, plotWidth, regional ? 199 : 161)
  const box = regional ? `0 0 ${trendAxis.view} 216` : '0 0 516 175'
  const svg = `<svg class="plot${regional ? ' trend-plot' : ''}" viewBox="${box}" role="img" aria-label="${h(label)}趋势：${number(vals.length)} 个时段有值，空缺不连线">${grid}<path class="trendline" d="${path}"/>${dots}${labels}</svg>`
  if (!regional) return svg
  const rows = buckets.map(b => [time(b.at), number(b[key]), number(b.metricCounts[key]), `${number(b.metricCoverage[key])} / ${number(stationCount)}`])
  return svg + fold(`查看${label}分时明细`, table(['时段起点', label + (unit ? `（${unit}）` : ''), '有效读数', '覆盖站点'], rows))
}

function volumeChart (buckets, period) {
  const { left, width, view } = trendAxis
  const peak = Math.max(...buckets.map(b => b.count))
  const base = 10 ** Math.floor(Math.log10(Math.max(1, peak / 2)))
  const step = Math.ceil(peak / (2 * base)) * base
  const top = 18, height = 106, bottom = top + height
  const grid = [step * 2, step, 0].map((tick, i) => {
    const y = top + i * height / 2
    return `<line class="gridline${tick ? '' : ' baseline'}" x1="${left}" x2="${left + width}" y1="${y}" y2="${y}"/><text x="${left - 8}" y="${y + 4}" text-anchor="end">${number(tick)}</text>`
  }).join('')
  const spacing = width / buckets.length, bar = spacing * 0.72
  const bars = buckets.map((b, i) => {
    const x = left + (i + 0.5) * spacing - bar / 2, tall = height * b.count / (2 * step)
    return `<rect class="volume-bar" data-count="${b.count}" x="${x}" y="${bottom - tall}" width="${bar}" height="${tall}"><title>${time(b.at)} · ${number(b.count)} 条</title></rect>`
  }).join('')
  const labels = axisLabels(buckets, period, left + spacing / 2, width - spacing, 149)
  const graph = `<svg class="plot volume-plot" viewBox="0 0 ${view} 166" role="img" aria-label="有效读数按时段分布柱状图，纵轴从零开始">${grid}${bars}${labels}</svg>`
  return graph + fold('查看分时读数数量', table(['时段起点', '有效读数（条）'], buckets.map(b => [time(b.at), number(b.count)])))
}

function sourceChart (stationCounts, stations, region, total) {
  const byId = new Map(stations.map(s => [s.id, s]))
  const groups = new Map()
  for (const { stationId, count } of stationCounts) {
    const station = byId.get(stationId)
    const label = region ? station?.name || stationId : station?.region || '未分区'
    const key = region ? stationId : label
    if (!groups.has(key)) groups.set(key, { label, count: 0 })
    groups.get(key).count += count
  }
  const rows = [...groups.values()].sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, 'zh-CN'))
  let offset = 0
  const arcs = rows.map(({ label, count }, i) => {
    const start = offset; offset += count
    return count ? `<circle class="source-arc" data-segment="${i % 9}" cx="100" cy="100" r="77" pathLength="${total}" stroke-dasharray="${count} ${total - count}" stroke-dashoffset="${-start}"><title>${h(label)} · ${number(count)} 条</title></circle>` : ''
  }).join('')
  const percentages = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 })
  const legend = rows.map(({ label, count }, i) => {
    const share = count / total
    return `<tr data-source-count="${count}"><th scope="row"><span class="source-key" data-segment="${i % 9}" aria-hidden="true"></span>${h(label)}</th><td>${number(count)}</td><td>${h(share > 0 && share < 0.001 ? '<0.1%' : percentages.format(share))}</td></tr>`
  }).join('')
  return `<figure class="source-figure"><svg class="source-ring" viewBox="0 0 200 200" role="img" aria-label="${region ? '按站点' : '按城市'}统计的读数来源环形图"><circle class="source-track" cx="100" cy="100" r="77"/>${arcs}</svg>
    <figcaption><b>${number(total)}</b><span>有效读数 · 条</span></figcaption></figure>
    <table class="source-legend"><thead><tr><th scope="col">${region ? '站点' : '城市'}</th><th scope="col">条数</th><th scope="col">占比</th></tr></thead><tbody>${legend}</tbody></table>`
}

function figureHead (index, id, title, note) {
  return `<div class="figure-head"><span class="figure-index" aria-hidden="true">${index}</span><h2 id="${id}">${h(title)}</h2><span class="figure-note">${h(note)}</span></div>`
}

function regional (trend, region, stations, metricKey) {
  if (!trend) return empty('暂无区域统计。')
  const { buckets, stationCount, stationCounts, period } = trend
  const count = buckets.reduce((n, b) => n + b.count, 0)
  const coverage = buckets.reduce((max, b) => Math.max(max, b.coverage), 0)
  const width = buckets[1].at - buckets[0].at
  const scope = region && !stationCount ? '未知区域' : region || '全部区域'
  const [key, label, unit] = metrics.find(([k]) => k === metricKey) || metrics[0]
  const latest = buckets.findLast(b => Number.isFinite(b[key]))
  const tabs = metrics.map(([k, name]) => `<a href="${href('/region', { region, period, metric: k })}#trend-heading"${k === key ? ' aria-current="true"' : ''}>${name}</a>`).join('')
  const summary = `<div class="atlas-summary"><p class="atlas-window"><strong>${h(scope)}<span>${periods[period]}</span></strong>
    <small>${time(buckets[0].at)} 至 ${time(buckets.at(-1).at + width)} · 北京时间</small></p>
    <dl><div><dt>范围内站点</dt><dd>${number(stationCount)}</dd></div><div><dt>有效读数</dt><dd>${number(count)}</dd></div><div><dt>最高时段覆盖</dt><dd>${number(coverage)} / ${number(stationCount)}</dd></div></dl></div>`
  const chartBook = count ? `<div class="atlas-board">
    <section class="atlas-figure atlas-trend" aria-labelledby="trend-heading">${figureHead('01', 'trend-heading', '土壤指标趋势', '按站等权')}
      <nav class="metric-switch" aria-label="土壤指标">${tabs}</nav>
      <div class="atlas-reading"><strong>${valueUnit(latest?.[key], unit)}</strong><div><b>${h(label)} · 最近有值时段均值</b>
        <p>${latest ? `起点 ${time(latest.at)} · 覆盖 ${number(latest.metricCoverage[key])} / ${number(stationCount)} 站` : '该指标暂无有效读数'}</p></div></div>
      ${trendChart(buckets, key, label, unit, stationCount, period)}</section>
    <section class="atlas-figure atlas-sources" aria-labelledby="source-heading">${figureHead('02', 'source-heading', '读数来源', region ? '按站点' : '按城市')}
      ${sourceChart(stationCounts, stations, region, count)}</section>
    <section class="atlas-figure atlas-volume" aria-labelledby="volume-heading">${figureHead('03', 'volume-heading', '分时读数数量', period === '24h' ? '每小时 · 条' : '每天 · 条')}
      ${volumeChart(buckets, period)}</section></div>`
    : empty(stationCount ? '所选时段没有有效读数，请尝试切换观测周期。' : '所选区域没有站点，请切换区域或重置筛选。')
  return `${summary}<div class="atlas-report">${chartBook}
    ${fold('统计口径', '<p>以观测时间分桶，旧版用接收时间，未校时记录不参与。折线先计算站内时段均值，再按有值站点等权平均；缺测不连线。柱图和环图中，一条有效记录至少有一项为数值即计一次。最高时段覆盖不是在线站点数。</p>')}</div>`
}

const tableNames = { messages: '原始消息', readings: '土壤读数', location_events: '正式定位事件', location_samples: '定位过程样本', location_tasks: '定位任务', location_status: '定位状态索引' }
const limitNames = { maxConnections: '总连接上限', maxConnectionsPerIp: '单 IP 连接上限', maxPacket: '最大报文（字节）', connectTimeoutMs: '连接超时（毫秒）', keepaliveLimitS: '保活上限（秒）', authFailuresPerIp: '单 IP 认证失败阈值', authBanMs: '认证封禁时长（毫秒）', publishesPerMinute: '每分钟发布上限' }
function operations (ops) {
  if (!ops) return empty('暂未取得运维快照。')
  const { tables, tierPreview, limits, retention, asOf } = ops
  const timestamped = Object.keys(tierPreview[0]?.counts || {})
  const rows = Object.entries(tables).map(([key, t]) => [`${h(tableNames[key] || key)}<small>${h(key)}</small>`, number(t.count), time(t.oldestAt), time(t.newestAt), t.retentionDays == null ? '无按龄清理策略' : `${number(t.retentionDays)} 天`])
  return `<div class="metrics">${metric('原始消息', number(tables.messages?.count), 'SQLite 行数')}${metric('结构化读数', number(tables.readings?.count), 'SQLite 行数')}${metric('原始消息保留', `${number(retention.rawRetentionDays)} 天`, '仅适用于原始消息表')}${metric('存储分层', '仅预览', '不迁移、不删除数据')}</div>` +
    panel('P2 · 数据保留与表状态', `同一快照 · ${time(asOf)} · 无时间字段或空表显示为「—」。`, table(['数据表', '记录数', '最早接收', '最近接收', '保留策略'], rows)) +
    panel('P3 · 数据年龄分层预览', '按接收时间（天）统计，仅预览，不代表已执行归档或清理。未来时间与无时间字段的记录不计入分层。', table(['数据年龄（天）', ...timestamped.map(k => tableNames[k] || k)], tierPreview.map(t => [h(t.label), ...timestamped.map(k => number(t.counts[k]))]))) +
    panel('MQTT 服务限额', '当前配置值；这是只读快照，不能在此修改。', table(['限制项', '配置键', '当前值'], Object.entries(limits).filter(([k]) => Object.hasOwn(limitNames, k)).map(([k, v]) => [h(limitNames[k]), `<code>${h(k)}</code>`, number(v)])))
}

function editForm (s, csrfToken) {
  const create = !s
  return `<form method="post" action="/stations/${create ? 'create' : 'edit'}" autocomplete="off"><input type="hidden" name="csrf" value="${h(csrfToken)}">${create ? '' : `<input type="hidden" name="stationId" value="${h(s.id)}">`}<div class="fields">${create ? '<label>站点编号后缀<input name="id" required pattern="[a-z0-9]{1,12}" maxlength="12" placeholder="1–12 位小写字母或数字" autocapitalize="none" spellcheck="false"></label>' : ''}<label>站点名称<input name="name" required maxlength="80" value="${h(s?.name)}"></label><label>所属区域<input name="region" maxlength="120" value="${h(s?.region)}" placeholder="可选"></label><label>现场备注<textarea name="note" maxlength="500" rows="2" placeholder="可选">${h(s?.note)}</textarea></label></div><button type="submit">${create ? '创建站点并生成接入凭据' : '保存站点资料'}</button></form>`
}
function directory (stations, ctx) {
  const views = stations.map(s => ({ s, r: latestObservations(s._source === 'virtual' ? ctx.simulation.store : ctx.store, s.id, 1)[0] }))
  const rows = views.map(({ s, r }, i) => [number(i + 1), stationLink(s), h(s.region || '未分区'),
    ...metrics.map(([key]) => `<span class="register-value">${number(readingValue(r, key))}</span>`),
    r ? h(observationLabel(r)) : '暂无读数', s._source === 'virtual' ? tag('模拟数据 · 非现场') : onlineTag(ctx.online(s)),
    `<div class="register-actions"><a href="${stationHref(s.id)}">详情</a><a href="${historyHref(s.id)}">历史</a></div>`])
  const regions = new Set(stations.map(s => s.region).filter(Boolean)).size
  const populated = views.filter(({ r }) => r?.valid).length
  const heading = `<div class="directory-summary"><span>当前范围 <b>${stations.length}</b> 站</span><span>覆盖 <b>${regions}</b> 个区域</span><span>有效观测 <b>${populated}</b> 站</span></div>`
  const register = table(['序号', '站点名称 / ID', '所属区域', ...metrics.map(([, name, unit]) => name + (unit ? `（${unit}）` : '')), '观测时间', ctx.demo ? '数据来源' : '连接状态', '操作'], rows, '当前区域没有站点。')
    .replace('<div class="scroller"><table>', '<div class="scroller station-register-scroll" tabindex="0" role="region" aria-label="站点管理表格，可横向滚动"><table class="station-register"><caption class="sr-only">站点名录及最新观测</caption>')
  let out = `<div class="directory">${panel('站点管理表格', ctx.demo ? '模拟数据 · 非现场实测；点击详情查看档案，点击历史查询观测记录。' : '按所属区域查阅站点档案及最新观测。', heading + register)}</div>`
  if (ctx.isAdmin) {
    const editable = stations.filter(s => s._source !== 'virtual')
    out += panel('新增真实站点', '仅新增真实 MQTT 站点；虚拟站由模拟站点清单管理。', editForm(null, ctx.csrfToken))
    if (editable.length) out += panel('编辑真实站点资料', '仅调整真实设备站点元数据，不修改虚拟站或设备凭据。', editable.map(s => `<details><summary>${h(s.name || s.id)} · ${h(s.id)}</summary>${editForm(s, ctx.csrfToken)}</details>`).join(''))
  }
  return out
}
function readingState (r) {
  if (!r.valid) return tag(r.batch ? '探针故障' : '无效', 'warn')
  return metrics.every(([k]) => Number.isFinite(r[k])) ? tag('有效', 'ok') : tag('旧版缺项', 'warn')
}

function observationsTable (id, readings, none) {
  const rows = readings.map(r => [observationLabel(r), time(r.received_at),
    r.batch ? `<a class="mono" href="${historyHref(id, { batch: r.batch })}">${h(r.batch)}</a><small>第 ${r.slot + 1} / ${r.total} 条</small>` : '旧版',
    `<span class="mono">${h(r.boot_id)}</span><small>序号 ${h(r.seq)}</small>`, readingState(r),
    ...metrics.map(([key]) => r.valid ? number(r[key]) : '—'), h(r.error || '—')])
  return table(['采集时间 / 时间来源', '接收时间', '批号 / 位置', '开机号 / 序号', '状态',
    ...metrics.map(([, label, unit]) => `${label} ${unit}`.trim()), '原因'], rows, none)
}

function pageLinks (current, pages, hrefFor, anchor) {
  if (pages <= 1) return ''
  const link = (p, label) => `<a href="${hrefFor(p)}#${anchor}">${label}</a>`
  return `<div class="actions pager">${current > 1 ? link(current - 1, '上一页') : ''}<span>第 ${current} / ${pages} 页</span>${current < pages ? link(current + 1, '下一页') : ''}</div>`
}

function batchLedger (id, batches, pageUrl) {
  const rows = batches.rows.map(b => {
    const lost = b.missing.map(i => i + 1).join('、')
    const faults = b.faults.map(f => `${f.slot + 1}（${h(f.error)}）`).join('、')
    return [`<a class="mono" href="${historyHref(id, { batch: b.batch })}">${h(b.batch)}</a><small>首次接收 ${time(b.first_received_at)}</small>`,
      `${b.saved} / ${b.total}<small>${lost ? `缺第 ${lost} 条` : '已收齐'}</small>`,
      `${b.valid} / ${b.total}<small>${number(100 * b.valid / b.total)}% · ${b.threshold} 条达标</small>`,
      b.conflict ? tag('编号冲突 · 暂停确认', 'warn') : tag(b.enough ? '质量达标' : b.missing.length ? '待补传' : '采集不足', b.enough ? 'ok' : 'warn'),
      faults ? `第 ${faults} 条` : '—', number(b.unset)]
  })
  return `<div id="batches">${panel('批次对账', '按首次接收时间列出。质量达标仍补缺，已存的故障记录不重传。点击批号查看整批。',
    table(['批号', '已存 / 应有', '四项有效 / 应有', '判定', '故障位置（原因）', '未校时'], rows, '本站暂无批次；旧版记录没有批号。') +
    pageLinks(batches.page, batches.pages, pageUrl, 'batches'))}</div>`
}

function historyPlots (readings) {
  const timed = readings.filter(r => r.observed_at != null).sort((a, b) => a.observed_at - b.observed_at || a.id - b.id)
  if (!timed.length) return ''
  const buckets = timed.map((r, i) => {
    const prev = timed[i - 1]
    const gap = prev && (prev.boot_id !== r.boot_id || prev.seq + 1 !== r.seq ||
      (r.batch && (r.batch !== prev.batch || r.slot !== prev.slot + 1)))
    const point = { at: r.observed_at, gap, source: observationLabel(r) }
    for (const [key] of metrics) point[key] = r.valid ? r[key] : null
    return point
  })
  const plots = metrics.map(([key, label, unit]) => `<div><h3>${h(label)} ${h(unit)}</h3>${trendChart(buckets, key, label, unit, 1, 'page')}</div>`).join('')
  return panel('本页曲线', '横轴为本页实际时间，旧版用接收时间。缺项、故障和不连续的记录断开，未校时记录不上图。', `<div class="grid">${plots}</div>`)
}

export function renderHistory ({ station, history, batches, isAdmin, theme, back, demo = false }) {
  const id = station.id
  const { scope, from, to, page, pages, limit, snapshot, batch, rows, total } = history
  const filters = { scope, from: localInput(from), to: localInput(to), batch: batch?.batch, limit }
  const location = extra => historyHref(id, { ...filters, ...extra })
  const hidden = `<input type="hidden" name="device" value="${h(id)}">`
  const mode = batch ? '整批记录 · 按批内位置排列' : scope === 'unset' ? '未校时记录 · 按入库顺序倒排' : '历史读数 · 按观测时间倒排'
  const hero = `<div class="hero"><div><a href="${stationHref(id)}">← ${h(station.name || id)}</a><h1>历史与批次</h1><p class="hint">${h(id)} · 北京时间，含开始、不含结束。</p></div>
    <div class="actions"><a href="${historyHref(id)}">全部有时间的记录</a><a href="${historyHref(id, { scope: 'unset' })}">未校时记录</a><a href="#batches">批次对账</a></div></div>`
  const controls = `<div class="history-tools"><form class="filters" method="get" action="/history">${hidden}
    <label>开始时间<input type="datetime-local" name="from" step="1" value="${filters.from}"></label>
    <label>结束时间（不含）<input type="datetime-local" name="to" step="1" value="${filters.to}"></label>
    <button type="submit">按时间查询</button></form>
    <form class="filters" method="get" action="/history">${hidden}<label>批号<input name="batch" required pattern="[0-9a-f]{16}" maxlength="16" placeholder="16 位小写十六进制" value="${h(batch?.batch)}"></label><button type="submit">查看整批</button></form></div>`
  const ledger = batchLedger(id, batches, bp => location({ page, snapshot, bp }))
  const pager = pageLinks(page, pages, p => location({ page: p, snapshot, bp: batches.page }), 'records')
  const records = `<div id="records">${panel(mode, `共 ${total} 条，当前第 ${page} / ${pages} 页。${batch ? '批次对账为当前状态。' : ''}`,
    `<div class="actions"><a href="${location({})}">重新查询最新数据</a>${pager}</div>` +
    observationsTable(id, rows, '本次查询没有记录。') + pager)}</div>`
  return frame({ active: 'detail', view: 'history', title: `历史与批次 · ${station.name || id}`, theme, back, isAdmin, demo,
    body: hero + controls + (batch ? ledger : '') + historyPlots(rows) + records + (batch ? '' : ledger) })
}

export const dashboardUI = { h, href, stationHref, frame, panel, tag, time, empty, definitions, table, pageLinks }

function detail (s, ctx) {
  if (!s) return empty('找不到该站点。')
  const virtual = s._source === 'virtual'
  const sourceStore = virtual ? ctx.simulation.store : ctx.store
  const counts = sourceStore.counts(s.id), readings = latestObservations(sourceStore, s.id, 30)
  const latest = readings[0], location = s.g2 === false ? null : sourceStore.latestLocation(s.id)
  const readouts = metrics.map(([key, label, unit]) => `<div class="metric"><span>${icon(key)}${h(label)}</span><b>${valueUnit(readingValue(latest, key), unit)}</b></div>`).join('')
  const connection = virtual ? '模拟站 · MQTT 未接入' : ctx.online(s) ? 'MQTT 在线' : 'MQTT 离线'
  const current = `<section class="panel station-current"><div class="section-intro"><div><h2>最新观测</h2>
    <p class="hint">${latest ? `观测时间：${h(observationLabel(latest))}` : '本站尚无带时间的土壤读数。'}</p></div>
    <a class="button" href="${historyHref(s.id)}">查看历史与批次</a></div>
    <div class="metrics station-current-values">${readouts}</div><div class="actions station-actions">${tag(connection)}${latest ? readingState(latest) : ''}
    <a href="${historyHref(s.id)}#batches">批次对账</a><a href="${historyHref(s.id, { scope: 'unset' })}">未校时记录</a></div></section>`
  const archive = `<div class="grid">${panel('站点档案', '', definitions([['站点 ID', s.id], ['名称', s.name], ['区域', s.region || '未分区'], ['备注', s.note || '—'], ['最近上行', time(ctx.lastUplinkAt(s.id))], ['土壤读数', number(counts.readings)], ['原始消息', number(counts.messages)]]))}${panel('MQTT 接入信息', '仅列出客户端标识及主题，不显示口令。', definitions([['Client ID', s.clientId], ['上行主题', s.up], ['下行主题', s.down], ['回执主题', s.g2 !== false ? s.ack : '未启用']]))}</div>`
  const observation = virtual ? `<div class="station-spread"><figure><img src="/static/art/instrument.webp" alt="模拟监测站设备模型"><figcaption>设备模型 · 非现场照片</figcaption></figure>${current}</div>` : current
  const cfg = virtual ? ctx.simulation.config(s.id) : null
  const simulationPanel = virtual ? panel('虚拟设备配置与动作', '仅写入独立模拟数据库；不会连接 MQTT，不影响真实探针。',
    (ctx.canSimulate ? `<form method="post" action="/api/simulation/config?id=${encodeURIComponent(s.id)}" class="fields"><input type="hidden" name="csrf" value="${h(ctx.simulationCsrf(s.id))}"><input type="hidden" name="base_version" value="${cfg.version}"><label>采样间隔（秒）<input name="sample_s" type="number" min="5" max="86400" value="${cfg.sample_s}"></label><label>上报间隔（分钟）<input name="upload_min" type="number" min="1" max="1440" value="${cfg.upload_min}"></label><label>定时拍照（分钟，逗号分隔）<input name="photo_plan" value="${h(cfg.photo_plan.join(','))}"></label><button type="submit">模拟下发配置</button></form><div class="actions">${[['1','模拟单拍'],['4','模拟四拍'],['L','模拟定位']].map(([op,label])=>`<form method="post" action="/api/simulation/action?id=${encodeURIComponent(s.id)}"><input type="hidden" name="csrf" value="${h(ctx.simulationCsrf(s.id))}"><input type="hidden" name="operation" value="${op}"><button type="submit">${label}</button></form>`).join('')}</div>` : '<p class="hint">当前账户仅可查看模拟设备。</p>') + `<p>配置 V${cfg.version}：采样 ${cfg.sample_s}s · 上报 ${cfg.upload_min}min · 拍照计划 ${h(cfg.photo_plan.join(',') || '关闭')} · ${cfg.sample_clock}</p>` + table(['时间','操作','状态','模拟设备回报'],ctx.simulation.tasks(s.id,5).map(t=>[time(t.changed_at),t.operation==='C'?'配置':t.operation==='L'?'定位':t.operation==='4'?'四拍':'单拍',h(t.state),h(t.result?.device_response || t.result?.code || '等待中')])) ) : ''
  const venueNotice = !virtual && s.g2 !== false && !fixPoint(location)
    ? panel('地图默认位置', `${h(ctx.venue.name)} · ${h(ctx.venue.source)}；这不是设备 GNSS 结果。收到有效定位后自动优先显示设备坐标。`, `<p>纬度 ${ctx.venue.lat.toFixed(6)}° · 经度 ${ctx.venue.lon.toFixed(6)}° · 来源：${h(ctx.venue.source)}</p>`)
    : ''
  return simulationPanel + observation + venueNotice + (!virtual && ctx.r2 ? panel('设备设置与现场影像', ctx.r2.status,
    `<div class="actions"><a class="button" href="${href('/station/control', { id: s.id })}">设备设置与任务</a>${ctx.r2.album ? `<a href="${href('/station/photos', { id: s.id })}">彩色相册与上传状态</a>` : ''}</div>`) : '') +
    fold('站点档案与 MQTT 接入', archive) +
    fold(`最近读数明细（${number(readings.length)} 条）`, '<p class="hint">按观测时间倒序；旧版按接收时间，未校时记录单独查询。</p>' + observationsTable(s.id, readings, '本站尚无带时间的土壤读数。')) +
    fold('定位与采样摘要', `<div class="entry">${virtual ? '<p class="hint">定位与采样结果为模拟设备生成，不代表现场 GNSS 或真实探针读数。</p>' : signals(s, location, ctx)}</div>`) +
    positionHistory(s, location, ctx.locations)
}

export function renderDashboard ({ config, store, broker, stations, r2, locations, simulation = null, canSimulate = false, simulationCsrf = () => '', active = 'overview', region = '', period = '24h', metricKey, stationId, isAdmin = false, csrfToken, locationSummary, sampleSummary, trend, ops, lastUplinkAt, mapKey = null, theme = 'auto', back = '/' }) {
  if (!Object.hasOwn(pages, active)) active = 'overview'
  if (!Object.hasOwn(periods, period)) period = '24h'
  const selectedMetric = metrics.find(([key]) => key === metricKey)?.[0] || metrics[0][0]
  const onlineIds = new Set(Object.values(broker.aedes.clients).map(c => c.id))
  // The browser key is exposed to the map page only.
  const mapPage = active === 'map' && Boolean(mapKey)
  const candidateVenue = config?.map?.venueFallback
  const venue = candidateVenue && Number.isFinite(candidateVenue.lat) && candidateVenue.lat >= -90 && candidateVenue.lat <= 90 &&
    Number.isFinite(candidateVenue.lon) && candidateVenue.lon >= -180 && candidateVenue.lon <= 180
    ? { name: String(candidateVenue.name || '比赛场馆默认位置').slice(0, 120), lat: candidateVenue.lat, lon: candidateVenue.lon, source: String(candidateVenue.source || '配置坐标，来源待核实').slice(0, 160) }
    : { name: '青岛人工智能国际客厅（坐标近似，待核实）', lat: 36.160000, lon: 120.490000, source: '项目默认近似坐标，未核准' }
  const suppliedStations = stations.map(s => ({ ...s, _source: s._source === 'virtual' ? 'virtual' : 'real' }))
  const virtualStations = simulation ? simulation.stations().filter(s => !suppliedStations.some(r => r.id === s.id)).map(s => ({ ...s, _source: 'virtual' })) : []
  const allStations = [...suppliedStations, ...virtualStations]
  const ctx = { store, simulation, canSimulate, simulationCsrf, unified: config?.web?.unifiedUi === true && Boolean(simulation), r2, locations, venue, online: s => onlineIds.has(s.clientId), region, isAdmin, csrfToken, locationSummary, sampleSummary, lastUplinkAt, mapKey: mapPage ? mapKey : null,
    demo: config?.web?.demo === true }
  const list = region ? allStations.filter(s => s.region === region) : allStations
  const station = active === 'detail' ? allStations.find(s => s.id === stationId) : null
  const [, name, sub] = pages[active], title = station ? station.name || station.id : name
  const controls = ['detail', 'ops'].includes(active) ? '' : filtersForm(active, allStations, region, period, selectedMetric)
  const backLink = station ? `<a class="back" href="${href('/', { region, focus: station.id })}">${icon('prev')}监测总览</a>` : ''
  const refresh = ctx.demo && ['region', 'detail'].includes(active)
    ? `<button class="refresh enhanced" data-action="refresh" aria-pressed="false" type="button">${icon('pause')}${icon('play')}<span>暂停刷新</span></button><span class="update-state" role="status"></span>` : ''
  const hero = `<div class="hero"><div>${backLink}<h1>${h(title)}</h1><p class="hint">${h(station ? `${station.region || '未分区'} · ${station.id}` : sub)}</p></div>
    <div class="stamp">${refresh}<span>页面更新 <time>${time(Date.now())}</time></span></div></div>`
  const body = { overview: () => overview(list, ctx, controls), map: () => distribution(list, ctx), region: () => regional(trend, region, list, selectedMetric), ops: () => operations(ops), stations: () => directory(list, ctx), detail: () => detail(station, ctx) }[active]()
  return frame({ active, title, isAdmin, theme, back, view: active, mapAssets: mapPage, demo: ctx.demo, unified: ctx.unified, stationSource: station?._source || '',
    filters: { region, period, metric: selectedMetric === metrics[0][0] ? null : selectedMetric }, body: ((ctx.demo || ctx.unified) && active === 'overview') ? body : hero + controls + body })
}

export function renderProvisioned ({ credentials: c, station, theme }) {
  const body = `<div class="hero"><div><p class="eyebrow">接入凭据</p><h1>站点已创建</h1><p class="hint">${h(station.name || station.id)} · ${h(station.id)}</p></div></div>` +
    panel('一次性接入凭据', '', '<p class="notice">密码仅在本次响应中显示，离开后不能在管理页找回。请立即存入受控的凭据保管工具，不要粘贴到日志或公开截图中。</p>' + definitions([['站点后缀', c.suffix], ['device_id', c.device_id], ['MQTT 用户名', c.username], ['MQTT 密码', c.password], ['Client ID', c.clientId], ['上行主题', c.up], ['下行主题', c.down], ['回执主题', c.ack]])) + `<div class="actions"><a class="button" href="${stationHref(station.id)}">查看站点详情</a><a href="/stations">返回站点管理</a></div>`
  return frame({ active: 'stations', title: '站点已创建', body, isAdmin: true, confidential: true, theme })
}

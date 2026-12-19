// Server-rendered console. Browser code and remote Tianditu tiles appear only
// on /map, and only when a Tianditu browser key is configured.
import { readFileSync } from 'node:fs'
import { latestObservations, localInput } from './history.js'

const css = readFileSync(new URL('./dashboard.css', import.meta.url), 'utf8')
const pages = {
  overview: ['/', '监测总览', '现场站点的连接、上报与最近一次土壤读数。', '总览'],
  map: ['/map', '站点地图', '按最近一次正式有效定位查看站点分布。', '空间分布'],
  region: ['/region', '区域趋势', '按区域与时间窗口查看有效土壤观测。', '区域统计'],
  ops: ['/ops', '运行维护', '检查存储保留策略、数据分层预览与消息服务限额。', '系统运维'],
  stations: ['/stations', '站点管理', '查阅站点档案、所属区域与接入状态。', '站点名录'],
  detail: ['/station', '站点详情', '站点档案、土壤读数与定位记录。', '站点档案']
}
const themes = { light: '浅色', dark: '深色', auto: '自动' }
// Mark: three soil strata with a probe; colours come from the stylesheet.
const logo = '<svg viewBox="0 0 32 32" aria-hidden="true"><rect x="1" y="1" width="30" height="30" rx="9"/><path d="M16 6v8M7 15.5c3-2 6 2 9 0s6-2 9 0M7 20.5c3-2 6 2 9 0s6-2 9 0M7 25.5c3-2 6 2 9 0s6-2 9 0"/></svg>'
const metrics = [['temperature_c', '土壤温度', '℃'], ['moisture_pct', '土壤湿度', '%'], ['ec_us_cm', '电导率', 'µS/cm'], ['ph', 'pH', '']]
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
const head = (title, sub) => `<div class="head"><div><h2>${h(title)}</h2>${sub ? `<p class="hint">${h(sub)}</p>` : ''}</div></div>`
const panel = (title, sub, body) => `<section class="panel">${head(title, sub)}${body}</section>`
// table cells are markup built by the caller; headers are always plain text.
function table (headers, rows, none = '暂无记录') {
  if (!rows.length) return empty(none)
  return `<div class="scroller"><table><thead><tr>${headers.map(v => `<th scope="col">${h(v)}</th>`).join('')}</tr></thead><tbody>${rows.map(row => `<tr>${row.map(v => `<td>${v}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`
}
const definitions = pairs => `<dl>${pairs.map(([k, v]) => `<dt>${h(k)}</dt><dd>${h(v ?? '—')}</dd>`).join('')}</dl>`
// Pages run no script, so the theme is a cookie set by /theme and applied here.
function themeSwitch (theme, back) {
  return `<span class="theme" role="group" aria-label="显示模式">${Object.entries(themes).map(([key, text]) =>
    `<a href="${href('/theme', { set: key, back })}"${key === theme ? ' aria-current="true"' : ''}>${text}</a>`).join('')}</span>`
}
function frame ({ active, title, body, isAdmin, mode, filters = {}, confidential = false, mapAssets = false, theme = 'auto', back = '/' }) {
  if (!Object.hasOwn(themes, theme)) theme = 'auto'
  const nav = Object.entries(pages).filter(([key]) => key !== 'detail').map(([key, [path, text]]) => {
    const current = key === active || (key === 'stations' && active === 'detail')
    return `<a href="${href(path, key === 'ops' ? {} : { region: filters.region, period: key === 'region' ? filters.period : null })}"${current ? ' aria-current="page"' : ''}>${text}</a>`
  }).join('')
  return `<!doctype html><html lang="zh-CN" data-theme="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">${confidential ? '<meta name="referrer" content="no-referrer">' : ''}<title>${h(title)} · 水土监测</title><style>${css}</style>${mapAssets ? '<link rel="stylesheet" href="/static/leaflet.css">' : ''}</head><body><a class="skip" href="#main">跳到内容</a><header><div class="wrap"><div class="mast"><a class="brand" href="/">${logo}<span><strong>水土监测平台</strong><small>水土信息检测系统</small></span></a><div class="tools"><span class="mode">${h(mode || (isAdmin ? '管理视图' : '只读视图'))}</span>${confidential ? '' : themeSwitch(theme, back)}</div></div><nav aria-label="主导航">${nav}</nav></div></header><main id="main"><p class="hint" role="note">演示环境 · 全部观测为模拟数据，非现场实测</p>${body}</main><footer><span>水土信息检测系统</span><span>时间为北京时间（UTC+8）；GNSS 原始时间为 UTC</span></footer>${mapAssets ? '<script src="/static/leaflet.js"></script><script src="/static/map-client.js"></script>' : ''}</body></html>`
}
function filtersForm (active, stations, region, period) {
  const regions = [...new Set(stations.map(s => s.region).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-CN'))
  const option = (v, text, selected) => `<option value="${h(v)}"${selected ? ' selected' : ''}>${h(text)}</option>`
  return `<form class="filters" method="get" action="${pages[active][0]}"><label>所属区域<select name="region">${option('', '全部区域', !region)}${regions.map(r => option(r, r, region === r)).join('')}</select></label>${active === 'region' ? `<label>观测周期<select name="period">${Object.entries(periods).map(([v, text]) => option(v, text, period === v)).join('')}</select></label>` : ''}<button type="submit">应用筛选</button></form>`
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
function overview (list, ctx) {
  const views = list.map(s => ({ s, r: latestObservations(ctx.store, s.id, 1)[0], loc: s.g2 !== false ? ctx.store.latestLocation(s.id) : null, up: ctx.lastUplinkAt(s.id) }))
  const latest = views.reduce((t, v) => v.up != null && (t == null || v.up > t) ? v.up : t, null)
  return `<div class="metrics">${metric('纳管站点', number(list.length), ctx.region || '全部区域')}${metric('当前在线', number(list.filter(s => ctx.online(s)).length), '按站点 MQTT 会话')}${metric('有效定位', number(views.filter(v => fixPoint(v.loc)).length), '有正式定位历史的站点')}${metric('有土壤读数', number(views.filter(v => v.r).length), '按站点最近上报统计')}</div>` +
    panel('站点观测', '最近上行：' + (latest == null ? '尚无记录' : time(latest)), table(['站点', '区域', '连接', '最近上行', '最近读数', ...metrics.map(([, label, unit]) => `${label} ${unit}`)], views.map(({ s, r, up }) => [stationLink(s), h(s.region || '未分区'), onlineTag(ctx.online(s)), time(up), r ? `${readingState(r)}<small>${observationLabel(r)}</small>` : '—', ...metrics.map(([k]) => r?.valid ? number(r[k]) : '—')]), '筛选范围内没有站点。')) +
    panel('定位与采样任务', '正式结果与过程样本分开显示。展开站点可检查事件编号、定位时间与各时隙样本。', views.filter(v => v.s.g2 !== false).map(({ s, loc }, i) => `<details${i === 0 ? ' open' : ''}><summary>${h(s.name || s.id)} · ${h(s.id)}</summary><div class="entry">${signals(s, loc, ctx)}</div></details>`).join('') || empty('暂无启用定位的站点。'))
}

// Cut the longitude axis at its largest empty arc, not at ±180°. Keep true
// positions; nearby points share a numbered marker with a linked member list.
function distribution (list, ctx) {
  const views = list.map(s => {
    const loc = s.g2 === false ? null : ctx.store.latestLocation(s.id)
    return { s, loc, p: fixPoint(loc) }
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
    const left = 92, top = 30, width = 738, height = 232
    const lonLabel = v => ((v + 540) % 360 - 180).toFixed(extentX < 1 ? 4 : 2) + '°'
    let grid = ''
    for (let i = 0; i <= 4; i++) {
      const x = left + width * i / 4, y = top + height * i / 4
      grid += `<line class="gridline" x1="${x}" y1="${top}" x2="${x}" y2="${top + height}"/><line class="gridline" x1="${left}" y1="${y}" x2="${left + width}" y2="${y}"/><text x="${x}" y="284" text-anchor="middle">${lonLabel(west + extentX * i / 4)}</text><text x="80" y="${y + 4}" text-anchor="end">${(bottom + extentY * (1 - i / 4)).toFixed(extentY < 1 ? 4 : 2)}°</text>`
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
    map = `<div class="map-scroll"><svg class="plot" viewBox="0 0 880 307" role="group" aria-label="WGS-84 站点分布，编号对应下方站点索引"><text x="20" y="20">纬度 / 北 ↑</text>${grid}${marks}<text x="854" y="301" text-anchor="end">经度 / 东 →</text></svg></div><p class="axisnote">点击单站编号进入档案；相邻站点共用编号，点击后转到站点索引。坐标轴独立缩放，不表示实际距离。</p>`
  }
  const first = new Set()
  const rows = [...known].sort((a, b) => a.group - b.group).map(v => {
    const target = !first.has(v.group) ? ` id="cluster-${v.group}"` : ''; first.add(v.group)
    const state = v.loc.latest?.status === 'no_fix' ? tag('最近未定位 · 保留历史点', 'warn') :
      v.loc.latest?.event_id !== v.loc.lastFix.event_id ? tag('已保留原地图点') : tag('有效定位', 'ok')
    return [`<span${target}>${v.group}</span>`, stationLink(v.s), h(v.s.region || '未分区'), `${v.p.lat.toFixed(6)}°`, `${v.p.lon.toFixed(6)}°`, h(v.loc.lastFix.utc), state]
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
    const r = latestObservations(ctx.store, v.s.id, 1)[0]
    const lines = [
      `区域：${v.s.region || '未分区'}`,
      `连接：${ctx.online(v.s) ? '在线' : '离线'}`,
      `坐标 (WGS-84)：${v.p.lat.toFixed(6)}°, ${v.p.lon.toFixed(6)}°`,
      `定位 UTC：${v.loc.lastFix.utc ?? '—'}`,
      r ? `最近读数 ${observationLabel(r)}：` + (r.valid ? metrics.map(([k, label, unit]) => `${label} ${number(r[k])}${unit}`).join('，') : '无效读数') : '最近读数：无'
    ]
    return { name: v.s.name || v.s.id, href: `/station?${new URLSearchParams({ id: v.s.id })}`, lat: v.p.lat, lon: v.p.lon, online: ctx.online(v.s), lines }
  })
  const radio = (value, text, checked) => `<label><input type="radio" name="base" value="${value}"${checked ? ' checked' : ''}>${text}</label>`
  const toggle = (name, text, checked) => `<label class="toggle"><input type="checkbox" name="${name}"${checked ? ' checked' : ''}>${text}</label>`
  const controls = `<form id="tdt-layers" class="layerbar" aria-label="地图图层"><span class="seg" role="radiogroup" aria-label="底图">${radio('vec', '标准地图', true)}${radio('img', '卫星影像')}${radio('ter', '地形晕渲')}</span>${toggle('labels', '地名注记', true)}${toggle('border', '行政境界')}</form>`
  return controls + '<div id="tdt-map" class="tdt-map" data-base="vec" role="region" aria-label="天地图站点分布"></div>' +
    `<script type="application/json" id="tdt-map-data">${inertJson({ key: ctx.mapKey, stations })}</script>` +
    '<p class="axisnote">底图坐标为 CGCS2000，与 GNSS 的 WGS-84 差异通常远小于定位误差，站点未做加偏转换。只绘制正式有效定位；过程样本和未定位站点不上图。实心圆点为在线站点，空心为离线。地形晕渲最高 14 级。地图服务由天地图提供，需联网。</p>'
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
  const plotLeft = 68, plotWidth = 421, plotTop = 24, plotHeight = 114
  let path = '', dots = '', grid = '', down = false
  for (let i = 0; i <= 2; i++) {
    const y = plotTop + plotHeight * i / 2, val = (max * (1 - i / 2) + min * i / 2) * scale
    const tick = Math.abs(val) > 99999 ? val.toExponential(1) : number(val)
    grid += `<line class="gridline" x1="${plotLeft}" x2="${plotLeft + plotWidth}" y1="${y}" y2="${y}"/><text x="60" y="${y + 4}" text-anchor="end">${tick}</text>`
  }
  const first = buckets[0].at
  const span = buckets.at(-1).at - first
  buckets.forEach(b => {
    if (!Number.isFinite(b[key])) { down = false; return }
    const x = plotLeft + plotWidth * (span ? (b.at - first) / span : 0.5)
    const y = plotTop + plotHeight * (1 - (b[key] / scale - min) / (max - min))
    path += `${down && !b.gap ? 'L' : 'M'}${x.toFixed(2)},${y.toFixed(2)} `; down = true
    const coverage = period === 'page' ? '' : ` · ${number(b.metricCounts[key])} 条 / ${number(b.metricCoverage[key])} 站`
    dots += `<circle class="dot" cx="${x}" cy="${y}" r="3.3"><title>${h(b.source ?? time(b.at))} · ${h(label)} ${number(b[key])} ${h(unit)}${coverage}</title></circle>`
  })
  const tickDate = t => period === 'page' ? time(t) : period === '24h' ? time(t).slice(-8, -3) : time(t).split(' ')[0].replace(/^\d{4}\D/, '')
  const svg = `<svg class="plot" viewBox="0 0 516 175" role="img" aria-label="${h(label)}趋势：${number(vals.length)} 个时段有值，空缺不连线">${grid}<path class="trendline" d="${path}"/>${dots}<text x="${plotLeft}" y="161">${tickDate(buckets[0].at)}</text><text x="${plotLeft + plotWidth}" y="161" text-anchor="end">${tickDate(buckets.at(-1).at)}</text></svg>`
  if (period === 'page') return svg
  const rows = buckets.map(b => [time(b.at), number(b[key]), number(b.metricCounts[key]), `${number(b.metricCoverage[key])} / ${number(stationCount)}`])
  return svg + `<details><summary>查看各时段数值与覆盖</summary>${table(['时段起点', label + (unit ? `（${unit}）` : ''), '有效读数', '覆盖站点'], rows)}</details>`
}
function regional (trend) {
  if (!trend) return empty('暂无区域统计。')
  const { buckets, stationCount, period } = trend
  const coverage = buckets.reduce((max, b) => Math.max(max, b.coverage), 0)
  const cards = metrics.map(([key, label, unit]) => panel(label + (unit ? ` · ${unit}` : ''), `${number(buckets.reduce((n, b) => n + b.metricCounts[key], 0))} 条有效读数 · 按站等权`, trendChart(buckets, key, label, unit, stationCount, period))).join('')
  return `<div class="metrics">${metric('范围内站点', number(stationCount), '区域筛选结果')}${metric('窗口有效读数', number(buckets.reduce((n, b) => n + b.count, 0)), '至少一项指标有值')}${metric('最高时段覆盖', `${number(coverage)} / ${number(stationCount)}`, '有有效数据的站点')}${metric('分桶粒度', period === '24h' ? '1 小时' : '1 天', `${number(buckets.length)} 个连续时段`)}</div>${panel('统计口径', '', '<p>按原采集时间统计；旧版无采集时间，按接收时间统计；未校时记录不参与。每个指标先取同一站点在时段内的平均值，再对有值站点等权平均。无数据留空，图线不跨过缺测时段。</p>')}<div class="grid">${cards}</div>`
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
  const rows = stations.map(s => [stationLink(s), h(s.region || '未分区'), h(s.note || '—'), onlineTag(ctx.online(s)), time(ctx.lastUplinkAt(s.id))])
  let out = panel('站点名录', `当前范围共 ${stations.length} 站。点击站点名称查看接入档案与测量记录。`, table(['站点名称 / ID', '区域', '备注', '连接', '最近上行'], rows, '当前区域没有站点。'))
  if (ctx.isAdmin) {
    out += panel('新增站点', '站点后缀创建后不可更改。创建成功后将单独显示一次 MQTT 接入凭据。', editForm(null, ctx.csrfToken))
    if (stations.length) out += panel('编辑站点资料', '只能调整名称、区域和备注，不会重置凭据或更改消息主题。', stations.map(s => `<details><summary>${h(s.name || s.id)} · ${h(s.id)}</summary>${editForm(s, ctx.csrfToken)}</details>`).join(''))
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

export function renderHistory ({ station, history, batches, isAdmin, theme, back }) {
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
  return frame({ active: 'detail', title: `历史与批次 · ${station.name || id}`, theme, back, isAdmin,
    body: hero + controls + (batch ? ledger : '') + historyPlots(rows) + records + (batch ? '' : ledger) })
}

export const dashboardUI = { h, href, stationHref, frame, panel, tag, time, empty, definitions, table, pageLinks }

function detail (s, ctx) {
  if (!s) return empty('找不到该站点。')
  const counts = ctx.store.counts(s.id), readings = latestObservations(ctx.store, s.id, 30)
  const location = s.g2 === false ? null : ctx.store.latestLocation(s.id)
  return `<div class="metrics">${metric('当前连接', ctx.online(s) ? '在线' : '离线', '站点 MQTT 会话')}${metric('原始消息', number(counts.messages), '当前保留记录')}${metric('土壤读数', number(counts.readings), '已入库记录')}</div><div class="grid">${panel('站点档案', '', definitions([['站点 ID', s.id], ['名称', s.name], ['区域', s.region || '未分区'], ['备注', s.note || '—'], ['最近上行', time(ctx.lastUplinkAt(s.id))]]))}${panel('MQTT 接入信息', '仅列出客户端标识及主题，不显示口令。', definitions([['Client ID', s.clientId], ['上行主题', s.up], ['下行主题', s.down], ['回执主题', s.g2 !== false ? s.ack : '未启用']]))}</div>` +
    (ctx.r2 ? panel('设备设置与现场影像', ctx.r2.status,
      `<div class="actions"><a class="button" href="${href('/station/control', { id: s.id })}">设备设置与任务</a>${ctx.r2.album ? `<a href="${href('/station/photos', { id: s.id })}">彩色相册与上传状态</a>` : ''}</div>`) : '') +
    panel('最近土壤读数', '按原采集时间倒序列出 30 条，旧版按接收时间。未校时记录单独查询。',
      `<div class="actions history-actions"><a class="button" href="${historyHref(s.id)}">历史与批次</a><a href="${historyHref(s.id)}#batches">批次对账</a><a href="${historyHref(s.id, { scope: 'unset' })}">未校时记录</a></div>` +
      observationsTable(s.id, readings, '本站尚无带时间的土壤读数。')) + panel('定位记录', '', `<div class="entry">${signals(s, location, ctx)}</div>`) +
    positionHistory(s, location, ctx.locations)
}

export function renderDashboard ({ store, broker, stations, r2, locations, active = 'overview', region = '', period = '24h', stationId, isAdmin = false, csrfToken, locationSummary, sampleSummary, trend, ops, lastUplinkAt, mapKey = null, theme = 'auto', back = '/' }) {
  if (!Object.hasOwn(pages, active)) active = 'overview'
  if (!Object.hasOwn(periods, period)) period = '24h'
  const onlineIds = new Set(Object.values(broker.aedes.clients).map(c => c.id))
  // The browser key is exposed to the map page only.
  const mapPage = active === 'map' && Boolean(mapKey)
  const ctx = { store, r2, locations, online: s => onlineIds.has(s.clientId), region, isAdmin, csrfToken, locationSummary, sampleSummary, lastUplinkAt, mapKey: mapPage ? mapKey : null }
  const list = region ? stations.filter(s => s.region === region) : stations
  const station = active === 'detail' ? stations.find(s => s.id === stationId) : null
  const [, name, sub, eyebrow] = pages[active], title = station ? station.name || station.id : name
  const hero = `<div class="hero"><div><p class="eyebrow">${eyebrow}</p><h1>${h(title)}</h1><p class="hint">${h(sub)}</p></div><p class="stamp">页面快照 · 北京时间<strong>${time(Date.now())}</strong></p></div>`
  const body = { overview: () => overview(list, ctx), map: () => distribution(list, ctx), region: () => regional(trend), ops: () => operations(ops), stations: () => directory(list, ctx), detail: () => detail(station, ctx) }[active]()
  return frame({ active, title, isAdmin, theme, back, mapAssets: mapPage, filters: { region, period }, body: hero + (['detail', 'ops'].includes(active) ? '' : filtersForm(active, stations, region, period)) + body })
}

export function renderProvisioned ({ credentials: c, station, theme }) {
  const body = `<div class="hero"><div><p class="eyebrow">接入凭据</p><h1>站点已创建</h1><p class="hint">${h(station.name || station.id)} · ${h(station.id)}</p></div></div>` +
    panel('一次性接入凭据', '', '<p class="notice">密码仅在本次响应中显示，离开后不能在管理页找回。请立即存入受控的凭据保管工具，不要粘贴到日志或公开截图中。</p>' + definitions([['站点后缀', c.suffix], ['device_id', c.device_id], ['MQTT 用户名', c.username], ['MQTT 密码', c.password], ['Client ID', c.clientId], ['上行主题', c.up], ['下行主题', c.down], ['回执主题', c.ack]])) + `<div class="actions"><a class="button" href="${stationHref(station.id)}">查看站点详情</a><a href="/stations">返回站点管理</a></div>`
  return frame({ active: 'stations', title: '站点已创建', body, isAdmin: true, confidential: true, theme })
}

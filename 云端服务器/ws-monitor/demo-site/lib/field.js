import { regionTrend } from './analytics.js'

export const metrics = [['temperature_c', '土壤温度', '℃'], ['moisture_pct', '土壤湿度', '%'], ['ec_us_cm', '电导率', 'µS/cm'], ['ph', 'pH', '']]
const strokes = {
  temperature_c: 'M9 14.1V5a3 3 0 0 1 6 0v9.1a5 5 0 1 1-6 0ZM12 10v8m-1 0a1 1 0 1 0 2 0 1 1 0 1 0-2 0M18 6h2m-2 4h1',
  moisture_pct: 'M12 2C9.5 6 4.5 11 4.5 14.5a7.5 7.5 0 0 0 15 0C19.5 11 14.5 6 12 2ZM8.5 15q.3 2.5 3 3',
  ec_us_cm: 'M14 2 4 14h7l-1 8 10-12h-7l1-8Z',
  ph: 'M3 12h18M12 3a9 9 0 1 1 0 18 9 9 0 1 1 0-18ZM9 7.5h6M12 5v5m-3 6.5h6',
  layers: 'm2 7 10-5 10 5-10 5L2 7Zm0 5 10 5 10-5M2 17l10 5 10-5',
  land: 'M2 20 9 7l5 8 3-5 5 10ZM16 6a2 2 0 1 0 4 0 2 2 0 1 0-4 0ZM7 11l3 1 1-1',
  arrow: 'M4 12h16m-6-6 6 6-6 6',
  next: 'm9 5 7 7-7 7', prev: 'm15 5-7 7 7 7', down: 'm5 9 7 7 7-7',
  expand: 'M9 4H4v5m11-5h5v5M4 15v5h5m11-5v5h-5', shrink: 'M4 9h5V4m11 5h-5V4M9 20v-5H4m11 5v-5h5',
  pin: 'M20 10c0 6-8 12-8 12S4 16 4 10a8 8 0 1 1 16 0ZM9 10a3 3 0 1 0 6 0 3 3 0 1 0-6 0Z',
  play: 'M6 4v16l13-8L6 4Z', pause: 'M8 5v14m8-14v14',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 7v5l3.5 2',
  auto: 'M12 3a9 9 0 0 0 0 18zM12 3a9 9 0 0 1 0 18',
  light: 'M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4 19 5M7 12a5 5 0 1 0 10 0 5 5 0 1 0-10 0Z',
  dark: 'M20.5 14A9 9 0 0 1 10 3a9 9 0 1 0 10.5 11Z',
  flask: 'M8 3h8m-6 0v7l-6 9q-1 2 1.5 2h13q2.5 0 1.5-2l-6-9V3M7 15c2-2 6 2 10 0',
  chart: 'M4 20V10m5 10V4m6 16v-7m5 7V7', grid: 'M3 4h18v16H3V4Zm0 6h18M3 15h18M10 4v16',
  lines: 'M2 14l6-9 7 6 7-8M2 20l6-6 7 5 7-7', close: 'M5 5l14 14M5 19 19 5',
  station: 'M8 20h8M12 10v10m-2-12a2 2 0 1 1 4 0 2 2 0 0 1-4 0ZM7.4 3.5a6.5 6.5 0 0 0 0 9m9.2-9a6.5 6.5 0 0 1 0 9M4 1a10.5 10.5 0 0 0 0 14m16-14a10.5 10.5 0 0 1 0 14'
}
export const icon = key => `<svg class="icon i-${key}" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"><path d="${strokes[key]}"/></svg>`

// All plots share the same hourly buckets and their actual start times.
export function fieldData (store, views, now = Date.now()) {
  return views.map(({ s, r }) => {
    const { buckets } = regionTrend(store, [s.id], '24h', now)
    return {
      id: s.id, name: (s.name || s.id).replace(/（模拟）$/, ''), region: s.region || '', simulated: s.simulated ?? true,
      at: r?.observed_at ?? null, valid: Boolean(r?.valid),
      values: metrics.map(([key]) => r?.valid && Number.isFinite(r[key]) ? r[key] : null),
      timestamps: buckets.map(b => b.at),
      series: metrics.map(([key]) => buckets.map(b => b[key] == null ? null : +b[key].toFixed(3)))
    }
  })
}

const action = (type, label, body, extra = '') => `<button type="button" data-action="${type}" aria-label="${label}" title="${label}" ${extra}>${body}</button>`
const layers = ['地表植被', '根系与表土', '探头与土层']
const descriptions = [
  '草叶和枯落物覆盖地表，可以缓冲雨滴冲击，减轻表土流失。',
  '细根穿过表土，根隙为水分下渗提供通道。土壤湿度受降雨、蒸发和根系吸水影响。',
  '金属探针与土壤接触，采集温度、湿度、电导率和 pH。下方是所选站的最新读数。'
]

function profile () {
  return `<section class="profile" aria-label="土层剖面" hidden>
    <div class="cutaway"><img src="/static/art/soil-profile.webp" alt="带有植被、根系、砾石和四针传感器的土层剖面模型" loading="lazy">
      ${layers.map((label, i) => `<button type="button" data-layer="${i}" aria-label="${label}" aria-pressed="${i === 2}">${i + 1}</button>`).join('')}
    </div>
    <div class="profile-key"><h2>土层剖面</h2><p>结构示意 · 非现场地层或实测深度</p>
      <div>${layers.map((label, i) => `<button type="button" data-layer="${i}" aria-pressed="${i === 2}">${label}</button>`).join('')}</div>
      <div aria-live="polite">${descriptions.map((text, i) => `<p data-copy="${i}"${i === 2 ? '' : ' hidden'}>${text}</p>`).join('')}</div>
    </div></section>`
}

function comparisonPicker (data, h) {
  if (data.length < 2) return '<p class="comparison-picker enhanced">当前范围只有 1 站，多站对比请切换至<a href="/">全部区域</a>。</p>'
  return `<div class="comparison-picker enhanced" role="group" aria-label="多站趋势对比">
    <div class="comparison-tools">
      ${action('compare-pick', '选择站点', `${icon('lines')}选择站点${icon('down')}`, 'aria-controls="comparison-options" aria-expanded="false"')}
      <span class="comparison-summary" role="status">请至少选择 2 站</span>
      ${action('compare-open', '查看折线图', '查看折线图', 'aria-haspopup="dialog" aria-controls="comparison-dialog" disabled')}
    </div>
    <div id="comparison-options" hidden>
      <div class="comparison-bulk"><b>多站对比 · 近 24 小时</b>${action('compare-all', '全选', '全选')}${action('compare-clear', '清空', '清空')}</div>
      <div class="comparison-checks">${data.map(s => `<label><input type="checkbox" data-compare-station value="${h(s.id)}" autocomplete="off">${h(s.name)}</label>`).join('')}</div>
    </div>
    <dialog id="comparison-dialog" aria-labelledby="comparison-title" aria-describedby="comparison-period">
      <div class="comparison-heading"><div><h2 id="comparison-title">多站趋势对比</h2><p id="comparison-period">${data.some(s => s.simulated) ? '模拟数据 · ' : '设备数据 · '}近 24 小时 · 小时均值</p></div>
        ${action('compare-close', '关闭多站对比', icon('close'), 'autofocus')}</div>
      <div class="comparison-metrics" role="group" aria-label="折线图指标">${metrics.map(([, label], i) => `<button type="button" data-compare-metric="${i}" aria-pressed="${!i}">${label}</button>`).join('')}</div>
      <figure><figcaption class="comparison-caption"></figcaption>
        <svg class="comparison-chart" role="img"></svg><p class="comparison-empty" role="status" hidden></p>
        <p class="comparison-note">北京时间 · 横轴为时段起点，缺测处断线</p>
        <div class="comparison-legend" role="group" aria-label="点击图例突出显示站点"></div>
      </figure>
    </dialog>
  </div>`
}

export function fieldView (data, filters, groups, ui) {
  const { h, stationHref, time, valueUnit, inertJson } = ui
  const first = data[0]
  if (!first) return `<div class="hero"><h1>监测总览</h1></div>${filters}<p class="empty">筛选范围内没有站点。<a href="/">查看全部区域</a></p>`
  const count = new Set(data.map(s => s.region).filter(Boolean)).size
  const marks = ['near', 'west', 'bend'].map((position, i) => `<a class="mark-${position} station-mark" data-mark="${i}" ${data[i] ? `href="${stationHref(data[i].id)}"` : 'hidden'}${i === 0 ? ' aria-current="true"' : ''}><span class="mark-label"><i></i><b>${h(data[i]?.name)}</b>${icon('next')}</span><span class="target"></span></a>`).join('')
  const dials = metrics.map(([key, label, unit], i) => `<div class="dial" data-dial="${i}"><dt>${icon(key)}${label}</dt><dd><strong>${valueUnit(first.values[i], unit)}</strong>
    <svg class="spark" viewBox="0 0 112 34" role="img" aria-label="${label}近 24 小时各小时均值"><title>近 24 小时 · 每小时均值，缺测时断开</title><path/><g/></svg></dd></div>`).join('')
  const station = `<section class="station-strip" aria-label="当前站点观测">
    <div class="station-title"><div><h2 aria-live="polite">${h(first.name)}</h2><span class="sample-status" role="status">${first.valid ? (first.simulated ? '模拟观测 · 非现场' : '设备观测') : '暂无有效读数'}</span></div>
      <p>${icon('clock')}<time>${time(first.at)}</time></p></div>
    <dl class="dial-bank">${dials}</dl>
    <a class="more" href="${stationHref(first.id)}">站点详情${icon('arrow')}</a></section>`
  return `<div class="field" data-count="${data.length}">
    <section class="scene" aria-label="河谷监测场景">
      <div class="valley"><div class="panorama">
        <picture><source media="(max-width: 680px)" srcset="/static/art/river-bank-mobile.webp"><img data-full-bleed src="/static/art/river-bank.webp" alt="河谷监测示意：草甸、浅滩和河道两岸的太阳能监测设备" fetchpriority="high" width="2940" height="1200"></picture>
        <video data-full-bleed muted loop playsinline preload="none" aria-hidden="true" src="/static/art/river-current.webm"></video>
        ${marks}</div>
        <div class="field-title"><h1>监测总览</h1><p><b>${count}</b> 个区域<span></span><b>${data.length}</b> 座站点</p></div>
      </div>${profile()}
      <div class="scene-tools enhanced">
        ${action('section', '切换土层剖面', `<span>${icon('layers')}土层剖面</span><span>${icon('land')}河谷全景</span>`, 'aria-pressed="false"')}
        ${action('motion', '暂停流水', icon('pause') + icon('play'), 'aria-pressed="false"')}
        ${action('expand', '放大场景', icon('expand') + icon('shrink'), 'aria-pressed="false"')}
      </div>
      <div class="scene-bottom enhanced"><div class="station-stepper"${data.length < 2 ? ' hidden' : ''}>${action('prev', '上一站', icon('prev'))}<span><b>01</b> / ${String(data.length).padStart(2, '0')}</span>${action('next', '下一站', icon('next'))}</div>
        <div class="scene-legend">站点位置示意 · <a href="/map${first.region && count === 1 ? `?region=${encodeURIComponent(first.region)}` : ''}">查看地图${icon('arrow')}</a></div></div>
    </section>${station}
    <section class="compare" aria-label="站点对照"><div class="compare-bar"><h2>站点对照</h2>${filters}
      <div class="scale-select enhanced" role="group" aria-label="对照指标">${metrics.map(([, label], i) => `<button type="button" data-scale="${i}" aria-pressed="${!i}">${label}</button>`).join('')}</div>
      <div class="layout-select enhanced" role="group" aria-label="对照方式">${action('chart','图表对照',icon('chart'),'aria-pressed="true"')}${action('grid','全部读数',icon('grid'),'aria-pressed="false"')}</div></div>
      ${comparisonPicker(data, h)}
      <div class="compare-plot enhanced"><div class="rank-rail">${data.map((s, i) => `<button type="button" data-station="${i}"><span class="rank-value"></span><span class="rank-bar"><i></i></span><span class="rank-name">${s.region && s.name.startsWith(s.region) ? `<span>${h(s.region)}</span>${h(s.name.slice(s.region.length))}` : h(s.name)}</span></button>`).join('')}</div></div>
      <div class="station-index">${groups}</div>
      <div class="compare-notes"><span class="range-note">${metrics[0][1]} · ${metrics[0][2]}</span><span class="refresh enhanced"><span role="status">每 5 秒模拟采样</span>${action('refresh', '暂停自动刷新', icon('pause') + icon('play') + '<span>暂停刷新</span>', 'aria-pressed="false"')}</span></div>
    </section><script type="application/json" id="observations">${inertJson(data)}</script></div>`
}

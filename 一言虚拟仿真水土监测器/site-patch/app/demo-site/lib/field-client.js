// Enhanced controls are served only by the read-only demo. Keep the server links usable without JS.
(function () {
  'use strict'
  const one = (s, root = document) => root.querySelector(s)
  const all = (s, root = document) => [...root.querySelectorAll(s)]
  const action = name => one(`[data-action="${name}"]`)
  const press = (el, down) => el.setAttribute('aria-pressed', String(down))
  const label = (el, text) => { el.title = text; el.setAttribute('aria-label', text) }
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  const clock = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
  const time = at => Number.isFinite(at) ? clock.format(at) : '暂无观测'
  const number = n => Number.isFinite(n) ? n.toLocaleString('zh-CN', { maximumFractionDigits: 2 }) : '—'
  const field = one('.field')
  const mode = document.body.dataset.view
  let refreshButton = action('refresh')
  const genericMode = !refreshButton && ['stations', 'ops', 'history'].includes(mode)
  if (!refreshButton && !genericMode) return
  if (genericMode) {
    const stamp = one('.stamp') || one('.hero .actions')
    if (stamp) {
      refreshButton = document.createElement('button')
      refreshButton.type = 'button'; refreshButton.className = 'refresh enhanced'; refreshButton.dataset.action = 'refresh'
      refreshButton.setAttribute('aria-pressed', 'false')
      const buttonText = document.createElement('span'); buttonText.textContent = '暂停刷新'; refreshButton.append(buttonText)
      const state = document.createElement('span'); state.className = 'update-state'; state.setAttribute('role', 'status')
      stamp.prepend(state, refreshButton)
    }
  }
  if (!refreshButton) return

  let paused = false, stale = false, failed = false, checking = false, timer, last = 0
  let data, index, metric, inView = true, moving = !reduced.matches
  const video = one('.valley video')
  const controls = all('[data-scale]')
  const marks = all('[data-mark]')
  const bars = all('[data-station]')
  const names = ['土壤温度', '土壤湿度', '电导率', 'pH']
  const units = ['℃', '%', 'µS/cm', '']

  function status () {
    const msg = paused ? '刷新已暂停' : failed ? '刷新失败，保留上次读数' : stale ? '数据未更新' : ''
    const text = one('.update-state') || one('.refresh [role=status]')
    if (text) text.textContent = mode === 'history'
      ? `历史查询快照 · 最新观测 ${last ? time(last) : '读取中'}${msg ? ` · ${msg}` : ''}`
      : msg || (document.body.dataset.source === 'virtual' ? '模拟站点观测 · 自动刷新' : data?.some(s => s.simulated) ? '真实与模拟观测约每 5 秒刷新' : '真实设备观测 · 自动刷新')
    text?.classList.toggle('late', Boolean(msg))
    if (field && data?.length) {
      const flag = one('.sample-status')
      if (flag) {
        flag.textContent = !data[index].valid ? '暂无有效读数' : paused ? '刷新已暂停' : failed || stale ? '数据未更新' : data[index].simulated ? '模拟观测 · 非现场' : '设备观测'
        flag.classList.toggle('late', Boolean(msg) || !data[index].valid)
      }
    }
  }

  function sparkline (el, values) {
    const valid = values.filter(Number.isFinite)
    el.hidden = !valid.length
    const low = Math.min(...valid), range = Math.max(...valid) - low
    let d = '', pen = false
    const dots = one('g', el)
    dots.replaceChildren()
    values.forEach((v, i) => {
      if (!Number.isFinite(v)) { pen = false; return }
      const x = 3 + 106 * i / (values.length - 1), y = range ? 29 - (v - low) * 24 / range : 17
      d += `${pen ? 'L' : 'M'}${x.toFixed(1)} ${y.toFixed(1)} `
      if (!Number.isFinite(values[i + 1])) {
        const dot = document.createElementNS('http://www.w3.org/2000/svg', 'circle')
        dot.setAttribute('cx', x); dot.setAttribute('cy', y); dot.setAttribute('r', '2.8')
        dots.append(dot)
      }
      pen = true
    })
    one('path', el).setAttribute('d', d)
  }

  function remember () {
    const url = new URL(location.href)
    url.searchParams.set('focus', data[index].id)
    if (metric) url.searchParams.set('scale', String(metric)); else url.searchParams.delete('scale')
    if (field.classList.contains('is-section')) url.searchParams.set('section', 'soil'); else url.searchParams.delete('section')
    if (field.classList.contains('show-grid')) url.searchParams.set('layout', 'all'); else url.searchParams.delete('layout')
    history.replaceState(null, '', url)
    for (const link of all('.theme a')) {
      const theme = new URL(link.href)
      theme.searchParams.set('back', url.pathname + url.search)
      link.href = theme
    }
  }

  function drawComparison () {
    const values = data.map(s => s.values[metric]).filter(Number.isFinite)
    const low = Math.min(0, ...values), high = Math.max(0, ...values)
    const span = high - low || 1
    const rail = one('.rank-rail')
    rail.style.setProperty('--zero', `${100 * (-low / span)}%`)
    rail.style.setProperty('--stations', data.length)
    bars.forEach((bar, i) => {
      const v = data[i].values[metric]
      const unit = units[metric]
      const display = number(v)
      one('.rank-value', bar).textContent = display
      const fill = one('.rank-bar i', bar)
      fill.style.transform = `translateX(-50%) scaleY(${Number.isFinite(v) ? Math.abs(v) / span : 0})`
      fill.style.transformOrigin = v < 0 ? 'top' : 'bottom'
      fill.style.bottom = `calc(var(--zero) - ${v < 0 ? 100 : 0}%)`
      label(bar, `${data[i].name} · ${names[metric]} ${display} ${unit} · ${time(data[i].at)}`)
      bar.classList.toggle('absent', !Number.isFinite(v))
    })
    controls.forEach((b, i) => press(b, metric === i))
    one('.range-note').textContent = `${names[metric]}${units[metric] ? `（${units[metric]}）` : ''} · 各站最新观测`
    rail.dataset.metric = metric
  }

  const comparison = one('#comparison-dialog')
  const svg = (tag, attrs, text) => {
    const el = document.createElementNS('http://www.w3.org/2000/svg', tag)
    for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value)
    if (text != null) el.textContent = text
    return el
  }

  function setupComparison () {
    const storageKey = 'field.comparison.stations'
    const boxes = all('[data-compare-station]')
    const pick = action('compare-pick'), open = action('compare-open')
    const options = one('#comparison-options'), legend = one('.comparison-legend')
    const chart = one('.comparison-chart'), empty = one('.comparison-empty')
    const switches = all('[data-compare-metric]')
    const hour = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    const shapes = ['M-3 0a3 3 0 1 0 6 0a3 3 0 1 0-6 0', 'M-3-3h6v6h-6Z', 'M0-4l4 4-4 4-4-4Z', 'M0-4l4 7h-8Z', 'M-4-3h8L0 4Z']
    const patterns = ['none', '8 4', '3 4', '9 3 2 3']
    const selected = () => data.filter((s, i) => boxes[i].checked)
    let scale = metric, highlight = -1

    function summarize () {
      const stations = selected()
      const count = stations.length
      const summary = one('.comparison-summary')
      summary.textContent = !count ? '多站对比 · 请至少选择 2 站' : count === 1 ? '已选 1 站 · 再选 1 站即可对比' : `已选 ${count} 站 · ${stations.slice(0, 3).map(s => s.name).join('、')}${count > 3 ? '等' : ''}`
      open.disabled = count < 2
      action('compare-all').disabled = count === boxes.length
      action('compare-clear').disabled = !count
      try { sessionStorage.setItem(storageKey, JSON.stringify(stations.map(s => s.id))) } catch { /* Storage may be disabled. */ }
    }
    let saved = []
    try { saved = JSON.parse(sessionStorage.getItem(storageKey)) } catch { /* Ignore malformed selections. */ }
    for (const box of boxes) {
      box.checked = Array.isArray(saved) && saved.includes(box.value)
      box.onchange = summarize
    }
    summarize()
    pick.onclick = () => {
      options.hidden = !options.hidden
      pick.setAttribute('aria-expanded', String(!options.hidden))
    }
    for (const [key, checked] of [['compare-all', true], ['compare-clear', false]]) {
      action(key).onclick = () => {
        for (const box of boxes) box.checked = checked
        summarize()
      }
    }

    function trace (i, d) {
      return svg('path', { class: 'comparison-line', d, fill: 'none', stroke: 'currentColor', 'stroke-dasharray': patterns[i % patterns.length] })
    }
    function marker (i, x, y) {
      return svg('path', { d: shapes[i % shapes.length], fill: 'currentColor', transform: `translate(${x} ${y})` })
    }
    function draw () {
      if (!comparison.open) return
      const stations = selected(), times = stations[0].timestamps
      const series = stations.map(s => s.series[scale])
      const unit = units[scale], heading = `${names[scale]}${unit ? `（${unit}）` : ''} · ${stations.length} 站`
      one('.comparison-caption').textContent = heading
      switches.forEach((b, i) => press(b, scale === i))
      const width = Math.max(260, chart.parentElement.clientWidth), height = width < 500 ? 232 : 296
      const plot = comparisonGeometry(series, width, height)
      empty.hidden = Boolean(plot)
      empty.textContent = plot ? '' : `所选站点近 24 小时暂无${names[scale]}有效数据`
      chart.toggleAttribute('hidden', !plot)
      chart.replaceChildren()
      stations.forEach((s, i) => {
        const button = legend.children[i]
        press(button, highlight === i)
        one('span', button).textContent = s.name + (series[i].some(Number.isFinite) ? '' : '（缺测）')
      })
      if (!plot) return
      chart.setAttribute('viewBox', `0 0 ${width} ${height}`)
      chart.append(svg('title', {}, `${heading} · ${data.some(s => s.simulated) ? '模拟/设备数据' : '设备数据'} · 近 24 小时 · 小时均值`))
      const { left, right, bottom, ticks, xs, lines } = plot
      for (const { y, label } of ticks) {
        chart.append(svg('path', { class: 'comparison-guide', d: `M${left} ${y}H${right}` }), svg('text', { x: left - 8, y: y + 4, 'text-anchor': 'end' }, label))
      }
      chart.append(svg('path', { class: 'comparison-axis', d: `M${left} 14V${bottom}H${right}`, fill: 'none' }))
      const intervals = Math.min(8, Math.floor((right - left) / 58))
      for (let n = 0; n <= intervals; n++) {
        const j = Math.round(n * (times.length - 1) / intervals)
        chart.append(svg('text', { x: xs[j], y: bottom + 22, 'text-anchor': 'middle' }, hour.format(times[j])))
      }
      lines.forEach(({ d, points }, i) => {
        if (!d) return
        const group = svg('g', { class: `comparison-trace color-${i % 7}`, 'data-series': i, opacity: highlight < 0 || highlight === i ? 1 : 0.15 })
        group.append(trace(i, d))
        for (const { x, y, j, edge } of points) {
          const dot = edge || j % 4 === i % 4 || highlight === i ? marker(i, x, y) : svg('circle', { cx: x, cy: y, r: 4, fill: 'transparent' })
          dot.append(svg('title', {}, `${stations[i].name} · ${hour.format(times[j])} · ${series[i][j]} ${unit}`))
          group.append(dot)
        }
        chart.append(group)
      })
    }
    switches.forEach((b, i) => { b.onclick = () => { scale = i; draw() } })
    open.onclick = () => {
      highlight = -1
      legend.replaceChildren()
      selected().forEach((s, i) => {
        const b = document.createElement('button')
        b.type = 'button'
        const swatch = svg('svg', { class: `color-${i % 7}`, viewBox: '0 0 36 14', 'aria-hidden': true })
        swatch.append(trace(i, 'M1 7H35'), marker(i, 18, 7))
        b.append(swatch, document.createElement('span'))
        b.onclick = () => { highlight = highlight === i ? -1 : i; draw() }
        legend.append(b)
      })
      comparison.showModal()
      comparison.scrollTop = 0
      draw()
    }
    action('compare-close').onclick = () => comparison.close()
    comparison.addEventListener('close', () => open.focus({ preventScroll: true }))
    comparison.addEventListener('click', e => {
      if (e.target !== comparison) return
      const r = comparison.getBoundingClientRect()
      if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) comparison.close()
    })
    new ResizeObserver(draw).observe(comparison)
    return draw
  }

  function showStation (next, reveal = false) {
    index = (next + data.length) % data.length
    const station = data[index]
    const start = Math.floor(index / 3) * 3
    marks.forEach((el, i) => {
      const point = data[start + i]
      el.hidden = !point
      if (!point) return
      el.href = `/station?${new URLSearchParams({ id: point.id })}`
      one('b', el).textContent = point.name
      label(el, `${index === start + i ? '当前站点' : '选择'}：${point.name}`)
      if (index === start + i) el.setAttribute('aria-current', 'true'); else el.removeAttribute('aria-current')
    })
    field.dataset.position = index - start
    one('.station-stepper b').textContent = String(index + 1).padStart(2, '0')
    one('.station-title h2').textContent = station.name
    one('.station-title time').textContent = time(station.at)
    const params = new URLSearchParams({ id: station.id })
    const region = new URLSearchParams(location.search).get('region')
    if (region) params.set('region', region)
    one('.station-strip .more').href = `/station?${params}`
    all('.dial').forEach((el, i) => {
      one('strong', el).firstChild.nodeValue = number(station.values[i])
      sparkline(one('svg.spark', el), station.series[i])
    })
    bars.forEach((bar, i) => press(bar, i === index))
    if (reveal) {
      const rail = one('.rank-rail'), bar = bars[index]
      const dx = bar.getBoundingClientRect().left - rail.getBoundingClientRect().left
      if (dx < 0 || dx + bar.offsetWidth > rail.clientWidth) rail.scrollBy({ left: dx - (rail.clientWidth - bar.offsetWidth) / 2, behavior: reduced.matches ? 'instant' : 'smooth' })
    }
    status()
  }

  function playWater () {
    if (!video) return
    if (moving && inView && !document.hidden && !field.classList.contains('is-section')) {
      video.play().catch(err => {
        if (err.name === 'AbortError') return
        moving = false
        action('motion').hidden = Boolean(video.error)
        playWater()
      })
    } else video.pause()
    press(action('motion'), !moving)
    label(action('motion'), moving ? '暂停流水' : '播放流水')
  }

  function section (active) {
    field.classList.toggle('is-section', active)
    one('.profile').hidden = !active
    one('.valley').hidden = active
    action('motion').hidden = active || Boolean(video.error)
    press(action('section'), active)
    label(action('section'), active ? '返回河谷全景' : '切换土层剖面')
    playWater()
  }

  function layout (grid) {
    field.classList.toggle('show-grid', grid)
    press(action('chart'), !grid); press(action('grid'), grid)
  }

  function enlarge (expand) {
    field.classList.toggle('expanded', expand)
    document.documentElement.classList.toggle('viewing', expand)
    for (const el of all('.console-bar,footer,.compare,.skip')) el.inert = expand
    press(action('expand'), expand)
    label(action('expand'), expand ? '收起场景' : '放大场景')
  }

  let redrawComparison
  if (field) {
    data = JSON.parse(one('#observations').textContent)
    last = Math.max(0, ...data.map(s => s.at))
    const params = new URLSearchParams(location.search)
    metric = Math.max(0, [0, 1, 2, 3].indexOf(Number(params.get('scale'))))
    drawComparison()
    if (comparison) redrawComparison = setupComparison()
    layout(params.get('layout') === 'all')
    showStation(Math.max(0, data.findIndex(s => s.id === params.get('focus'))), true)
    section(params.get('section') === 'soil')
    function select (i) { showStation(i, true); remember() }
    marks.forEach((el, i) => el.addEventListener('click', e => {
      if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return
      e.preventDefault()
      const target = Math.floor(index / 3) * 3 + i
      if (target === index) { one('.station-strip .more').click(); return }
      select(target)
    }))
    action('prev').onclick = () => select(index - 1)
    action('next').onclick = () => select(index + 1)
    action('section').onclick = () => { section(!field.classList.contains('is-section')); remember() }
    action('motion').onclick = () => { moving = !moving; playWater() }
    action('expand').onclick = () => enlarge(!field.classList.contains('expanded'))
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && field.classList.contains('expanded')) { enlarge(false); action('expand').focus() }
      if (e.altKey || e.metaKey || e.ctrlKey || !e.target.closest('.scene,.station-strip,.rank-rail')) return
      if (['ArrowLeft', 'ArrowRight'].includes(e.key)) {
        e.preventDefault(); select(index + (e.key === 'ArrowLeft' ? -1 : 1))
        if (e.target.closest('.rank-rail')) bars[index].focus({ preventScroll: true })
      }
    })
    let touch
    one('.scene').addEventListener('touchstart', e => { touch = e.touches.length === 1 ? e.touches[0] : null }, { passive: true })
    one('.scene').addEventListener('touchend', e => {
      if (!touch) return
      if (!e.changedTouches.length) { touch = null; return }
      const dx = touch.clientX - e.changedTouches[0].clientX
      if (Math.abs(dx) > 56 && Math.abs(dx) > 1.6 * Math.abs(touch.clientY - e.changedTouches[0].clientY)) select(index + Math.sign(dx))
      touch = null
    }, { passive: true })
    const layers = all('[data-layer]')
    for (const b of layers) b.onclick = () => {
      layers.forEach(el => press(el, el.dataset.layer === b.dataset.layer))
      all('[data-copy]').forEach(el => { el.hidden = el.dataset.copy !== b.dataset.layer })
    }
    bars.forEach((b, i) => { b.onclick = () => {
      select(i)
      if (one('.station-strip').getBoundingClientRect().top < 0) one('.station-strip').scrollIntoView({ block: 'center', behavior: reduced.matches ? 'instant' : 'smooth' })
    } })
    controls.forEach((b, i) => { b.onclick = () => { metric = i; drawComparison(); remember() } })
    action('chart').onclick = () => { layout(false); showStation(index, true); remember() }
    action('grid').onclick = () => { layout(true); remember() }
    one('.filters select').onchange = e => {
      const url = new URL(location.href)
      url.searchParams.set('region', e.target.value)
      url.searchParams.delete('focus')
      location.assign(url)
    }
    reduced.addEventListener('change', () => { moving = !reduced.matches; playWater() })
    new IntersectionObserver(([entry]) => { inView = entry.isIntersecting; playWater() }).observe(one('.scene'))
  }

  // A snapshot is applied only to the appropriate read-only sections. Never replace
  // the navigation, video, filter values, keyboard focus, or an open data table.
  function updateReport (doc) {
    const selectors = mode === 'region'
      ? ['.atlas-summary', '.atlas-reading', '.trend-plot', '.source-figure', '.source-legend', '.volume-plot', '.atlas-report .fold-body']
      : mode === 'detail'
        ? ['.station-current .hint', '.station-current-values', '.station-actions .tag', 'main > .fold .fold-body']
        : mode === 'stations'
          ? ['.directory']
          : mode === 'ops' ? ['main > .metrics', 'main > .panel'] : []
    if (mode === 'history') {
      const status = one('.update-state')
      if (status) status.textContent = '历史为查询快照；新读数不会改变当前检索范围或页码'
    }
    if (mode === 'region' && Boolean(one('.atlas-board')) !== Boolean(one('.atlas-board', doc))) selectors.push('.atlas-report')
    for (const selector of selectors) {
      const nodes = all(selector, doc)
      all(selector).forEach((el, i) => {
        if (!nodes[i] || el.contains(document.activeElement)) return
        const scroll = one('.scroller', el)?.scrollLeft
        el.replaceWith(nodes[i])
        if (scroll && one('.scroller', nodes[i])) one('.scroller', nodes[i]).scrollLeft = scroll
      })
    }
    if (one('.stamp time') && one('.stamp time', doc)) one('.stamp time').textContent = one('.stamp time', doc).textContent
  }

  function updateField (doc) {
    const next = JSON.parse(one('#observations', doc).textContent)
    if (next.length !== data.length || next.some((s, i) => s.id !== data[i].id)) throw Error('Station selection changed')
    data = next
    drawComparison(); showStation(index)
    redrawComparison?.()
    const rows = all('.station-row', doc)
    all('.station-row').forEach((el, i) => {
      for (const part of ['.station-observed', '.station-readings']) one(part, el).replaceWith(one(part, rows[i]))
    })
  }

  async function check () {
    clearTimeout(timer)
    if (paused || checking || document.hidden) return
    checking = true
    try {
      const response = await fetch(location.pathname + location.search, {
        headers: { 'X-Demo-After': String(last) }, cache: 'no-store', signal: AbortSignal.timeout(10000)
      })
      if (!response.ok || !response.headers.has('X-Observation-Time')) throw Error('No sample time')
      if (paused) return
      if (response.status !== 204) {
        const doc = new DOMParser().parseFromString(await response.text(), 'text/html')
        if (paused) return
        if (field) updateField(doc); else updateReport(doc)
      }
      last = Number(response.headers.get('X-Observation-Time'))
      stale = !last || Date.now() - last > 20000
      failed = false
    } catch { failed = true } finally {
      checking = false; status()
      if (!paused && !document.hidden) timer = setTimeout(check, 5000)
    }
  }
  refreshButton.onclick = () => {
    paused = !paused
    press(refreshButton, paused)
    label(refreshButton, paused ? '恢复自动刷新' : '暂停自动刷新')
    one('span', refreshButton).textContent = paused ? '恢复刷新' : '暂停刷新'
    status(); check()
  }
  document.addEventListener('visibilitychange', () => { playWater(); check() })
  document.body.classList.add('interactive')
  if (field) showStation(index, true)
  timer = setTimeout(check, 5000)
})()

// One shared domain for all selected stations. Keep every hourly slot, including gaps.
function comparisonGeometry (series, width, height) {
  const values = series.flat().filter(Number.isFinite)
  if (!values.length) return null
  const low = Math.min(...values), high = Math.max(...values)
  const left = 78, right = width - 24, bottom = height - 31, top = 14
  const size = Math.max(...series.map(row => row.length))
  const xs = Array.from({ length: size }, (_, j) => left + (right - left) * (size === 1 ? 0.5 : j / (size - 1)))
  const span = high - low
  // Divide first when the two extrema have opposite signs near the numeric limit.
  const ratio = v => !span ? 0.5 : Number.isFinite(span) ? (v - low) / span : (v / 2 - low / 2) / (high / 2 - low / 2)
  const ticks = (span ? [0, 0.25, 0.5, 0.75, 1] : [0.5]).map(t => {
    const v = low * (1 - t) + high * t
    const label = String(+v.toFixed(5))
    return { y: bottom - (bottom - top) * t, label: label.length > 9 ? v.toExponential(1) : label }
  })
  const lines = series.map(row => {
    const points = []
    let d = ''
    row.forEach((value, j) => {
      if (!Number.isFinite(value)) return
      const x = xs[j].toFixed(2), y = (bottom - (bottom - top) * ratio(value)).toFixed(2)
      const start = !Number.isFinite(row[j - 1])
      d += `${start ? 'M' : 'L'}${x} ${y}`
      points.push({ j, x, y, edge: start || !Number.isFinite(row[j + 1]) })
    })
    return { d, points }
  })
  return { left, right, bottom, ticks, xs, lines }
}

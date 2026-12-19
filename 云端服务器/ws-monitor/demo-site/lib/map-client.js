// Tianditu base map. Mixed-site analysis uses same-origin station observations.
(function () {
  'use strict'
  var el = document.getElementById('tdt-map')
  var dataEl = document.getElementById('tdt-map-data')
  if (!el || !dataEl || !window.L) return
  var data = JSON.parse(dataEl.textContent)
  var L = window.L
  var china = L.latLngBounds([3, 72], [54.5, 136])
  var current = 'vec', labelOn = true
  function tdt (layer, maxZoom) {
    return L.tileLayer('https://t{s}.tianditu.gov.cn/' + layer + '_w/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0' +
      '&LAYER=' + layer + '&STYLE=default&TILEMATRIXSET=w&FORMAT=tiles&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}&tk=' + encodeURIComponent(data.key), {
      subdomains: '01234567', minZoom: 3, maxZoom: maxZoom, maxNativeZoom: maxZoom, bounds: china,
      referrerPolicy: 'strict-origin-when-cross-origin',
      attribution: '<a href="https://www.tianditu.gov.cn/" target="_blank" rel="noopener noreferrer">天地图 · www.tianditu.gov.cn</a>'
    })
  }
  var labels = { vec: tdt('cva', 18), img: tdt('cia', 18), ter: tdt('cta', 14) }
  var bases = { vec: tdt('vec', 18), img: tdt('img', 18), ter: tdt('ter', 14) }
  var maxZoom = { vec: 18, img: 18, ter: 14 }
  var map = L.map(el, { minZoom: 3, maxZoom: 18, maxBounds: china.pad(0.1), maxBoundsViscosity: 0.8, worldCopyJump: false })
  map.attributionControl.setPrefix(false)
  var tileStatus = document.getElementById('tdt-status')
  var tileLoaded = false, tileErrors = 0
  Object.keys(bases).forEach(function (key) {
    bases[key].on('tileload', function () {
      if (current !== key) return
      tileLoaded = true; tileErrors = 0
      if (tileStatus) tileStatus.hidden = true
    })
    bases[key].on('tileerror', function () {
      if (current !== key) return
      if (tileStatus && ++tileErrors >= 6) {
        tileStatus.textContent = '天地图底图暂未加载成功，请检查网络及天地图 Key 的域名授权。站点标记仍可点击查看。'
        tileStatus.hidden = false
      }
    })
  })
  setTimeout(function () {
    if (tileStatus && !tileLoaded) {
      tileStatus.textContent = '天地图底图仍在加载，可检查网络及天地图 Key 的域名授权。'
      tileStatus.hidden = false
    }
  }, 12000)
  bases.vec.addTo(map); labels.vec.addTo(map)
  var group = L.featureGroup().addTo(map)
  var markers = new Map()
  var names = ['土壤温度', '土壤湿度', '电导率', 'pH']
  var keys = ['temperature_c', 'moisture_pct', 'ec_us_cm', 'ph']
  var units = ['℃', '%', 'µS/cm', '']
  var clock = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
  function time (at) { return Number.isFinite(at) ? clock.format(at) : '暂无观测' }
  function number (v) { return Number.isFinite(v) ? v.toLocaleString('zh-CN', { maximumFractionDigits: 2 }) : '—' }
  function textNode (tag, text) { var node = document.createElement(tag); node.textContent = text; return node }
  function stationId (s) { return s.id || s.href }
  function popup (s) {
    var box = document.createElement('div'); box.className = 'tdt-pop'
    var a = document.createElement('a'); a.href = s.href || '/station?' + new URLSearchParams({ id: s.id }); a.textContent = s.name
    var strong = document.createElement('strong'); strong.appendChild(a); box.appendChild(strong)
    var lines = s.lines || [
      data.demo || s.source === 'simulated' ? '模拟数据 · 非现场实测' : s.source === 'venue-default-approximate' ? '场馆默认位置 · 非GNSS结果' : '真实站点观测', '区域：' + s.region,
      '坐标 (WGS-84)：' + s.lat.toFixed(6) + '°, ' + s.lon.toFixed(6) + '°',
      '观测时间：' + time(s.observedAt),
      keys.map(function (key, i) { return names[i] + ' ' + number(s.valid ? s[key] : null) + ' ' + units[i] }).join(' · ')
    ]
    lines.forEach(function (line) { box.appendChild(textNode('p', line)) })
    return box
  }
  function updateMarkers (stations) {
    var ids = new Set()
    stations.forEach(function (s) {
      var id = stationId(s); ids.add(id)
      var m = markers.get(id)
      if (!m) {
        m = L.circleMarker([s.lat, s.lon], { radius: 8, className: s.online ? 'site' : 'site off' }).addTo(group)
        m.bindPopup(popup(s)); m.bindTooltip(s.name, { direction: 'top', offset: [0, -8] }); markers.set(id, m)
      } else {
        m.setLatLng([s.lat, s.lon]); m.getPopup().setContent(popup(s))
      }
    })
    markers.forEach(function (m, id) { if (!ids.has(id)) { group.removeLayer(m); markers.delete(id) } })
  }
  updateMarkers(data.stations)
  if (data.stations.length === 1) map.setView([data.stations[0].lat, data.stations[0].lon], 13)
  else if (data.stations.length > 1) map.fitBounds(group.getBounds().pad(0.25), { maxZoom: 13 })
  else map.fitBounds(china)
  if (data.live) {
    var liveTimer = null, liveBusy = false
    async function refreshLive () {
      clearTimeout(liveTimer)
      if (liveBusy || document.hidden) return
      liveBusy = true
      try {
        var query = new URLSearchParams(location.search)
        var response = await fetch('/api/demo-map?' + new URLSearchParams({ region: query.get('region') || '' }), { credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(8000) })
        if (!response.ok) throw Error('map refresh failed')
        var payload = await response.json()
        if (!Array.isArray(payload.stations)) throw Error('invalid map response')
        updateMarkers(payload.stations)
      } catch {} finally { liveBusy = false; if (!document.hidden) liveTimer = setTimeout(refreshLive, 5000) }
    }
    document.addEventListener('visibilitychange', function () { if (document.hidden) clearTimeout(liveTimer); else refreshLive() })
    window.addEventListener('pagehide', function () { clearTimeout(liveTimer) }, { once: true })
    liveTimer = setTimeout(refreshLive, 5000)
  }
  var border = tdt('ibo', 18)
  function choose (key) {
    map.removeLayer(bases[current]); map.removeLayer(labels[current]); current = key
    tileLoaded = false; tileErrors = 0
    el.setAttribute('data-base', key); bases[key].addTo(map)
    if (labelOn) labels[key].addTo(map)
    bases[key].bringToBack(); map.setMaxZoom(maxZoom[key])
    if (map.getZoom() > maxZoom[key]) map.setZoom(maxZoom[key])
  }
  var bar = document.getElementById('tdt-layers')
  if (bar) bar.addEventListener('change', function (e) {
    var t = e.target
    if (t.name === 'base') choose(t.value)
    else if (t.name === 'labels') { labelOn = t.checked; if (labelOn) labels[current].addTo(map); else map.removeLayer(labels[current]) }
    else if (t.name === 'border') { if (t.checked) border.addTo(map); else map.removeLayer(border) }
  })
    if (data.live) {
      var liveTimer = null, liveBusy = false
      async function refreshLive () {
        clearTimeout(liveTimer)
        if (liveBusy || document.hidden) return
        liveBusy = true
        try {
          var query = new URLSearchParams(location.search)
          var response = await fetch('/api/demo-map?' + new URLSearchParams({ region: query.get('region') || '' }), { credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(8000) })
          if (!response.ok) throw Error('map refresh failed')
          var payload = await response.json()
          if (!Array.isArray(payload.stations)) throw Error('invalid map response')
          updateMarkers(payload.stations)
        } catch {} finally { liveBusy = false; if (!document.hidden) liveTimer = setTimeout(refreshLive, 5000) }
      }
      document.addEventListener('visibilitychange', function () { if (document.hidden) clearTimeout(liveTimer); else refreshLive() })
      window.addEventListener('pagehide', function () { clearTimeout(liveTimer) }, { once: true })
      liveTimer = setTimeout(refreshLive, 5000)
    }
    if (!data.analysis) return


  var $ = function (id) { return document.getElementById(id) }
  var selectionButton = $('map-select'), clearButton = $('map-clear'), canvas = $('terrain-canvas')
  if (!selectionButton || !canvas) return
  var selectedBounds = null, rectangle = null, choosing = false, dragStart = null, pointerId = null
  var viewer, geometry, metric = 'temperature_c', paused = false, failed = false, lastSync = null, timer, checking = false
  var stations = data.stations, selected = [], lastGeneration = null
  var metricButtons = Array.from(document.querySelectorAll('[data-terrain-metric]'))
  var frame = document.querySelector('.terrain-axis')
  var hint = $('map-selection-hint')
  var live = $('map-live')
  var reduced = matchMedia('(prefers-reduced-motion: reduce)')
  var tooltip = document.createElement('div')
  tooltip.id = 'terrain-tooltip'; tooltip.className = 'terrain-tooltip'; tooltip.hidden = true
  tooltip.setAttribute('role', 'tooltip'); canvas.parentElement.appendChild(tooltip)
  var hoverPoint = null, focusStation = null, activePointers = new Map(), gestureMoved = false, hoverFrame = null
  function hideTooltip (clearPoint) {
    tooltip.hidden = true
    if (clearPoint !== false) hoverPoint = null
    if (viewer) viewer.setHovered(null)
  }
  function showTooltip (hit, clientX, clientY) {
    if (!hit || !hit.exact) { hideTooltip(false); return }
    viewer.setHovered(hit.stationId || stationId(hit.station))
    var which = keys.indexOf(metric), s = hit.station
    var content = document.createDocumentFragment()
    content.appendChild(textNode('strong', (hit.stationName || '站点') + ' · ' + (s.region || '未分区')))
    content.appendChild(textNode('p', names[which] + ' ' + number(hit.value) + (units[which] ? ' ' + units[which] : '')))
    content.appendChild(textNode('p', '观测时间 ' + time(s.observedAt)))
    content.appendChild(textNode('p', data.demo || s.source === 'simulated' ? '模拟数据 · 非现场实测' : s.source === 'venue-default-approximate' ? '场馆默认位置 · 非GNSS结果' : '真实设备数据 · 现场上报'))
    tooltip.replaceChildren(content); tooltip.hidden = false
    var box = canvas.parentElement.getBoundingClientRect()
    var x = clientX - box.left + 14, y = clientY - box.top + 14
    if (x + tooltip.offsetWidth > box.width - 8) x = clientX - box.left - tooltip.offsetWidth - 14
    if (y + tooltip.offsetHeight > box.height - 8) y = clientY - box.top - tooltip.offsetHeight - 14
    tooltip.style.left = Math.max(8, Math.min(x, box.width - tooltip.offsetWidth - 8)) + 'px'
    tooltip.style.top = Math.max(8, Math.min(y, box.height - tooltip.offsetHeight - 8)) + 'px'
  }
  function refreshTooltip () {
    if (!viewer || activePointers.size) return
    if (focusStation) {
      var projected = viewer.project(focusStation)
      showTooltip(projected, projected && projected.clientX, projected && projected.clientY)
    } else if (hoverPoint) showTooltip(viewer.pick(hoverPoint.x, hoverPoint.y), hoverPoint.x, hoverPoint.y)
  }
  canvas.addEventListener('pointerdown', function (e) {
    if (e.button !== 0) return
    if (!activePointers.size) gestureMoved = false
    activePointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
    if (activePointers.size > 1) gestureMoved = true
    focusStation = null; hideTooltip()
  })
  canvas.addEventListener('pointermove', function (e) {
    var start = activePointers.get(e.pointerId)
    if (start) { if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 5) gestureMoved = true; hideTooltip(); return }
    if (e.pointerType === 'touch') return
    focusStation = null; hoverPoint = { x: e.clientX, y: e.clientY }
    if (hoverFrame === null) hoverFrame = requestAnimationFrame(function () { hoverFrame = null; refreshTooltip() })
  })
  canvas.addEventListener('pointerup', function (e) {
    var wasActive = activePointers.has(e.pointerId)
    activePointers.delete(e.pointerId)
    if (wasActive && !gestureMoved && !activePointers.size) {
      hoverPoint = { x: e.clientX, y: e.clientY }; requestAnimationFrame(refreshTooltip)
    }
  })
  function cancelHoverPointer (e) { activePointers.delete(e.pointerId); gestureMoved = true; hideTooltip() }
  canvas.addEventListener('pointercancel', cancelHoverPointer)
  canvas.addEventListener('lostpointercapture', function (e) { activePointers.delete(e.pointerId) })
  canvas.addEventListener('pointerleave', function () { hideTooltip() })
  canvas.addEventListener('wheel', function () { focusStation = null; hideTooltip() }, { passive: true })
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') { focusStation = null; hideTooltip() } })
  function boundsObject (b) { return { south: b.getSouth(), west: b.getWest(), north: b.getNorth(), east: b.getEast() } }
  function setChoosing (on) {
    choosing = on
    selectionButton.setAttribute('aria-pressed', String(on)); el.classList.toggle('selecting', on)
    if (on) { map.dragging.disable(); map.boxZoom.disable(); map.doubleClickZoom.disable() }
    else { map.dragging.enable(); map.boxZoom.enable(); map.doubleClickZoom.enable() }
    hint.textContent = on ? '在地图上拖动矩形框选区域；松开生成三维图。按 ESC 取消。手机上单指拖动即可框选。' : '点击“框选分析”，在地图上拖动矩形选取站点；也可直接分析当前视野。拖拽柱图可旋转，滚轮可缩放；悬停或轻点查看读数。'
  }
  function resetSelection () {
    setChoosing(false); selectedBounds = null; dragStart = null
    if (rectangle) { map.removeLayer(rectangle); rectangle = null }
    clearButton.disabled = true
    paint()
  }
  selectionButton.onclick = function () { setChoosing(!choosing) }
  clearButton.onclick = resetSelection
  function drawRectangle (bounds) {
    if (!rectangle) rectangle = L.rectangle(bounds, { color: '#c6dba1', fillColor: '#d9edaa', weight: 0, fillOpacity: .34, interactive: false }).addTo(map)
    else rectangle.setBounds(bounds)
  }
  function finish (bounds) {
    selectedBounds = boundsObject(bounds); drawRectangle(bounds)
    clearButton.disabled = false; setChoosing(false)
    paint()
    $('terrain-panel').scrollIntoView({ block: 'nearest', behavior: reduced.matches ? 'instant' : 'smooth' })
  }
  $('map-view').onclick = function () { finish(map.getBounds()) }
  function point (e) {
    var r = el.getBoundingClientRect()
    return L.point(Math.max(0, Math.min(r.width, e.clientX - r.left)), Math.max(0, Math.min(r.height, e.clientY - r.top)))
  }
  el.addEventListener('pointerdown', function (e) {
    if (!choosing || e.button !== 0 || e.target.closest('.leaflet-control')) return
    e.preventDefault(); e.stopImmediatePropagation()
    dragStart = point(e); pointerId = e.pointerId; el.setPointerCapture(pointerId)
    drawRectangle(L.latLngBounds(map.containerPointToLatLng(dragStart), map.containerPointToLatLng(dragStart)))
  }, true)
  el.addEventListener('pointermove', function (e) {
    if (!dragStart || e.pointerId !== pointerId) return
    e.preventDefault(); e.stopImmediatePropagation()
    drawRectangle(L.latLngBounds(map.containerPointToLatLng(dragStart), map.containerPointToLatLng(point(e))))
  }, true)
  el.addEventListener('pointerup', function (e) {
    if (!dragStart || e.pointerId !== pointerId) return
    e.preventDefault(); e.stopImmediatePropagation()
    var start = dragStart, end = point(e)
    dragStart = null; if (el.hasPointerCapture(pointerId)) el.releasePointerCapture(pointerId); pointerId = null
    if (Math.abs(end.x - start.x) < 6 || Math.abs(end.y - start.y) < 6) {
      if (selectedBounds) drawRectangle(L.latLngBounds([selectedBounds.south, selectedBounds.west], [selectedBounds.north, selectedBounds.east]))
      else if (rectangle) { map.removeLayer(rectangle); rectangle = null }
      hint.textContent = '框选范围太小，请拖动至少 6 像素的矩形区域。'; return
    }
    finish(L.latLngBounds(map.containerPointToLatLng(start), map.containerPointToLatLng(end)))
  }, true)
  function cancelPointer () {
    if (pointerId != null && el.hasPointerCapture(pointerId)) el.releasePointerCapture(pointerId)
    dragStart = null; pointerId = null; setChoosing(false)
    if (selectedBounds) drawRectangle(L.latLngBounds([selectedBounds.south, selectedBounds.west], [selectedBounds.north, selectedBounds.east]))
    else if (rectangle) { map.removeLayer(rectangle); rectangle = null }
  }
  el.addEventListener('pointercancel', cancelPointer)
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && choosing) { cancelPointer(); selectionButton.focus() } })
  function inBounds (s) { var b = selectedBounds; return b && s.lat >= b.south && s.lat <= b.north && s.lon >= b.west && s.lon <= b.east }
  function value (s) { return s.valid && Number.isFinite(s[metric]) ? s[metric] : null }
  function columnBounds (good) {
    if (!good.length) return selectedBounds
    var south = Infinity, north = -Infinity, west = Infinity, east = -Infinity
    good.forEach(function (s) { south = Math.min(south, s.lat); north = Math.max(north, s.lat); west = Math.min(west, s.lon); east = Math.max(east, s.lon) })
    var cosine = Math.max(0.1, Math.cos((south + north) * Math.PI / 360))
    var latitudeSpan = north - south, longitudeSpan = east - west
    var span = Math.max(latitudeSpan, longitudeSpan * cosine, 0.02)
    var latSize = Math.max(latitudeSpan, span * 0.45), lonSize = Math.max(longitudeSpan, span * 0.45 / cosine)
    var latCenter = (north + south) / 2, lonCenter = (east + west) / 2
    return { south: Math.max(-90, latCenter - latSize * 0.65), north: Math.min(90, latCenter + latSize * 0.65),
      west: Math.max(-180, lonCenter - lonSize * 0.65), east: Math.min(180, lonCenter + lonSize * 0.65) }
  }
  function showRows () {
    var body = $('terrain-stations'); var fragment = document.createDocumentFragment()
    selected.forEach(function (s) {
      var row = document.createElement('tr'), name = document.createElement('td'), a = document.createElement('a')
      a.href = '/station?' + new URLSearchParams({ id: s.id }); a.textContent = s.name; name.appendChild(a)
      var inspect = textNode('button', '查看柱图读数'); inspect.type = 'button'; inspect.className = 'terrain-inspect'
      inspect.dataset.stationId = stationId(s); inspect.setAttribute('aria-describedby', 'terrain-tooltip')
      inspect.setAttribute('aria-label', (s.name || s.id) + '，' + (s.region || '未分区') + '，经纬度 ' + s.lat.toFixed(5) + '，' + s.lon.toFixed(5) + '，' + names[keys.indexOf(metric)] + ' ' + number(value(s)) + ' ' + units[keys.indexOf(metric)] + '，观测时间 ' + time(s.observedAt))
      inspect.disabled = value(s) === null
      function inspectStation () {
        focusStation = stationId(s); hoverPoint = null
        if (viewer) { var hit = viewer.project(focusStation); showTooltip(hit, hit && hit.clientX, hit && hit.clientY) }
      }
      inspect.addEventListener('focus', inspectStation); inspect.addEventListener('click', inspectStation)
      inspect.addEventListener('blur', function () { focusStation = null; hideTooltip() })
      name.appendChild(inspect); row.appendChild(name)
      row.appendChild(textNode('td', time(s.observedAt)))
      keys.forEach(function (key) { row.appendChild(textNode('td', number(s.valid ? s[key] : null))) })
      fragment.appendChild(row)
    })
    if (!selected.length) { var row = document.createElement('tr'), cell = textNode('td', '框内没有站点，请重新选择区域。'); cell.colSpan = 6; row.appendChild(cell); fragment.appendChild(row) }
    var active = document.activeElement, activeId = active && active.dataset && active.dataset.stationId
    body.replaceChildren(fragment)
    if (activeId) {
      var replacement = Array.from(body.querySelectorAll('.terrain-inspect')).find(function (button) { return button.dataset.stationId === activeId })
      if (replacement && !replacement.disabled) replacement.focus({ preventScroll: true })
    }
  }
  function paint () {
    var which = keys.indexOf(metric)
    selected = stations.filter(inBounds)
    var good = selected.filter(function (s) { return value(s) !== null })
    markers.forEach(function (m, id) {
      var chosen = selected.some(function (s) { return stationId(s) === id })
      m.setStyle({ radius: chosen ? 10 : 8, weight: chosen ? 3 : 2.5, color: chosen ? '#945818' : '#382712' })
    })
    $('terrain-count').textContent = good.length + ' / ' + selected.length
    $('terrain-metric-label').textContent = names[which] + (units[which] ? ' · ' + units[which] : '')
    $('terrain-mean').textContent = good.length ? number(good.reduce(function (v, s) { return v + value(s) / good.length }, 0)) + ' ' + units[which] : '—'
    $('terrain-updated').textContent = time(selected.reduce(function (at, s) { return Math.max(at || 0, s.observedAt || 0) || null }, null))
    metricButtons.forEach(function (b) { b.disabled = !selectedBounds; b.setAttribute('aria-pressed', String(b.dataset.terrainMetric === metric)) })
    $('terrain-reset').disabled = !good.length
    $('terrain-summary').textContent = !selectedBounds ? '框选地图区域后，在这里查看站点指标分布。' : '框内 ' + selected.length + ' 站 · 有效指标 ' + good.length + ' 站 · ' + names[which]
    var empty = $('terrain-empty')
    empty.hidden = !!good.length; frame.hidden = !good.length
    empty.textContent = !selectedBounds ? '请先框选一个包含站点的区域' : !selected.length ? '这个区域没有站点，请重新框选或分析当前视野' : '框内暂无该指标的有效读数'
    $('terrain-message').textContent = ''
    geometry = null
    if (selectedBounds) {
      try {
        if (!viewer) viewer = window.SoilTerrain.create(canvas)
        geometry = viewer.update({ bounds: columnBounds(good), stations: selected, metric: metric })
      } catch (error) {
        empty.hidden = false; empty.textContent = error.message || '当前浏览器无法显示三维图，请查看下方站点读数。'
        frame.hidden = true
      }
    } else if (viewer) {
      viewer.update({ bounds: { south: 0, west: 0, north: 1, east: 1 }, stations: [], metric: metric })
    }
    $('terrain-min').textContent = number(geometry && geometry.scaleMin)
    $('terrain-max').textContent = number(geometry && geometry.scaleMax)
    $('terrain-range').textContent = geometry && Number.isFinite(geometry.min) ? number(geometry.min) + '–' + number(geometry.max) + (units[which] ? ' ' + units[which] : '') : '—'
    $('terrain-unit').textContent = '高度单位 ' + (units[which] || 'pH（无量纲）')
    $('terrain-color').style.backgroundColor = window.SoilTerrain.colors[metric]
    $('terrain-source').textContent = '每站一柱，柱高表示当前指标，颜色区分指标，悬停显示读数'
    showRows(); refreshTooltip()
    liveState()
  }
  metricButtons.forEach(function (b) { b.onclick = function () { metric = b.dataset.terrainMetric; paint() } })
  $('terrain-reset').onclick = function () { if (viewer) viewer.reset(); focusStation = null; hideTooltip() }
  canvas.addEventListener('keydown', function (e) { if (e.key === 'Home' && viewer) { viewer.reset(); focusStation = null; hideTooltip(); e.preventDefault() } })
  function liveState () {
    var old = stations.filter(function (s) { return s.observedAt && (!selectedBounds || inBounds(s)) })
    var newest = Math.max.apply(null, old.map(function (s) { return s.observedAt }))
    var stale = !Number.isFinite(newest) || Date.now() - newest > 20000
    live.textContent = paused ? '实时更新已暂停' : failed ? '更新失败，保留上次数据' : stale ? '等待新观测 · 最后 ' + time(newest) : '实时更新 · ' + time(newest)
    live.classList.toggle('late', paused || failed || stale)
  }
  async function update () {
    clearTimeout(timer)
    if (checking || paused || document.hidden) return
    checking = true
    try {
      var query = new URLSearchParams(location.search)
      var response = await fetch('/api/demo-map?' + new URLSearchParams({ region: query.get('region') || '' }), { credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(8000) })
      if (!response.ok) throw Error('Fetch failed')
      var payload = await response.json()
      if (!Array.isArray(payload.stations) || !Number.isFinite(payload.generatedAt)) throw Error('Invalid observations')
      if (paused) return
      failed = false; lastSync = Date.now()
      var changed = lastGeneration !== payload.generatedAt
      lastGeneration = payload.generatedAt
      if (changed) {
        stations = payload.stations.filter(function (s) { return Number.isFinite(s.lat) && Number.isFinite(s.lon) })
        updateMarkers(stations); paint()
      }
    } catch (e) { failed = true } finally {
      checking = false; liveState()
      if (!paused && !document.hidden) timer = setTimeout(update, 5000)
    }
  }
  $('map-pause').onclick = function () {
    paused = !paused; this.setAttribute('aria-pressed', String(paused)); this.textContent = paused ? '恢复更新' : '暂停更新'; liveState(); update()
  }
  document.addEventListener('visibilitychange', function () { if (document.hidden) clearTimeout(timer); else update() })
  window.addEventListener('pagehide', function () { clearTimeout(timer); if (viewer) viewer.destroy() }, { once: true })
  paint(); update()
})()

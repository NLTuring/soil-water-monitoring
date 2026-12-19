// Browser-side map for /map. Loaded only when a Tianditu browser key is set.
// Station data comes from an inert JSON block rendered by dashboard.js; all
// text is inserted with textContent, never innerHTML.
(function () {
  'use strict'
  var el = document.getElementById('tdt-map')
  var dataEl = document.getElementById('tdt-map-data')
  if (!el || !dataEl || !window.L) return
  var data = JSON.parse(dataEl.textContent)
  var L = window.L
  var china = L.latLngBounds([3, 72], [54.5, 136])
  // Tianditu WMTS, spherical Mercator (_w). Max zoom from GetCapabilities.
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
  var current = 'vec'
  var labelOn = true
  bases.vec.addTo(map)
  labels.vec.addTo(map)

  var group = L.featureGroup().addTo(map)
  data.stations.forEach(function (s) {
    // Colours come from dashboard.css: solid = online, hollow = offline.
    var m = L.circleMarker([s.lat, s.lon], { radius: 8, className: s.online ? 'site' : 'site off' })
    var box = document.createElement('div')
    box.className = 'tdt-pop'
    var a = document.createElement('a')
    a.href = s.href
    a.textContent = s.name
    var strong = document.createElement('strong')
    strong.appendChild(a)
    box.appendChild(strong)
    s.lines.forEach(function (line) {
      var p = document.createElement('p')
      p.textContent = line
      box.appendChild(p)
    })
    m.bindPopup(box)
    m.bindTooltip(s.name, { direction: 'top', offset: [0, -8] })
    m.addTo(group)
  })
  if (data.stations.length === 1) map.setView([data.stations[0].lat, data.stations[0].lon], 13)
  else if (data.stations.length > 1) map.fitBounds(group.getBounds().pad(0.25), { maxZoom: 13 })
  else map.fitBounds(china)

  var border = tdt('ibo', 18)
  function choose (key) {
    map.removeLayer(bases[current])
    map.removeLayer(labels[current])
    current = key
    el.setAttribute('data-base', key)
    bases[key].addTo(map)
    if (labelOn) labels[key].addTo(map)
    bases[key].bringToBack()
    map.setMaxZoom(maxZoom[key])
    if (map.getZoom() > maxZoom[key]) map.setZoom(maxZoom[key])
  }
  var bar = document.getElementById('tdt-layers')
  if (bar) {
    bar.addEventListener('change', function (e) {
      var t = e.target
      if (t.name === 'base') choose(t.value)
      else if (t.name === 'labels') {
        labelOn = t.checked
        if (labelOn) labels[current].addTo(map)
        else map.removeLayer(labels[current])
      } else if (t.name === 'border') {
        if (t.checked) border.addTo(map)
        else map.removeLayer(border)
      }
    })
  }
})()

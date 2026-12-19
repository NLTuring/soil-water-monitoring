import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const source = readFileSync(new URL('../lib/map-client.js', import.meta.url), 'utf8')

// A minimal DOM/Leaflet harness exercises the real client handlers without
// network, a browser or evaluating station text as HTML.
class Node extends EventTarget {
  constructor (tag = 'div') {
    super(); this.tagName = tag; this.children = []; this.style = {}; this.dataset = {}; this.attributes = {}; this.hidden = false
    this.classList = { toggle () {} }; this.offsetWidth = 250; this.offsetHeight = 155
  }
  set textContent (text) { this.text = String(text); this.children = [] }
  get textContent () { return this.text || this.children.map(c => c.textContent).join('') }
  set innerHTML (_) { throw Error('Station content must never enter innerHTML') }
  appendChild (node) { if (node.tagName === 'fragment') this.children.push(...node.children); else this.children.push(node); return node }
  replaceChildren (...nodes) { this.children = []; this.text = ''; nodes.forEach(n => this.appendChild(n)) }
  setAttribute (key, value) { this.attributes[key] = value }
  querySelectorAll (selector) { return this.children.flatMap(c => [...(selector === '.terrain-inspect' && c.className === 'terrain-inspect' ? [c] : []), ...c.querySelectorAll(selector)]) }
  getBoundingClientRect () { return { left: 10, top: 20, width: 600, height: 330 } }
  getContext () { return {} }
  focus () {}
  scrollIntoView () {}
}
function event (name, details = {}) { const e = new Event(name); Object.assign(e, details); return e }
function harness (mode = {}) {
  const nodes = new Map()
  const get = id => { if (!nodes.has(id)) nodes.set(id, new Node()); return nodes.get(id) }
  const document = Object.assign(new EventTarget(), {
    getElementById: get, createElement: tag => new Node(tag), createDocumentFragment: () => new Node('fragment'),
    querySelector: () => new Node(), querySelectorAll: () => [], hidden: true
  })
  const badName = '<img src=x onerror=alert(1)>'
  const station = { id: 'a', name: badName, region: '<script>city</script>', href: '/station?id=a', lat: 32, lon: 120, valid: true, observedAt: 12345,
    temperature_c: 0, moisture_pct: 25, ec_us_cm: 500, ph: 7 }
  get('tdt-map-data').textContent = JSON.stringify({ demo: true, analysis: true, key: '', stations: [station], ...mode })
  const viewport = new Node(); get('terrain-canvas').parentElement = viewport
  let bounds = { getSouth: () => 30, getNorth: () => 34, getWest: () => 118, getEast: () => 122, pad () { return this } }
  const map = { attributionControl: { setPrefix () {} }, getBounds: () => bounds, fitBounds () {}, setView () {},
    dragging: { enable () {}, disable () {} }, boxZoom: { enable () {}, disable () {} }, doubleClickZoom: { enable () {}, disable () {} } }
  const chain = () => ({ on () { return this }, addTo () { return this }, bindPopup () { return this }, bindTooltip () { return this }, setLatLng () {}, getPopup () { return { setContent () {} } }, setStyle () {}, setBounds () {} })
  let input, picks = 0
  const hit = { exact: true, value: 0, station, stationName: badName, lat: 32, lon: 120, clientX: 580, clientY: 315, supported: true }
  const hovered = []
  const viewer = { update (v) { input = v; return { min: 0, max: 0, baseline: 0, scaleMin: 0, scaleMax: 0, equal: true } }, pick () { picks++; return hit }, project: () => hit, setHovered (id) { hovered.push(id) }, reset () {}, destroy () {} }
  const L = { latLngBounds: () => bounds, tileLayer: chain, map: () => map,
    featureGroup: () => ({ addTo () { return this }, getBounds: () => bounds }), circleMarker: chain, rectangle: chain }
  const window = Object.assign(new EventTarget(), { L, SoilTerrain: { create: () => viewer, colors: { temperature_c: '#c88f69', moisture_pct: '#80aab3', ec_us_cm: '#a5af79', ph: '#ae99b5' } } })
  const frames = []
  const canvas = get('terrain-canvas'), dispatch = canvas.dispatchEvent.bind(canvas)
  canvas.dispatchEvent = e => { const result = dispatch(e); while (frames.length) frames.shift()(); return result }
  const timers = []
  let payload = { generatedAt: 1, stations: [station] }
  const context = { window, document, console, Map, Set, URLSearchParams, Intl, Number, Date, AbortSignal,
    location: { search: '' }, matchMedia: () => ({ matches: true }),
    setTimeout: (fn, delay) => { timers.push({ fn, delay }); return timers.length }, clearTimeout () {}, requestAnimationFrame: fn => { frames.push(fn); return frames.length }, cancelAnimationFrame () {},
    fetch: async () => ({ ok: true, json: async () => payload }) }
  vm.runInNewContext(source, context)
  get('map-view').onclick()
  return { get, viewport, document, station, viewer, hit, hovered, timers, setPayload: value => { payload = value }, getInput: () => input, picks: () => picks }
}

test('unified real and virtual map enables analysis even when this is not demo-only mode', () => {
  const h = harness({ demo: false, analysis: true })
  assert.equal(typeof h.get('map-view').onclick, 'function')
  assert.equal(typeof h.get('map-select').onclick, 'function')
})

test('native tooltip uses textContent, displays station data and clamps inside viewport', () => {
  const h = harness(), canvas = h.get('terrain-canvas')
  canvas.dispatchEvent(event('pointermove', { clientX: 580, clientY: 315, pointerType: 'mouse', pointerId: 1 }))
  const tooltip = h.viewport.children.find(n => n.id === 'terrain-tooltip')
  assert.ok(tooltip); assert.equal(tooltip.hidden, false)
  assert.match(tooltip.textContent, /<img src=x onerror=alert\(1\)>/)
  assert.match(tooltip.textContent, /<script>city<\/script>/)
  assert.match(tooltip.textContent, /土壤温度 0 ℃/)
  assert.match(tooltip.textContent, /观测时间/)
  assert.ok(parseFloat(tooltip.style.left) + tooltip.offsetWidth <= 592)
  assert.ok(parseFloat(tooltip.style.top) + tooltip.offsetHeight <= 322)
  assert.ok(tooltip.children.every(n => ['strong', 'p'].includes(n.tagName)))
  assert.equal(h.hovered.at(-1), 'a')
  canvas.dispatchEvent(event('pointerleave'))
  assert.equal(tooltip.hidden, true)
  assert.equal(h.hovered.at(-1), null)
})

test('hover outside cylinder faces clears tooltip and GPU highlight', () => {
  const h = harness(), canvas = h.get('terrain-canvas'), tooltip = h.viewport.children[0]
  canvas.dispatchEvent(event('pointermove', { clientX: 580, clientY: 315, pointerType: 'mouse' }))
  assert.equal(tooltip.hidden, false)
  Object.assign(h.hit, { exact: false, value: 12.34, supported: true })
  canvas.dispatchEvent(event('pointermove', { clientX: 200, clientY: 120, pointerType: 'mouse' }))
  assert.equal(tooltip.hidden, true)
  Object.assign(h.hit, { exact: false, value: null, supported: false })
  canvas.dispatchEvent(event('pointermove', { clientX: 230, clientY: 140, pointerType: 'mouse' }))
  assert.equal(tooltip.hidden, true)
  h.viewer.pick = () => null
  canvas.dispatchEvent(event('pointermove', { clientX: 601, clientY: 300, pointerType: 'mouse' }))
  assert.equal(tooltip.hidden, true)
})

test('touch tap and keyboard show equivalent readings, dragging and wheel hide tooltip', () => {
  const h = harness(), canvas = h.get('terrain-canvas'), tooltip = h.viewport.children[0]
  canvas.dispatchEvent(event('pointerdown', { button: 0, pointerId: 1, clientX: 100, clientY: 100, pointerType: 'touch' }))
  canvas.dispatchEvent(event('pointerup', { button: 0, pointerId: 1, clientX: 100, clientY: 100, pointerType: 'touch' }))
  assert.equal(tooltip.hidden, false)
  canvas.dispatchEvent(event('pointerdown', { button: 0, pointerId: 2, clientX: 100, clientY: 100, pointerType: 'touch' }))
  canvas.dispatchEvent(event('pointermove', { pointerId: 2, clientX: 130, clientY: 100, pointerType: 'touch' }))
  canvas.dispatchEvent(event('pointerup', { pointerId: 2, clientX: 130, clientY: 100, pointerType: 'touch' }))
  assert.equal(tooltip.hidden, true)
  const button = h.get('terrain-stations').querySelectorAll('.terrain-inspect')[0]
  assert.ok(button); button.dispatchEvent(event('focus')); assert.equal(tooltip.hidden, false)
  assert.match(tooltip.textContent, /土壤温度 0 ℃/)
  canvas.dispatchEvent(event('wheel')); assert.equal(tooltip.hidden, true)
  button.dispatchEvent(event('focus')); h.document.dispatchEvent(event('keydown', { key: 'Escape' })); assert.equal(tooltip.hidden, true)
  assert.equal(h.getInput().metric, 'temperature_c')
  const fitted = h.getInput().bounds
  assert.ok(fitted.north - fitted.south < 0.1)
  assert.ok(fitted.east - fitted.west < 0.1)
  assert.ok(fitted.north > h.station.lat && fitted.south < h.station.lat)
  assert.ok(fitted.east > h.station.lon && fitted.west < h.station.lon)
})

test('five-second observations repick the stationary pointer and pause stops scheduling', async () => {
  const h = harness(), canvas = h.get('terrain-canvas'), tooltip = h.viewport.children[0]
  canvas.dispatchEvent(event('pointermove', { clientX: 300, clientY: 180, pointerType: 'mouse' }))
  const picks = h.picks()
  Object.assign(h.hit, { value: 3, station: { ...h.station, temperature_c: 3, observedAt: 18000 } })
  h.setPayload({ generatedAt: 2, stations: [h.hit.station] })
  h.document.hidden = false
  h.document.dispatchEvent(event('visibilitychange'))
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(h.picks() > picks); assert.equal(tooltip.hidden, false)
  assert.match(tooltip.textContent, /土壤温度 3 ℃/); assert.equal(h.hovered.at(-1), 'a')
  assert.equal(h.timers.at(-1).delay, 5000)
  const count = h.timers.length
  h.get('map-pause').onclick()
  assert.equal(h.get('map-pause').attributes['aria-pressed'], 'true')
  await new Promise(resolve => setImmediate(resolve)); assert.equal(h.timers.length, count)
  h.viewer.pick = () => null
  h.get('map-pause').onclick()
  h.setPayload({ generatedAt: 3, stations: [h.hit.station] })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(tooltip.hidden, true); assert.equal(h.hovered.at(-1), null)
})

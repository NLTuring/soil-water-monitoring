import test from 'node:test'
import assert from 'node:assert/strict'
import '../lib/terrain.js'
const { create, testing, colors } = globalThis.SoilTerrain
const { buildMesh, dimensions, projection, projectPoint, pickMesh, colorFor, SEGMENTS } = testing
const bounds = { south: 30, west: 118, north: 36, east: 122 }
const station = (id, value, lat = 33, lon = 120) => ({ id, name: id, lat, lon, valid: true, temperature_c: value })
const input = stations => ({ bounds, stations })
const rect = { left: 20, top: 50, width: 900, height: 500 }, size = dimensions(900, 500, 1)
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-6)

test('shared zero-based heights preserve raw ratios, monotonic order and equal readings', () => {
  const values = [-10, -5, 0, 5, 10, 10]
  const mesh = buildMesh(input(values.map((v, i) => station(String(i), v, 31 + i * 0.7))))
  mesh.readings.forEach((p, i) => close(p.level, values[i] / 10 * 0.86))
  assert.ok(mesh.readings.every((p, i, all) => !i || p.level >= all[i - 1].level))
  close(mesh.readings[4].level / mesh.readings[3].level, 2)
  assert.equal(mesh.readings[4].level, mesh.readings[5].level)
  assert.equal(mesh.stats.baseline, 0)
})
test('four fixed colors are distinct and independent of values', () => {
  assert.deepEqual(colors, { temperature_c: '#c8e2a1', moisture_pct: '#c8e2a1', ec_us_cm: '#c8e2a1', ph: '#c8e2a1' })
  for (const metric of Object.keys(colors)) {
    const mesh = buildMesh({ bounds, metric, stations: [{ ...station('a', 0), [metric]: -2 }, { ...station('b', 0, 34), [metric]: 8 }] })
    for (const p of mesh.readings) assert.deepEqual(Array.from(mesh.vertices.slice(p.start * 7 + 3, p.start * 7 + 6)), colorFor(metric).map(Math.fround))
  }
})
test('single zero negative equal and missing data remain honest', () => {
  for (const value of [-8, 0, 7]) {
    const mesh = buildMesh(input([station('a', value)])), p = mesh.readings[0]
    assert.equal(mesh.stats.min, value); assert.equal(p.level === 0, value === 0); assert.ok(p.radius > 0.025)
    if (value < 0) { assert.equal(p.top, 0); assert.ok(p.bottom < 0) }
    const point = projectPoint(projection(size, mesh), rect, p.x, p.top, p.z)
    assert.equal(pickMesh(mesh, size, undefined, rect, point.clientX, point.clientY).stationId, 'a')
  }
  const bad = [null, NaN, undefined, Infinity, '', false].map(v => station('bad', v))
  bad.push({ ...station('invalid', 7), valid: false }, station('outside', 3, 37), null)
  assert.equal(buildMesh(input(bad)).stats.validCount, 0)
  assert.equal(buildMesh(input([...bad, station('zero', 0)])).stats.validCount, 1)
  for (const value of [0, -4, 6]) {
    const mesh = buildMesh(input([station('a', value), station('b', value, 34)]))
    assert.equal(mesh.readings[0].level, mesh.readings[1].level)
  }
})
test('cylinder geometry indices projection and coordinates stay finite', () => {
  const mesh = buildMesh(input([station('a', 4), station('b', 8, 34, 121)]))
  assert.equal(mesh.faceCount, SEGMENTS * 24)
  assert.ok(mesh.vertices.every(Number.isFinite)); assert.ok(mesh.indices.every(i => i < mesh.vertices.length / 7))
  for (const p of mesh.readings) for (let j = 0; j < SEGMENTS; j++) {
    const k = (p.start + j * 2) * 7
    close(Math.hypot(mesh.vertices[k] - p.x, mesh.vertices[k + 2] - p.z), p.radius)
    close(mesh.vertices[k + 1], p.bottom); close(mesh.vertices[k + 8], p.top)
  }
  assert.ok(mesh.readings[1].x > mesh.readings[0].x); assert.ok(mesh.readings[1].z < mesh.readings[0].z)
  const altitude = buildMesh(input([{ ...station('a', 4), elevation_m: 9999 }, station('b', 8, 34, 121)]))
  assert.deepEqual(mesh.vertices, altitude.vertices)
  assert.ok(projection(dimensions(0, NaN, 4), mesh).every(Number.isFinite))
})
test('whole body and caps hit precise triangles throughout orbit and zoom', () => {
  for (const value of [10, -10]) {
    const mesh = buildMesh(input([station('a', value)])), p = mesh.readings[0]
    for (const view of [{ yaw: 0.64, pitch: 0.68, zoom: 1 }, { yaw: -0.8, pitch: 1.1, zoom: 1.3 }, { yaw: 2, pitch: 0.2, zoom: 0.6 }]) {
      for (const y of [p.level / 2, p.bottom, p.top]) {
        const point = projectPoint(projection(size, mesh, view), rect, p.x, y, p.z)
        const hit = pickMesh(mesh, size, view, rect, point.clientX, point.clientY)
        assert.equal(hit?.stationId, 'a'); assert.equal(hit.value, value)
      }
      assert.equal(pickMesh(mesh, size, view, rect, rect.left + 1, rect.top + 1), null)
      assert.equal(pickMesh(mesh, size, view, rect, -100, -100), null)
    }
  }
})
test('overlap selects front cylinder regardless of station order', () => {
  for (const reverse of [false, true]) {
    const stations = [station('back', 10, 33.3), station('front', 10, 32.7)]
    const mesh = buildMesh(input(reverse ? stations.reverse() : stations)), view = { yaw: 0, pitch: 0.2, zoom: 1 }
    const p = mesh.readings.find(p => p.station.id === 'front')
    const point = projectPoint(projection(size, mesh, view), rect, p.x, p.level / 2, p.z)
    assert.equal(pickMesh(mesh, size, view, rect, point.clientX, point.clientY).stationId, 'front')
  }
})
test('WebGL absent produces readable error', () => assert.throws(() => create({ getContext: () => null }), /无法使用 WebGL/))

test('GPU hover outlines only selected cylinder without uploads, ticks preserve view and hover', t => {
  const calls = [], constants = { TRIANGLES: 4, LINES: 1 }
  const gl = new Proxy(constants, { get: (o, k) => k in o ? o[k] : (...args) => { calls.push([k, ...args]); return true } })
  const canvas = Object.assign(new EventTarget(), { style: { touchAction: 'auto' }, getContext: () => gl, getBoundingClientRect: () => rect,
    setPointerCapture () {}, hasPointerCapture: () => false, releasePointerCapture () {} })
  const win = new EventTarget(), frames = []
  for (const k of ['addEventListener', 'removeEventListener']) { globalThis[k] = win[k].bind(win); t.after(() => { delete globalThis[k] }) }
  globalThis.requestAnimationFrame = fn => { frames.push(fn); return frames.length }; globalThis.cancelAnimationFrame = () => {}
  t.after(() => { delete globalThis.requestAnimationFrame; delete globalThis.cancelAnimationFrame })
  const viewer = create(canvas), data = input([station('a', 10)])
  viewer.update(data); const before = viewer.project('a')
  assert.ok(calls.some(c => c[0] === 'shaderSource' && c[2].includes('rgb = vec3(0.0)')))
  calls.length = 0; viewer.setHovered('a')
  assert.equal(calls.filter(c => c[0] === 'bufferData').length, 0)
  assert.equal(calls.filter(c => c[0] === 'drawElements' && c[1] === gl.LINES).length, 15)
  calls.length = 0; viewer.setHovered('a'); assert.equal(calls.length, 0)
  viewer.update(input([station('a', 5)]))
  assert.ok(viewer.project('a').clientY > before.clientY)
  assert.ok(calls.some(c => c[0] === 'drawElements' && c[1] === gl.LINES))
  calls.length = 0; viewer.setHovered(null)
  assert.equal(calls.filter(c => c[0] === 'drawElements' && c[1] === gl.LINES).length, 0)
  assert.equal(calls.filter(c => c[0] === 'bufferData').length, 0)
  const wheel = new Event('wheel', { cancelable: true }); Object.assign(wheel, { deltaY: 100, deltaMode: 0 }); canvas.dispatchEvent(wheel)
  while (frames.length) frames.shift()()
  const zoomed = viewer.project('a'); viewer.update(input([station('a', 5)])); assert.deepEqual(viewer.project('a'), zoomed)
  assert.equal(viewer.pick(zoomed.clientX, zoomed.clientY).stationId, 'a')
  const lost = new Event('webglcontextlost', { cancelable: true }); canvas.dispatchEvent(lost); assert.ok(lost.defaultPrevented)
  calls.length = 0; viewer.update(data); assert.equal(calls.length, 0)
  canvas.dispatchEvent(new Event('webglcontextrestored')); assert.ok(calls.some(c => c[0] === 'bufferData'))
  viewer.reset(); assert.deepEqual(viewer.project('a'), before)
  viewer.update(input([])); assert.equal(viewer.pick(100, 100), null); assert.equal(viewer.project('a'), null)
  viewer.destroy(); assert.equal(canvas.style.touchAction, 'auto'); assert.ok(calls.some(c => c[0] === 'deleteProgram'))
})

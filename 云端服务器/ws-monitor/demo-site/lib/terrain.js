// Standalone WebGL 1 viewer. Loading this file does not require a DOM.
;(function (root) {
  'use strict'

  const SEGMENTS = 40
  const COLUMN_COLOR = '#c8e2a1'
  const COLORS = Object.freeze({ temperature_c: COLUMN_COLOR, moisture_pct: COLUMN_COLOR, ec_us_cm: COLUMN_COLOR, ph: COLUMN_COLOR })
  const METRICS = Object.keys(COLORS)
  const finite = Number.isFinite
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v))
  const colorFor = metric => COLORS[metric]?.slice(1).match(/../g).map(s => parseInt(s, 16) / 255) || null

  function buildMesh (input = {}) {
    const { bounds, stations, metric = 'temperature_c', scaleMax } = input || {}
    const { south, west, north, east } = bounds || {}
    const stats = { min: null, max: null, heightMin: null, heightMax: null, validCount: 0, baseline: 0, scaleMin: 0, scaleMax: 0 }
    if (![south, west, north, east].every(finite) || south < -90 || north > 90 || west < -180 || east > 180 ||
        north <= south || east <= west || !Array.isArray(stations) || !METRICS.includes(metric)) return { stats }
    const dx = (east - west) * Math.cos((south + north) * Math.PI / 360), dz = north - south
    const span = Math.max(dx, dz)
    const width = 2 * Math.max(dx / span, 0.02), depth = 2 * Math.max(dz / span, 0.02)
    const readings = []
    for (const station of stations) {
      if (!station || !finite(station.lat) || !finite(station.lon) || station.lat < south || station.lat > north || station.lon < west || station.lon > east) continue
      if ((station.valid === undefined || station.valid === true || station.valid === 1) && finite(station[metric])) readings.push({
        x: ((station.lon - west) / (east - west) - 0.5) * width,
        z: ((north - station.lat) / (north - south) - 0.5) * depth,
        value: station[metric], station
      })
    }
    if (!readings.length) return { stats }
    const min = Math.min(...readings.map(p => p.value)), max = Math.max(...readings.map(p => p.value))
    // One zero-based scale for every station. The viewer retains its range
    // across ticks, expanding only when a new observation exceeds it.
    const extent = Math.max(Math.abs(min), Math.abs(max), finite(scaleMax) ? scaleMax : 0) || 1
    Object.assign(stats, { min, max, heightMin: min, heightMax: max, validCount: readings.length,
      scaleMin: min < 0 ? -extent : 0, scaleMax: max > 0 ? extent : 0, extent, equal: min === max })
    const vertices = [], faces = [], faceStations = [], indices = []
    function vertex (x, y, z, rgb, light = 1) {
      const index = vertices.length / 7
      vertices.push(x, y, z, ...rgb, light)
      return index
    }
    const rgb = colorFor(metric)
    let nearestPair = Infinity
    for (let i = 0; i < readings.length; i++) for (let j = i + 1; j < readings.length; j++) {
      const d = Math.hypot(readings[i].x - readings[j].x, readings[i].z - readings[j].z)
      if (d > 1e-12) nearestPair = Math.min(nearestPair, d)
    }
    // Every site shares one radius. Constrain that common size by the closest distinct pair.
    const columnRadius = Math.min(0.072, nearestPair < Infinity ? Math.max(0.012, nearestPair * 0.36) : 0.072)
    for (const [stationIndex, p] of readings.entries()) {
      p.radius = columnRadius
      p.level = p.value / extent * 0.86
      p.bottom = Math.min(0, p.level); p.top = Math.max(0, p.level)
      p.start = vertices.length / 7
      for (let j = 0; j < SEGMENTS; j++) {
        const angle = j * Math.PI * 2 / SEGMENTS, x = p.x + Math.cos(angle) * p.radius, z = p.z + Math.sin(angle) * p.radius
        const light = clamp(0.52 + 0.48 * Math.cos(angle - 0.85) + 0.10 * Math.max(0, Math.cos(angle - 2.75)), 0, 1)
        vertex(x, p.bottom, z, rgb, light); vertex(x, p.top, z, rgb, light)
      }
      p.bottomCenter = vertex(p.x, p.bottom, p.z, rgb, 0.55)
      p.topCenter = vertex(p.x, p.top, p.z, rgb, 0.86)
      p.faceStart = faces.length
      for (let j = 0; j < SEGMENTS; j++) {
        const a = p.start + j * 2, b = p.start + ((j + 1) % SEGMENTS) * 2
        faces.push(a, b, a + 1, a + 1, b, b + 1, p.bottomCenter, b, a, p.topCenter, a + 1, b + 1)
        faceStations.push(stationIndex, stationIndex, stationIndex, stationIndex)
      }
      p.faceCount = faces.length - p.faceStart
    }
    if (vertices.length / 7 + 4 > 65535) throw new Error('所选站点过多，请缩小分析区域。')
    for (const index of faces) indices.push(index)
    // Only circular rims and the two view-dependent silhouette edges can be
    // outlined. No triangle grid is uploaded or drawn as an outline.
    for (const p of readings) {
      p.rimOffset = indices.length; p.rimCount = SEGMENTS * 4
      for (let j = 0; j < SEGMENTS; j++) {
        const a = p.start + j * 2, b = p.start + ((j + 1) % SEGMENTS) * 2
        indices.push(a, b, a + 1, b + 1)
      }
      p.edgeOffsets = []
      for (let j = 0; j < SEGMENTS; j++) { p.edgeOffsets.push(indices.length); indices.push(p.start + j * 2, p.start + j * 2 + 1) }
    }
    const halfX = width / 2 + 0.14, halfZ = depth / 2 + 0.14
    const zero = [0.65, 0.69, 0.63], lineStart = vertices.length / 7
    vertex(-halfX, 0, 0, zero); vertex(halfX, 0, 0, zero)
    vertex(0, 0, -halfZ, zero); vertex(0, 0, halfZ, zero)
    return { stats, readings, width, depth, halfX, halfZ, halfY: 0.92, lineStart,
      top: Math.max(0.0001, ...readings.map(p => p.top)), bottom: Math.min(0, ...readings.map(p => p.bottom)),
      vertices: new Float32Array(vertices), indices: new Uint16Array(indices), faceStations: new Uint16Array(faceStations), faceCount: faces.length }
  }

  function dimensions (w, h, dpr) {
    const ratio = finite(dpr) && dpr > 0 ? Math.min(dpr, 2.5) : 1
    const pixels = size => finite(size) ? clamp(Math.round(size * ratio), 1, 8192) : 1
    return { width: pixels(w), height: pixels(h), ratio }
  }

  const initial = { yaw: 0.64, pitch: 0.68, zoom: 1 }
  function projection (size, mesh, view = initial) {
    const yaw = finite(view.yaw) ? view.yaw : initial.yaw
    const pitch = finite(view.pitch) ? clamp(view.pitch, 0.15, 1.48) : initial.pitch
    const zoom = finite(view.zoom) ? clamp(view.zoom, 0.45, 4) : 1
    const c = Math.cos(yaw), s = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch)
    const extentX = Math.abs(c) * mesh.halfX + Math.abs(s) * mesh.halfZ
    const extentY = sp * (Math.abs(s) * mesh.halfX + Math.abs(c) * mesh.halfZ) + cp * mesh.halfY
    const scale = 0.93 * zoom * Math.min(size.width / extentX, size.height / extentY)
    const x = scale / size.width, y = scale / size.height
    // Column-major orthographic orbit; depth decreases toward the camera.
    return new Float32Array([
      c * x, s * sp * y, s * cp / 4, 0,
      0, cp * y, -sp / 4, 0,
      s * x, -c * sp * y, -c * cp / 4, 0,
      0, -0.13, 0, 1
    ])
  }

  function projectPoint (matrix, rect, x, y, z) {
    const px = x * matrix[0] + y * matrix[4] + z * matrix[8]
    const py = x * matrix[1] + y * matrix[5] + z * matrix[9]
    return { clientX: rect.left + (px + 1) * rect.width / 2, clientY: rect.top + (1 - py) * rect.height / 2,
      depth: x * matrix[2] + y * matrix[6] + z * matrix[10] }
  }

  function projectMesh (mesh, size, view, rect) {
    const matrix = projection(size, mesh, view), points = []
    for (let k = 0; k < mesh.vertices.length; k += 7) points.push(projectPoint(matrix, rect, ...mesh.vertices.subarray(k, k + 3)))
    return points
  }

  function stationHit (p, screen, distance = 0) {
    const s = p.station
    return { lat: s.lat, lon: s.lon, value: p.value, stationId: s.id || s.href, stationName: s.name || s.id,
      station: s, distance, exact: true, supported: true, ...screen }
  }

  // Orthographic screen-space ray/triangle intersection. Barycentric depth
  // chooses the visible front triangle after any orbit or zoom operation.
  function pickMesh (mesh, size, view, rect, clientX, clientY, projected) {
    if (!mesh?.vertices || !finite(clientX) || !finite(clientY) || clientX < rect.left || clientY < rect.top ||
        clientX > rect.left + rect.width || clientY > rect.top + rect.height) return null
    const points = projected || projectMesh(mesh, size, view, rect)
    let hit = null, depth = Infinity
    for (let k = 0; k < mesh.faceCount; k += 3) {
      const ia = mesh.indices[k], ib = mesh.indices[k + 1], ic = mesh.indices[k + 2]
      const a = points[ia], b = points[ib], c = points[ic]
      const den = (b.clientY - c.clientY) * (a.clientX - c.clientX) + (c.clientX - b.clientX) * (a.clientY - c.clientY)
      if (Math.abs(den) < 1e-10) continue
      const u = ((b.clientY - c.clientY) * (clientX - c.clientX) + (c.clientX - b.clientX) * (clientY - c.clientY)) / den
      const v = ((c.clientY - a.clientY) * (clientX - c.clientX) + (a.clientX - c.clientX) * (clientY - c.clientY)) / den
      const w = 1 - u - v
      if (u < -1e-7 || v < -1e-7 || w < -1e-7) continue
      const d = u * a.depth + v * b.depth + w * c.depth
      if (d >= depth) continue
      hit = stationHit(mesh.readings[mesh.faceStations[k / 3]], { clientX, clientY, depth: d })
      depth = d
    }
    return hit
  }

  const vertexSource = `
    attribute vec3 position;
    attribute vec4 pigment;
    uniform mat4 projection;
    uniform float uTop;
    varying lowp vec3 color;
    varying float surfaceLight;
    varying float heightShade;
    void main() {
      gl_Position = projection * vec4(position, 1.0);
      color = pigment.rgb;
      surfaceLight = pigment.a;
      heightShade = clamp(position.y / uTop, -1.0, 1.0);
    }`
  const fragmentSource = `
    precision mediump float;
    varying lowp vec3 color;
    varying float surfaceLight;
    varying float heightShade;
    uniform int layer;
    void main() {
      // Soft studio lighting: ambient body, a broad key light and a narrow highlight.
      float body = 0.62 + 0.38 * surfaceLight;
      float highlight = pow(surfaceLight, 9.0) * 0.34;
      float ground = mix(0.80, 1.0, clamp(heightShade * 0.5 + 0.5, 0.0, 1.0));
      vec3 rgb = color * body * ground + vec3(highlight);
      if (layer == 1) rgb = vec3(0.0);
      gl_FragColor = vec4(rgb, 1.0);
    }`

  function renderer (gl) {
    const program = gl.createProgram()
    const buffer = gl.createBuffer(), index = gl.createBuffer()
    function dispose () {
      gl.useProgram(null)
      gl.deleteBuffer(buffer)
      gl.deleteBuffer(index)
      gl.deleteProgram(program)
    }
    function attach (type, source) {
      const shader = gl.createShader(type)
      if (!shader) throw new Error('无法创建站点柱图着色器。')
      try {
        gl.shaderSource(shader, source)
        gl.compileShader(shader)
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error('站点柱图着色器编译失败，请检查显卡驱动。')
        gl.attachShader(program, shader)
      } finally { gl.deleteShader(shader) }
    }
    try {
      if (!program || !buffer || !index) throw new Error('三维站点柱图初始化失败，请检查可用显存。')
      attach(gl.VERTEX_SHADER, vertexSource)
      attach(gl.FRAGMENT_SHADER, fragmentSource)
      gl.linkProgram(program)
      if (!gl.getProgramParameter(program, gl.LINK_STATUS)) throw new Error('无法链接三维站点柱图着色器。')
    } catch (e) {
      dispose()
      throw e
    }
    gl.useProgram(program)
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, index)
    for (const [name, components, offset] of [['position', 3, 0], ['pigment', 4, 12]]) {
      const loc = gl.getAttribLocation(program, name)
      gl.enableVertexAttribArray(loc)
      gl.vertexAttribPointer(loc, components, gl.FLOAT, false, 28, offset)
    }
    const matrix = gl.getUniformLocation(program, 'projection')
    const layer = gl.getUniformLocation(program, 'layer')
    const top = gl.getUniformLocation(program, 'uTop')
    gl.clearColor(0, 0, 0, 0)
    gl.enable(gl.DEPTH_TEST)
    gl.depthFunc(gl.LEQUAL)
    gl.polygonOffset(1, 1)
    function upload (mesh) {
      if (!mesh?.vertices) return
      gl.bufferData(gl.ARRAY_BUFFER, mesh.vertices, gl.STATIC_DRAW)
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW)
    }
    function draw (mesh, size, view, hovered) {
      gl.viewport(0, 0, size.width, size.height)
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
      if (!mesh?.vertices) return
      gl.uniformMatrix4fv(matrix, false, projection(size, mesh, view))
      gl.uniform1f(top, mesh.top || 1)
      gl.uniform1i(layer, 0)
      gl.enable(gl.POLYGON_OFFSET_FILL)
      gl.drawElements(gl.TRIANGLES, mesh.faceCount, gl.UNSIGNED_SHORT, 0)
      gl.disable(gl.POLYGON_OFFSET_FILL)
      gl.drawArrays(gl.LINES, mesh.lineStart, 4)
      const p = mesh.readings.find(p => (p.station.id || p.station.href) === hovered)
      if (p) {
        gl.uniform1i(layer, 1)
        gl.lineWidth(1)
        // WebGL 1 implementations commonly clamp lineWidth to one pixel.
        // Offset the selected rim/silhouette draws in screen space for a clear
        // two-CSS-pixel contour without rebuilding or uploading any geometry.
        // The two silhouette edges are the ring vertices furthest left and right on screen.
        const base = projection(size, mesh, view)
        let left = 0, right = 0, minX = Infinity, maxX = -Infinity
        for (let j = 0; j < SEGMENTS; j++) {
          const k = (p.start + j * 2) * 7
          const x = mesh.vertices[k] * base[0] + mesh.vertices[k + 1] * base[4] + mesh.vertices[k + 2] * base[8] + base[12]
          if (x < minX) { minX = x; left = j }
          if (x > maxX) { maxX = x; right = j }
        }
        for (const [dx, dy] of [[0, 0], [-0.65, 0], [0.65, 0], [0, -0.65], [0, 0.65]]) {
          const outlineMatrix = projection(size, mesh, view)
          // Keep the projection's own translation so the contour stays on the cylinder.
          outlineMatrix[12] += dx * size.ratio * 2 / size.width
          outlineMatrix[13] += dy * size.ratio * 2 / size.height
          gl.uniformMatrix4fv(matrix, false, outlineMatrix)
          gl.drawElements(gl.LINES, p.rimCount, gl.UNSIGNED_SHORT, p.rimOffset * 2)
          for (const index of [left, right]) {
            gl.drawElements(gl.LINES, 2, gl.UNSIGNED_SHORT, p.edgeOffsets[index] * 2)
          }
        }
      }
    }
    return { upload, draw, dispose }
  }

  function create (canvas) {
    let gl
    try { gl = canvas.getContext('webgl', { alpha: true, antialias: true, depth: true }) } catch (_) {}
    if (!gl) throw new Error('当前环境无法使用 WebGL，请开启硬件加速或更换支持 WebGL 的浏览器。')
    let gpu = renderer(gl), mesh, size, frame = null, destroyed = false
    const view = { ...initial }, pointers = new Map()
    const previousTouchAction = canvas.style.touchAction
    canvas.style.touchAction = 'none'

    let projected = null, hovered = null, currentMetric = null, currentBounds = null, scaleMax = 0
    function draw () { projected = null; gpu?.draw(mesh, size, view, hovered) }
    function screenRect () {
      const r = canvas.getBoundingClientRect()
      return { left: r.left || 0, top: r.top || 0, width: r.width, height: r.height }
    }
    function requestDraw () {
      projected = null
      if (frame === null && gpu) frame = root.requestAnimationFrame(() => { frame = null; draw() })
    }
    function resize () {
      const rect = canvas.getBoundingClientRect()
      size = dimensions(rect.width, rect.height, root.devicePixelRatio)
      if (canvas.width !== size.width) canvas.width = size.width
      if (canvas.height !== size.height) canvas.height = size.height
      draw()
    }
    function scale (factor) { view.zoom = clamp(view.zoom * factor, 0.45, 4) }
    function distance () {
      const [a, b] = pointers.values()
      return Math.hypot(a.x - b.x, a.y - b.y)
    }
    function down (e) {
      if (e.button !== 0 || pointers.size >= 2) return
      canvas.setPointerCapture(e.pointerId)
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY })
    }
    function move (e) {
      const p = pointers.get(e.pointerId)
      if (!p) return
      const before = pointers.size === 2 ? distance() : 0
      if (pointers.size === 1) {
        view.yaw += (e.clientX - p.x) * 0.008
        view.pitch = clamp(view.pitch + (e.clientY - p.y) * 0.007, 0.15, 1.48)
      }
      p.x = e.clientX
      p.y = e.clientY
      if (before > 1) scale(distance() / before)
      requestDraw()
    }
    function up (e) {
      pointers.delete(e.pointerId)
      if (canvas.hasPointerCapture(e.pointerId)) canvas.releasePointerCapture(e.pointerId)
    }
    function wheel (e) {
      e.preventDefault()
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 300 : 1
      scale(Math.exp(-e.deltaY * unit * 0.0014))
      requestDraw()
    }
    function lost (e) { e.preventDefault(); gpu = null }
    function restored () {
      gpu = renderer(gl)
      gpu.upload(mesh)
      resize()
    }
    const handlers = {
      pointerdown: down, pointermove: move, pointerup: up, pointercancel: up, lostpointercapture: up,
      wheel, webglcontextlost: lost, webglcontextrestored: restored
    }
    for (const [name, fn] of Object.entries(handlers)) canvas.addEventListener(name, fn, { passive: false })
    const observer = root.ResizeObserver ? new root.ResizeObserver(resize) : null
    observer?.observe(canvas)
    root.addEventListener('resize', resize)
    resize()

    return {
      update (input) {
        if (destroyed) throw new Error('三维站点柱图已销毁，请重新创建。')
        const signature = JSON.stringify(input?.bounds)
        if (currentMetric !== input?.metric || currentBounds !== signature) scaleMax = 0
        currentMetric = input?.metric; currentBounds = signature
        mesh = buildMesh({ ...input, scaleMax })
        scaleMax = mesh.stats.extent || scaleMax
        if (!mesh.readings?.some(p => (p.station.id || p.station.href) === hovered)) hovered = null
        gpu?.upload(mesh)
        draw()
        return { ...mesh.stats }
      },
      pick (clientX, clientY) {
        if (destroyed || !mesh?.vertices || pointers.size) return null
        const rect = screenRect()
        // Rect position may change on page scroll, independently of draw().
        const signature = [rect.left, rect.top, rect.width, rect.height, view.yaw, view.pitch, view.zoom].join(',')
        if (!projected || projected.signature !== signature) projected = { signature, points: projectMesh(mesh, size, view, rect) }
        return pickMesh(mesh, size, view, rect, clientX, clientY, projected.points)
      },
      project (id) {
        if (destroyed || !mesh?.vertices) return null
        const i = mesh.readings.findIndex(p => (p.station.id || p.station.href) === id)
        if (i < 0) return null
        const screen = projectPoint(projection(size, mesh, view), screenRect(), mesh.readings[i].x, mesh.readings[i].level, mesh.readings[i].z)
        return stationHit(mesh.readings[i], screen)
      },
      setHovered (id) {
        const next = mesh?.readings?.some(p => (p.station.id || p.station.href) === id) ? id : null
        if (hovered !== next) { hovered = next; draw() }
      },
      reset () { Object.assign(view, initial); draw() },
      destroy () {
        if (destroyed) return
        destroyed = true
        observer?.disconnect()
        root.removeEventListener('resize', resize)
        for (const [name, fn] of Object.entries(handlers)) canvas.removeEventListener(name, fn)
        for (const pointerId of pointers.keys()) up({ pointerId })
        canvas.style.touchAction = previousTouchAction
        if (frame !== null) root.cancelAnimationFrame(frame)
        gpu?.dispose()
        gpu = mesh = null
      }
    }
  }

  root.SoilTerrain = { create, colors: COLORS, testing: { COLORS, SEGMENTS, colorFor, buildMesh, dimensions, projection, projectPoint, projectMesh, pickMesh } }
})(globalThis)

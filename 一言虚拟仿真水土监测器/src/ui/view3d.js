// 三维视图：加载 OpenSCAD 导出的 STL 分件，叠加屏幕贴图、指示灯、天线波纹、降雨与土体颜色。
// 坐标系：模型组内使用 OpenSCAD 坐标（mm，底板左下原点，Z 向上）；整体绕 X 轴旋转 -90° 适配 three.js 的 Y 向上。
import * as THREE from 'three'
import { STLLoader } from 'three/addons/loaders/STLLoader.js'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'

const EXPLODE = { case: 0, base: 0, core: 24, screen: 52, signal: 64, camera: 30, probe: 0, env: 0 }
const VIEWS = {
  iso: { pos: [150, 250, 250], target: [80, 18, -62] },
  top: { pos: [80, 470, -58], target: [80, 0, -59] },
  front: { pos: [80, 70, 230], target: [80, 16, -60] },
  camera: { pos: [-230, 90, -40], target: [60, 18, -55] },
  screen: { pos: [76, 135, 30], target: [76, 30, -30] },
  rear: { pos: [95, 95, -330], target: [85, 18, -80] },
  probe: { pos: [230, 170, -330], target: [80, 60, -200] },
}
const DRY = new THREE.Color('#8a6a45'), WET = new THREE.Color('#4a3520')

export class View3D {
  constructor (el, manifest, lcdCanvas, onPick) {
    this.el = el
    this.manifest = manifest
    this.lcdCanvas = lcdCanvas
    this.onPick = onPick
    this.parts = {}
    this.meshes = []
    this.layerVisible = {}
    this.explode = 0
    this.explodeTarget = 0
    this.labels = []
    this.showLabels = false
    this.state = null
    this.clock = new THREE.Clock()
    this.init()
  }

  init () {
    const r = this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false })
    r.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    r.setClearColor(0xeef3ec)
    this.el.appendChild(r.domElement)
    this.scene = new THREE.Scene()
    this.camera = new THREE.PerspectiveCamera(35, 1, 1, 12000)
    this.controls = new OrbitControls(this.camera, r.domElement)
    this.controls.enableDamping = true
    this.controls.dampingFactor = 0.08
    this.controls.maxDistance = 1800
    this.controls.minDistance = 30
    this.hemi = new THREE.HemisphereLight(0xffffff, 0xc9d4c2, 1.6)
    this.sun = new THREE.DirectionalLight(0xfff8ec, 1.7)
    this.sun.position.set(160, 420, 260)
    this.scene.add(this.hemi, this.sun)
    // 天空穹顶（顶点色渐变）
    const sky = this.sky = new THREE.Mesh(
      new THREE.SphereGeometry(6000, 32, 16),
      new THREE.MeshBasicMaterial({ vertexColors: true, side: THREE.BackSide, depthWrite: false, fog: false }))
    sky.geometry.setAttribute('color', new THREE.BufferAttribute(new Float32Array(sky.geometry.attributes.position.count * 3), 3))
    this.scene.add(sky)
    // 地面
    // 地面用不受光的浅色材质，和白底界面衔接
    const ground = this.ground = new THREE.Mesh(new THREE.PlaneGeometry(9000, 9000), new THREE.MeshBasicMaterial({ color: 0xe3ead9 }))
    ground.rotation.x = -Math.PI / 2
    ground.position.y = -0.3
    this.scene.add(ground)
    // 模型组：内部使用 OpenSCAD 坐标
    this.model = new THREE.Group()
    this.model.rotation.x = -Math.PI / 2
    this.scene.add(this.model)
    this.buildOverlays()
    this.setView('iso')
    new ResizeObserver(() => this.resize()).observe(this.el)
    this.resize()
    this.bindPointer()
    this.animate = this.animate.bind(this)
    requestAnimationFrame(this.animate)
  }

  async load () {
    const loader = new STLLoader()
    const jobs = this.manifest.parts.map(async p => {
      const buf = await (await fetch('/assets/models/' + p.file)).arrayBuffer()
      const geo = loader.parse(buf)
      geo.computeVertexNormals()
      const mat = new THREE.MeshStandardMaterial({ color: new THREE.Color(p.color), roughness: p.gloss ? 0.15 : 0.72, metalness: p.cls === 'metal' || /metal|can|patch|pins/.test(p.name) ? 0.55 : 0.05 })
      if (p.opacity != null) { mat.transparent = true; mat.opacity = p.opacity; mat.depthWrite = false; mat.side = THREE.DoubleSide }
      if (p.emissive) { mat.emissive = new THREE.Color(p.color); mat.emissiveIntensity = 0.2 }
      const mesh = new THREE.Mesh(geo, mat)
      mesh.userData = { name: p.name, group: p.group, opacity: p.opacity, emissive: p.emissive }
      mesh.name = p.name
      this.model.add(mesh)
      this.parts[p.name] = mesh
      this.meshes.push(mesh)
    })
    await Promise.all(jobs)
    this.model.traverse(o => { if (o.isMesh && o.userData.group) this.applyLayer(o) })
  }

  /** 叠加物：屏幕贴图、指示灯、按键拾取盒、天线波纹、GNSS 脉冲、降雨 */
  buildOverlays () {
    const L = this.manifest.layout
    // 屏幕
    this.lcdTexture = new THREE.CanvasTexture(this.lcdCanvas)
    this.lcdTexture.colorSpace = THREE.SRGBColorSpace
    this.lcdTexture.anisotropy = 4
    const lcd = this.lcdMesh = new THREE.Mesh(new THREE.PlaneGeometry(L.lcd.w, L.lcd.d), new THREE.MeshBasicMaterial({ map: this.lcdTexture, toneMapped: false }))
    lcd.position.set(L.lcd.x + L.lcd.w / 2, L.lcd.y + L.lcd.d / 2, L.lcd.z + 0.08)
    lcd.userData = { group: 'screen', pick: 'lcd' }
    this.model.add(lcd)
    // 指示灯
    this.leds = L.leds.map(d => {
      const m = new THREE.Mesh(new THREE.SphereGeometry(1.5, 16, 12), new THREE.MeshBasicMaterial({ color: new THREE.Color(d.color).multiplyScalar(0.15) }))
      m.position.set(d.x, d.y, d.z + 0.6)
      m.userData = { group: d.board === 'core' ? 'core' : d.board === 'signal' ? 'signal' : 'base', led: d }
      this.model.add(m)
      return m
    })
    // 按键拾取盒（不可见）
    this.keyBoxes = L.buttons.map(b => {
      const m = new THREE.Mesh(new THREE.BoxGeometry(b.w + 2, b.d + 2, 4), new THREE.MeshBasicMaterial({ visible: false }))
      m.position.set(b.x + b.w / 2, b.y + b.d / 2, b.z + 1)
      m.userData = { group: 'screen', pick: 'key', key: b.id }
      this.model.add(m)
      return m
    })
    // 天线波纹
    this.waves = [0, 1, 2].map(i => {
      const m = new THREE.Mesh(new THREE.TorusGeometry(16, 0.7, 8, 48), new THREE.MeshBasicMaterial({ color: 0x4c9a45, transparent: true, opacity: 0 }))
      m.position.set(L.antenna.x0 + L.antenna.w / 2, L.antenna.y0 + L.antenna.d / 2, L.antenna.z0 + L.antenna.h + 6)
      m.userData = { group: 'signal', phase: i / 3 }
      this.model.add(m)
      return m
    })
    // GNSS 脉冲
    this.gnssRing = new THREE.Mesh(new THREE.RingGeometry(10, 11.2, 48), new THREE.MeshBasicMaterial({ color: 0xe8862e, transparent: true, opacity: 0, side: THREE.DoubleSide }))
    this.gnssRing.position.set(L.gnssPatch.x, L.gnssPatch.y, L.gnssPatch.z + 6)
    this.gnssRing.userData = { group: 'signal' }
    this.model.add(this.gnssRing)
    // 降雨
    const N = 1400
    const pos = new Float32Array(N * 3)
    for (let i = 0; i < N; i++) { pos[i * 3] = -160 + Math.random() * 620; pos[i * 3 + 1] = -160 + Math.random() * 560; pos[i * 3 + 2] = Math.random() * 430 }
    const rg = new THREE.BufferGeometry()
    rg.setAttribute('position', new THREE.BufferAttribute(pos, 3))
    this.rain = new THREE.Points(rg, new THREE.PointsMaterial({ color: 0x7fa6c9, size: 2.4, transparent: true, opacity: 0.8, sizeAttenuation: true }))
    this.rain.userData = { group: 'env' }
    this.rain.frustumCulled = false
    this.model.add(this.rain)
    this.rainCount = 0
    // 标注
    this.buildLabels()
  }

  buildLabels () {
    const B = this.manifest.boards.boards
    const coreX0 = 50.754, coreY0 = 0.182, coreZ0 = 16
    const sigX0 = 136, sigY0 = 75, sigZ0 = 25.6
    const pick = (board, names) => B[board].parts.filter(p => names.includes(p.desig))
    const add = (text, x, y, z) => this.labels.push({ text, pos: new THREE.Vector3(x, y, z) })
    for (const p of pick('base', ['U1', 'U2', 'CN2', 'CN4', 'CN1', 'DC1', 'SW1', 'P1', 'U27', 'FPC1', 'LED1', 'U15', 'U18', 'U32', 'H1', 'SW2', 'SW3'])) {
      add(`${p.desig} ${p.footprint.split('_')[0].slice(0, 14)}`, p.x, p.y, 6.6 + p.h)
    }
    for (const p of pick('core', ['U1', 'U3', 'CARD1', 'H1', 'DFU', 'LED3', 'LED4', 'P1', 'P2'])) {
      add(`${p.desig} ${p.footprint.split('_')[0].slice(0, 14)}`, p.x + coreX0 + 1.7, p.y + coreY0, coreZ0 + 1.6 + p.h)
    }
    for (const p of pick('signal', ['U1', 'USB1', 'CN2', 'RF1', 'SW1', 'SW3', 'LED1', 'L1', 'CARD1'])) {
      const z = p.layer === 'B' ? sigZ0 + p.h : sigZ0 - 1.6 - p.h
      add(`${p.desig} ${p.footprint.split('_')[0].slice(0, 14)}`, p.x + sigX0, sigY0 - p.y, z)
    }
    const L = this.manifest.layout
    for (const b of L.buttons) add(b.id, b.x + b.w / 2, b.y + b.d / 2, b.z + 2)
    add('屏幕 240×320', L.lcd.x + L.lcd.w / 2, L.lcd.y + L.lcd.d / 2, L.lcd.z + 1)
    add('摄像头 OV5640', L.lens.x, L.lens.y, L.lens.z + 2)
    add('4G 天线', L.antenna.x0 + L.antenna.w / 2, L.antenna.y0 + L.antenna.d / 2, L.antenna.z0 + L.antenna.h)
    add('土壤探针（五插针）', L.probe.x, L.probe.y, L.probe.top + L.probe.body[2] + 14)
    this.labelBox = document.getElementById('labels')
    this.labelBox.innerHTML = ''
    for (const l of this.labels) { l.el = document.createElement('div'); l.el.className = 'tag'; l.el.textContent = l.text; l.el.style.display = 'none'; this.labelBox.appendChild(l.el) }
  }

  applyLayer (o) {
    const g = o.userData.group
    o.visible = this.layerVisible[g] !== false
  }
  setLayer (group, visible) {
    this.layerVisible[group] = visible
    this.model.traverse(o => { if (o.isMesh && o.userData.group === group) o.visible = visible })
  }
  setLidOpacity (v) {
    const lid = this.parts.lid
    if (!lid) return
    lid.material.opacity = v
    lid.material.transparent = v < 1
    lid.material.depthWrite = v >= 1
  }
  setExplode (on) { this.explodeTarget = on ? 1 : 0 }
  setView (name) {
    const v = VIEWS[name] || VIEWS.iso
    this.camera.position.set(...v.pos)
    this.controls.target.set(...v.target)
    this.controls.update()
  }
  setLabels (on) {
    this.showLabels = on
    if (!on) for (const l of this.labels) l.el.style.display = 'none'
  }

  resize () {
    const w = this.el.clientWidth || 800, h = this.el.clientHeight || 600
    this.renderer.setSize(w, h, false)
    this.camera.aspect = w / h
    this.camera.updateProjectionMatrix()
  }

  bindPointer () {
    const dom = this.renderer.domElement
    let down = null
    dom.addEventListener('pointerdown', e => { down = { x: e.clientX, y: e.clientY, t: performance.now() } })
    dom.addEventListener('pointerup', e => {
      if (!down) return
      const moved = Math.hypot(e.clientX - down.x, e.clientY - down.y)
      const dt = performance.now() - down.t
      down = null
      if (moved > 5 || dt > 600 || e.button !== 0) return
      this.pick(e)
    })
  }

  pick (e) {
    const rect = this.renderer.domElement.getBoundingClientRect()
    const ndc = new THREE.Vector2(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1)
    const ray = new THREE.Raycaster()
    ray.setFromCamera(ndc, this.camera)
    const targets = [this.lcdMesh, ...this.keyBoxes].filter(m => m.visible || m === this.lcdMesh)
    const hit = ray.intersectObjects(targets, false)[0]
    if (!hit) return
    if (hit.object.userData.pick === 'key') return this.onPick({ type: 'key', k: hit.object.userData.key })
    if (hit.uv) {
      const x = Math.floor(hit.uv.x * 240), y = Math.floor((1 - hit.uv.y) * 320)
      this.onPick({ type: 'touch', x, y })
    }
  }

  /** 由状态快照驱动画面 */
  update (s) {
    this.state = s
    const powered = s.powered
    this.sun.intensity = powered ? 1.7 : 0.7
    this.hemi.intensity = powered ? 1.6 : 1.0
    // 土体颜色随含水率
    const soil = this.parts.env_soil
    if (soil) soil.material.color.copy(DRY).lerp(WET, Math.min(1, s.env.moisture_pct / 50))
    // 指示灯
    const blink = Math.floor(performance.now() / 250) % 2 === 0
    for (const m of this.leds) {
      const id = m.userData.led.id
      let on = false
      if (powered) {
        if (id === 'core_LED3') on = true                                  // 电源指示常亮
        else if (id === 'core_LED4') on = s.io_busy ? blink : (s.stats.samples % 2 === 0)   // 状态指示
        else if (id === 'signal_LED1') on = s.air.online ? (s.link.stats.tx % 2 === 0 || blink) : (s.air.powered ? blink : false)
        else on = s.tf.mounted
      }
      m.material.color.set(m.userData.led.color).multiplyScalar(on ? 1 : 0.12)
    }
    // 屏幕
    const scr = s.screen
    this.lcdTexture.needsUpdate = true
    this.lcdMesh.material.color.setScalar(scr.on ? Math.max(0.25, Math.min(1, (scr.brightness ?? 100) / 100)) : 0.02)
    // 天线波纹与 GNSS
    this.signal = powered && s.air.online ? Math.max(0.2, s.env.signal) : 0
    this.gnssOn = powered && s.air.gnss_on
    // 降雨
    this.rainCount = Math.round(Math.min(1, s.env.rain_mm_h / 60) * 1400)
    this.skyColors(s)
  }

  skyColors (s) {
    const hour = s.clock.beijing ? s.clock.beijing.h : 12
    const day = Math.max(0, Math.min(1, Math.sin(((hour - 6) / 12) * Math.PI)))
    const rain = Math.min(1, s.env.rain_mm_h / 40)
    const top = new THREE.Color(0x2a3550).lerp(new THREE.Color(0xbcd7ee), day).lerp(new THREE.Color(0xa9b0b6), rain * 0.8)
    const low = new THREE.Color(0x55617a).lerp(new THREE.Color(0xf2f6ec), day).lerp(new THREE.Color(0xcfd4d4), rain * 0.8)
    const pos = this.sky.geometry.attributes.position, col = this.sky.geometry.attributes.color
    const c = new THREE.Color()
    for (let i = 0; i < pos.count; i++) {
      const t = Math.max(0, Math.min(1, pos.getY(i) / 6000))
      c.copy(low).lerp(top, Math.pow(t, 0.6))
      col.setXYZ(i, c.r, c.g, c.b)
    }
    col.needsUpdate = true
    this.ground.material.color.set(0x9aa295).lerp(new THREE.Color(0xe3ead9), day)
  }

  animate () {
    requestAnimationFrame(this.animate)
    const dt = Math.min(0.1, this.clock.getDelta())
    const t = performance.now() / 1000
    // 分层展开
    if (this.explode !== this.explodeTarget) {
      this.explode += (this.explodeTarget - this.explode) * Math.min(1, dt * 6)
      if (Math.abs(this.explode - this.explodeTarget) < 0.002) this.explode = this.explodeTarget
      for (const m of this.meshes) m.position.z = (EXPLODE[m.userData.group] || 0) * this.explode
      for (const m of [this.lcdMesh, ...this.leds, ...this.keyBoxes]) m.position.z = (m.userData.baseZ ?? (m.userData.baseZ = m.position.z)) + (EXPLODE[m.userData.group] || 0) * this.explode
    }
    // 天线波纹
    for (const w of this.waves) {
      const p = (t * 0.6 * (0.5 + (this.signal || 0)) + w.userData.phase) % 1
      w.visible = (this.signal || 0) > 0
      w.scale.setScalar(0.3 + p * 1.5)
      w.material.opacity = (1 - p) * 0.7 * (this.signal || 0)
    }
    // GNSS 脉冲
    const g = (t * 0.8) % 1
    this.gnssRing.visible = Boolean(this.gnssOn)
    this.gnssRing.scale.setScalar(0.4 + g * 1.4)
    this.gnssRing.material.opacity = this.gnssOn ? (1 - g) * 0.8 : 0
    // 降雨
    const rg = this.rain.geometry
    rg.setDrawRange(0, this.rainCount || 0)
    if (this.rainCount) {
      const pos = rg.attributes.position
      for (let i = 0; i < this.rainCount; i++) {
        let z = pos.getZ(i) - dt * 420
        if (z < 0) { z = 430; pos.setX(i, -160 + Math.random() * 620); pos.setY(i, -160 + Math.random() * 560) }
        pos.setZ(i, z)
      }
      pos.needsUpdate = true
    }
    this.controls.update()
    this.renderer.render(this.scene, this.camera)
    if (this.showLabels) this.placeLabels()
  }

  placeLabels () {
    const w = this.el.clientWidth, h = this.el.clientHeight
    const v = new THREE.Vector3()
    for (const l of this.labels) {
      v.copy(l.pos).applyMatrix4(this.model.matrixWorld).project(this.camera)
      if (v.z > 1 || v.z < -1) { l.el.style.display = 'none'; continue }
      l.el.style.display = ''
      l.el.style.left = ((v.x + 1) / 2 * w).toFixed(1) + 'px'
      l.el.style.top = ((1 - v.y) / 2 * h).toFixed(1) + 'px'
    }
  }

  /** 用独立的渲染器按“镜头取景”渲染一帧 1280×960 JPEG（供相机拍照使用） */
  /** 建立“镜头取景”用的独立渲染器与相机（首次调用会编译着色器，故提供预热） */
  ensureLens () {
    if (this.lens) return
    const canvas = document.createElement('canvas')
    canvas.width = 1280; canvas.height = 960
    const r = this.lens = new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true })
    r.setPixelRatio(1)
    r.setSize(1280, 960, false)
    this.lensCam = new THREE.PerspectiveCamera(62, 1280 / 960, 1, 12000)
    const L = this.manifest.layout
    // 镜头在相机模组上（外壳左侧外伸），朝土体与探针方向取景
    const from = new THREE.Vector3(L.lens.x, L.lens.y, L.lens.z + 14)
    const to = new THREE.Vector3(L.probe.x + 10, L.probe.y + 40, L.probe.top - 10)
    this.lensCam.position.copy(from).applyMatrix4(this.model.matrixWorld)
    this.lensCam.up.set(0, 1, 0)
    this.lensCam.lookAt(to.applyMatrix4(this.model.matrixWorld))
    this.lens.updateMatrixWorld()
  }
  warmLens () {
    try { this.ensureLens(); this.lens.render(this.scene, this.lensCam); return true } catch { return false }
  }

  async renderLensFrame (overlay = {}) {
    this.ensureLens()
    this.lens.render(this.scene, this.lensCam)
    const out = document.createElement('canvas')
    out.width = 1280; out.height = 960
    const c = out.getContext('2d')
    c.drawImage(this.lens.domElement, 0, 0)
    c.font = 'bold 30px Consolas, "Microsoft YaHei", monospace'
    c.shadowColor = 'rgba(255,255,255,.9)'; c.shadowBlur = 8
    c.fillStyle = '#1d211d'
    c.fillText('SIM-CAM 1280X960', 28, 46)
    c.fillStyle = '#8a5a12'
    c.fillText(overlay.stamp || '', 28, 88)
    c.font = '24px Consolas, "Microsoft YaHei", monospace'
    c.fillStyle = '#2d4a2a'
    c.fillText(overlay.values || '', 28, 126)
    for (const q of [0.85, 0.7, 0.55, 0.4]) {
      const blob = await new Promise(res => out.toBlob(res, 'image/jpeg', q))
      if (blob && blob.size <= 110000) return blob
    }
    return new Promise(res => out.toBlob(res, 'image/jpeg', 0.35))
  }
}

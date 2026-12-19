// 用 OpenSCAD 命令行把 scad/device.scad 分件导出为 STL，并写出界面用的清单 assets/models/manifest.json
// 用法：node scad/build.mjs [--force] [--only tray,lid]
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = dirname(here)
const outDir = join(root, 'assets', 'models')
const scadFile = join(here, 'device.scad')

const candidates = [
  process.env.OPENSCAD,
  'C:\\Program Files\\OpenSCAD\\openscad.com',
  'C:\\Program Files\\OpenSCAD\\openscad.exe',
  '/usr/bin/openscad',
  'openscad',
].filter(Boolean)
const openscad = candidates.find(p => p === 'openscad' || existsSync(p))

// [名称, 颜色, 附加属性]
const PARTS = [
  ['tray', '#365364', { group: 'case' }],
  ['lid', '#adc5d1', { group: 'case', opacity: 0.32 }],
  ['base_pcb', '#176e51', { group: 'base' }],
  ['base_hdr', '#1b2a33', { group: 'base' }],
  ['base_term', '#5caf85', { group: 'base' }],
  ['base_ic', '#1a1d21', { group: 'base' }],
  ['base_passive', '#c2b08a', { group: 'base' }],
  ['base_power', '#2a2f36', { group: 'base' }],
  ['base_can', '#9aa3ad', { group: 'base' }],
  ['base_led', '#ff3b30', { group: 'base', emissive: true }],
  ['base_btn', '#30343b', { group: 'base' }],
  ['core_pcb', '#298460', { group: 'core' }],
  ['core_hdr', '#1b2a33', { group: 'core' }],
  ['core_ic', '#1a1d21', { group: 'core' }],
  ['core_passive', '#c2b08a', { group: 'core' }],
  ['core_power', '#2a2f36', { group: 'core' }],
  ['core_metal', '#c4c8cc', { group: 'core' }],
  ['core_led', '#ff3b30', { group: 'core', emissive: true }],
  ['core_btn', '#30343b', { group: 'core' }],
  ['screen_pcb', '#272d33', { group: 'screen' }],
  ['screen_lcd', '#0b2336', { group: 'screen' }],
  ['screen_btn', '#ffe4ae', { group: 'screen' }],
  ['screen_fpc', '#dbc08a', { group: 'screen' }],
  ['signal_pcb', '#23664c', { group: 'signal' }],
  ['signal_metal', '#c4c8cc', { group: 'signal' }],
  ['signal_term', '#e8e4d8', { group: 'signal' }],
  ['signal_ic', '#1a1d21', { group: 'signal' }],
  ['signal_passive', '#c2b08a', { group: 'signal' }],
  ['signal_power', '#2a2f36', { group: 'signal' }],
  ['signal_btn', '#30343b', { group: 'signal' }],
  ['signal_led', '#ff3b30', { group: 'signal', emissive: true }],
  ['signal_patch', '#efd694', { group: 'signal' }],
  ['camera_pcb', '#30353a', { group: 'camera' }],
  ['camera_lens', '#202a34', { group: 'camera' }],
  ['camera_glass', '#102c45', { group: 'camera', gloss: true }],
  ['ribbon', '#fff6de', { group: 'screen' }],
  ['wires', '#b9770e', { group: 'signal' }],
  ['antenna', '#1c1c1e', { group: 'signal' }],
  ['probe', '#15181b', { group: 'probe' }],
  ['probe_pins', '#c8ccd0', { group: 'probe' }],
  ['probe_cable', '#1c1c1e', { group: 'probe' }],
  ['wire_br', '#6b3f1d', { group: 'probe' }],
  ['wire_ye', '#e2c200', { group: 'probe' }],
  ['wire_bk', '#111111', { group: 'probe' }],
  ['wire_bl', '#1f5fbf', { group: 'probe' }],
  ['env_soil', '#6b4a2f', { group: 'env' }],
]

// 与 device.scad 保持一致的布局常量（mm，底板坐标系）
const coreX0 = 50.754, coreY0 = 0.182, coreZ0 = 16
const scrX0 = coreX0 + 3.11, scrY0 = coreY0, scrZ0 = 25
const sigX0 = 136, sigY0 = 75, sigZ0 = 25.6
const layout = {
  unit: 'mm',
  frame: '底板左下为原点；Y=0 为电源边（前壁）；Z 自外壳底面向上',
  enclosure: { x0: -7.4, y0: -7.4, x1: 174.4, y1: 117.4, z1: 32 },
  lcd: { x: scrX0 + 2, y: scrY0 + 7, w: 41, d: 52, z: scrZ0 + 5, px: [240, 320] },
  buttons: [0, 1, 2].map(i => ({ id: 'K' + (i + 1), x: scrX0 + 10.49 + 10 * i, y: scrY0 + 62, w: 4, d: 5, z: scrZ0 + 5 })),
  leds: [
    { id: 'base_LED1', board: 'base', x: 159.936, y: 40.29, z: 7.1, color: '#ff3b30', label: '底板 LED1' },
    { id: 'core_LED3', board: 'core', x: 9.9 + coreX0 + 1.7, y: 54.895 + coreY0, z: coreZ0 + 2.0, color: '#ff3b30', label: '核心板 LED3 电源' },
    { id: 'core_LED4', board: 'core', x: 8.362 + coreX0 + 1.7, y: 54.888 + coreY0, z: coreZ0 + 2.0, color: '#2ee66b', label: '核心板 LED4 状态' },
    { id: 'signal_LED1', board: 'signal', x: sigX0 + 1.397, y: sigY0 + 28.575, z: sigZ0 - 2.1, color: '#ff3b30', label: '信号板 LED1' },
  ],
  lens: { x: -18.185, y: 29.464, z: 25.2, d: 5.6 },
  camera: { x0: -24.185, y0: 17.464, z: 15.6, w: 36, d: 24 },
  probe: { x: 80, y: 200, top: 60, body: [45, 15, 78] },
  soil: { x0: 20, y0: 150, z0: 0, w: 120, d: 100, h: 60 },
  antenna: { x0: 181, y0: 78, z0: 44, w: 13, d: 32, h: 74 },
  gnssPatch: { x: sigX0 + 9.9, y: sigY0 + 22.188, z: sigZ0 },
  coreOffsetNote: '核心板按 11-11 底板 U1/U2 排母实际位置摆放；V3 概念模型整体偏右 4.139 mm（core_dx=4.139 可复现）',
}

function run(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(openscad, args, { cwd: here, stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', d => { out += d })
    child.stderr.on('data', d => { out += d })
    child.on('error', reject)
    child.on('close', code => code === 0 ? resolve(out) : reject(new Error(`openscad 退出码 ${code}\n${out.slice(-800)}`)))
  })
}

const force = process.argv.includes('--force')
const onlyIdx = process.argv.indexOf('--only')
const only = onlyIdx > 0 ? process.argv[onlyIdx + 1].split(',') : null
mkdirSync(outDir, { recursive: true })
const scadMtime = Math.max(statSync(scadFile).mtimeMs, statSync(join(here, 'generated', 'base.scad')).mtimeMs,
  statSync(join(here, 'generated', 'core.scad')).mtimeMs, statSync(join(here, 'generated', 'signal.scad')).mtimeMs)

let built = 0, skipped = 0
for (const [name] of PARTS) {
  if (only && !only.includes(name)) continue
  const target = join(outDir, name + '.stl')
  if (!force && existsSync(target) && statSync(target).mtimeMs > scadMtime) { skipped++; continue }
  const started = Date.now()
  await run(['-o', target, '-D', `part="${name}"`, scadFile])
  built++
  console.log(`built ${name}.stl ${(statSync(target).size / 1024).toFixed(1)} KB in ${Date.now() - started} ms`)
}

const boards = JSON.parse(readFileSync(join(here, 'generated', 'boards.json'), 'utf8'))
const manifest = {
  generatedBy: 'scad/build.mjs',
  source: 'scad/device.scad',
  parts: PARTS.map(([name, color, extra]) => ({ name, file: name + '.stl', color, ...extra })),
  layout,
  boards,
}
writeFileSync(join(outDir, 'manifest.json'), JSON.stringify(manifest))
console.log(`done: built ${built}, skipped ${skipped}, manifest -> ${join(outDir, 'manifest.json')}`)

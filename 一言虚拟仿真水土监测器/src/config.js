// 配置加载：config/default.json（可编辑）→ config/local.json（可选覆盖）→ config/lab.json（实验站启动器写入）→ 环境变量。
// 链路字段会按 mqttUrl / deviceId 自动补全 host、port 与三个主题。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomBytes } from 'node:crypto'

export const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const readJson = file => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null } }
const merge = (a, b) => {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return b ?? a
  const out = { ...a }
  for (const [k, v] of Object.entries(b)) out[k] = (v && typeof v === 'object' && !Array.isArray(v) && a && typeof a[k] === 'object') ? merge(a[k], v) : v
  return out
}

export const DEFAULTS = {
  server: { host: '127.0.0.1', port: 8791, open: true },
  dataDir: 'data',
  sim: { timeScale: 1, autoSetClock: true, autoPowerOn: true, screenAlwaysOn: true },
  link: {
    mode: 'r2',                       // r1：S1+GNSS+pong；r2：再加 A3 控制帧与照片上传
    mqttUrl: 'mqtt://127.0.0.1:1883',
    deviceId: 'ws_dev_demo', username: 'ws_dev_demo', clientId: 'ws_air_demo', password: '',
    keepalive: 60, publishIntervalMs: 700,
    // 回环实验站 ws_dev_demo 的公开夹具密钥（tools/r2-fixture.mjs：bytes(0,32)）
    controlKeyHex: '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f',
    photo: { url: '', auth: 'bearer', token: '', path: '/lab/photos' },
    tls: null,
  },
  env: {},
}

/** 按 mqttUrl 与 deviceId 补全 host/port/topics */
export function normalizeLink (link) {
  const out = { ...DEFAULTS.link, ...link }
  try {
    const u = new URL(out.mqttUrl)
    out.host = u.hostname
    out.port = Number(u.port) || (u.protocol === 'mqtts:' ? 8883 : 1883)
  } catch { /* 保留显式 host/port */ }
  const suffix = String(out.deviceId || '').replace(/^ws_dev_/, '')
  if (!out.topics) out.topics = { up: `ws/test/${suffix}/up`, down: `ws/test/${suffix}/down`, ack: `ws/test/${suffix}/ack` }
  if (out.mode === 'r2') {
    if (!out.stateEpochHex) out.stateEpochHex = randomBytes(16).toString('hex')
    if (!out.mediaEpochHex) out.mediaEpochHex = randomBytes(16).toString('hex')
  }
  return out
}

/** 把 r2-lab.mjs 打印的 JSON 映射成链路配置 */
export function linkFromLab (lab) {
  if (!lab || !lab.mqtt) return null
  const deviceId = lab.device || 'ws_dev_demo'
  return {
    mode: 'r2',
    mqttUrl: lab.mqtt,
    deviceId, username: lab.username || deviceId, clientId: lab.clientId || `ws_air_${deviceId.replace(/^ws_dev_/, '')}`,
    password: lab.password || '',
    controlKeyHex: deviceId === 'ws_dev_demo' ? DEFAULTS.link.controlKeyHex : '',
    photo: { url: lab.photo || '', auth: 'bearer', token: lab.photo_token || '', path: '/lab/photos' },
  }
}

export function loadConfig (argv = process.argv.slice(2)) {
  const dir = path.join(ROOT, 'config')
  const fileCfg = readJson(path.join(dir, 'default.json')) || {}
  const localCfg = readJson(path.join(dir, 'local.json')) || {}
  let cfg = merge(DEFAULTS, fileCfg)
  // --profile <名字>：只加载 default.json + config/profile-<名字>.json（不叠加 local.json 与实验站配置）
  const profileIdx = argv.indexOf('--profile')
  const profile = profileIdx >= 0 ? argv[profileIdx + 1] : null
  const lab = profile ? null : readJson(path.join(dir, 'lab.json'))
  if (profile) {
    const file = readJson(path.join(dir, `profile-${profile}.json`))
    if (!file) throw new Error(`未找到配置 config/profile-${profile}.json`)
    cfg = merge(cfg, file)
  } else {
    cfg = merge(cfg, localCfg)
    if (lab) cfg.link = merge(cfg.link, linkFromLab(lab))
  }
  // 站点身份（状态代号、媒体代号）跨重启保持不变：服务端见到代号变化会判 EPOCH_CHANGED 并停控。
  // 只有在配置文件里显式写了代号时才覆盖持久化值。
  // 配置档里写明的代号即显式值，不被本机持久化身份覆盖
  const explicit = profile ? { ...(cfg.link || {}) } : { ...(fileCfg.link || {}), ...(localCfg.link || {}) }
  const idFile = path.join(ROOT, cfg.dataDir, 'identity.json')
  const ident = readJson(idFile)
  cfg.link = normalizeLink(cfg.link)
  if (cfg.link.mode === 'r2' && ident) {
    if (!explicit.stateEpochHex && ident.stateEpochHex) cfg.link.stateEpochHex = ident.stateEpochHex
    if (!explicit.mediaEpochHex && ident.mediaEpochHex) cfg.link.mediaEpochHex = ident.mediaEpochHex
  }
  if (process.env.SIM_MQTT_URL) cfg.link.mqttUrl = process.env.SIM_MQTT_URL
  if (process.env.SIM_PASSWORD) cfg.link.password = process.env.SIM_PASSWORD
  if (process.env.SIM_MODE) cfg.link.mode = process.env.SIM_MODE
  if (process.env.SIM_TIME_SCALE) cfg.sim.timeScale = Number(process.env.SIM_TIME_SCALE) || 1
  const arg = (name, fallback) => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback }
  if (argv.includes('--port')) cfg.server.port = Number(arg('--port', cfg.server.port))
  if (argv.includes('--no-open')) cfg.server.open = false
  if (argv.includes('--time-scale')) cfg.sim.timeScale = Number(arg('--time-scale', 1)) || 1
  if (argv.includes('--mqtt')) cfg.link = normalizeLink({ ...cfg.link, mqttUrl: arg('--mqtt', cfg.link.mqttUrl) })
  cfg.link = normalizeLink(cfg.link)
  cfg.profile = profile || null
  cfg.dataDir = path.resolve(ROOT, cfg.dataDir)
  fs.mkdirSync(cfg.dataDir, { recursive: true })
  if (cfg.link.mode === 'r2') {
    try { fs.writeFileSync(idFile, JSON.stringify({ stateEpochHex: cfg.link.stateEpochHex, mediaEpochHex: cfg.link.mediaEpochHex }, null, 2)) } catch { /* 忽略 */ }
  }
  return cfg
}

export function saveLocalLink (patch) {
  const file = path.join(ROOT, 'config', 'local.json')
  const cur = readJson(file) || {}
  const next = merge(cur, { link: patch })
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(next, null, 2) + '\n')
  return next
}

// 在线上把“一言仿真站”加入 R2 配置副本（不修改原配置）。
// 用法：node tools/yiyansim-add-site.mjs <原配置> <新配置> <凭据输出>
// 凭据输出含新设备的密码、控制密钥与状态代号（只写到 0600 文件，供仿真器本地配置使用）。
import { readFileSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { hashPassword } from '../lib/auth.js'

const [active, next, out] = process.argv.slice(2)
if (!active || !next || !out) { console.error('usage: <active-config> <new-config> <credentials-out>'); process.exit(2) }
const cfg = JSON.parse(readFileSync(active, 'utf8'))
const p = cfg.publicR2
const id = 'ws_dev_yiyansim01', suffix = 'yiyansim01'
if (cfg.devices.some(d => d.id === id) || (p.sites || []).some(s => s.id === id)) { console.error('site already present'); process.exit(1) }
const alnum = n => { let s = ''; while (s.length < n) s += randomBytes(n).toString('base64url').replace(/[^A-Za-z0-9]/g, ''); return s.slice(0, n) }
const password = alnum(32), controlKey = randomBytes(32).toString('hex'), epoch = randomBytes(16).toString('hex')
const user = cfg.web.users[0]
const rights = user.r2[p.id]
if (!Array.isArray(rights)) { console.error('owner rights missing'); process.exit(1) }
cfg.devices.push({ id, username: id, clientId: `r2lab_${suffix}`, passwordHash: hashPassword(password),
  up: `r2lab/${suffix}/up`, down: `r2lab/${suffix}/down`, g2: true, name: '一言仿真站', region: '仿真' })
user.r2 = { ...user.r2, [id]: [...rights] }
const first = { id: p.id, suffix: p.suffix, controlKey: p.controlKey, enrollment: p.enrollment }
if (p.credentialBinding !== undefined) first.credentialBinding = p.credentialBinding
cfg.publicR2 = { ...p, sites: [first, { id, suffix, controlKey, enrollment: { epoch, generation: p.enrollment.generation, mask: p.enrollment.mask, high: 0, highestN: 0 } }] }
writeFileSync(next, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 })
writeFileSync(out, JSON.stringify({
  id, suffix, clientId: `r2lab_${suffix}`, password, controlKey, stateEpoch: epoch,
  hostName: p.hostName, caSha256: p.caSha256, ca_pem: readFileSync(p.deviceCaFile, 'utf8'),
  mqtt: cfg.mqtt, web: [cfg.web.host, cfg.web.port], db: cfg.db, authorityFile: p.authorityFile, rights,
}, null, 1), { mode: 0o600 })
console.log(`written ${next}; devices=${cfg.devices.length}; rights=${rights.join(',')}; photoService=${p.photoService ? 'on' : 'off'}`)

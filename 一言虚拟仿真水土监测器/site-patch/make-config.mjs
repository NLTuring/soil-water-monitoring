// 生成本机“类生产”验证用的 R2 配置（单站点或双站点），并把测试凭据打印到标准输出。
// 只用于本机验证；不触碰线上任何文件。用法：node make-config.mjs two|single [输出路径]
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { hashPassword } from './app/lib/auth.js'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, 'local')
const mode = process.argv[2] === 'single' ? 'single' : 'two'
const out = resolve(process.argv[3] || join(root, 'config', `config-${mode}.json`))
const hostName = 'r2lab.yiyansim.cn'
const pki = join(root, 'pki')
const sha = data => createHash('sha256').update(data).digest('hex')
const alnum = n => { let s = ''; while (s.length < n) s += randomBytes(n).toString('base64url').replace(/[^A-Za-z0-9]/g, ''); return s.slice(0, n) }
const rights = ['view', 'control', 'configure']

const mk = suffix => ({ suffix, id: `ws_dev_${suffix}`, controlKey: randomBytes(32).toString('hex'), epoch: randomBytes(16).toString('hex'), password: alnum(32) })
const a = mk('r2test01'), b = mk('yiyansim01')
const enrollment = s => ({ epoch: s.epoch, generation: 7, mask: 3, high: 0, highestN: 0 })
const device = s => ({ id: s.id, username: s.id, clientId: `r2lab_${s.suffix}`, passwordHash: hashPassword(s.password), up: `r2lab/${s.suffix}/up`, down: `r2lab/${s.suffix}/down`, g2: true, name: s.suffix === 'yiyansim01' ? '一言仿真站' : `R2 控制站 ${s.suffix}`, region: s.suffix === 'yiyansim01' ? '仿真' : 'R2隔离测试' })
const sites = mode === 'two' ? [a, b] : [a]
const webPassword = alnum(32)

const config = {
  mqtt: { host: '0.0.0.0', port: 8883 },
  web: {
    host: '127.0.0.1', port: 13381, unifiedUi: true,
    simulationDb: join(root, 'sim-data', 'simulation.sqlite'),
    users: [{ username: 'operator', passwordHash: hashPassword(webPassword), role: 'simulator', r2: Object.fromEntries(sites.map(s => [s.id, [...rights]])) }],
  },
  db: join(root, 'r2-public-data', 'r2-public.sqlite'),
  publicR2: {
    mode: 'fresh-site', offlineOnly: false, id: a.id, suffix: a.suffix, hostName,
    serverCertFile: join(pki, 'server.crt'), serverKeyFile: join(pki, 'server.key'), deviceCaFile: join(pki, 'ca.crt'),
    authorityFile: join(root, 'r2-authority-data', 'authority.json'),
    controlKey: a.controlKey, photoService: null, enrollment: enrollment(a),
    caSha256: sha(readFileSync(join(pki, 'ca.crt'))),
    ...(mode === 'two' ? { sites: sites.map(s => ({ id: s.id, suffix: s.suffix, controlKey: s.controlKey, enrollment: enrollment(s) })) } : {}),
  },
  observers: [],
  devices: sites.map(device),
}
mkdirSync(dirname(out), { recursive: true })
writeFileSync(out, JSON.stringify(config, null, 2) + '\n')
console.log(JSON.stringify({
  config: out, hostName, mqtt: 'mqtts://127.0.0.1:8883', web: 'http://127.0.0.1:13381', web_user: 'operator', web_password: webPassword,
  ca: join(pki, 'ca.crt'),
  sites: sites.map(s => ({ id: s.id, suffix: s.suffix, clientId: `r2lab_${s.suffix}`, password: s.password, controlKey: s.controlKey, stateEpoch: s.epoch, up: `r2lab/${s.suffix}/up`, down: `r2lab/${s.suffix}/down`, ack: `r2lab/${s.suffix}/ack` })),
}, null, 1))

// 自动重连的 SSH 隧道：127.0.0.1:15381 → 线上 43.142.52.47:13381（监测网站）。
// 只做端口转发，不执行任何远程命令；网络抖动断开后 5 秒自动重连。
// 用法：node tools/tunnel.mjs
import { spawn } from 'node:child_process'
import { join } from 'node:path'

const key = join(process.env.USERPROFILE || '', '.ssh', 'ws_monitor_ed25519')
const args = [
  '-N',
  '-o', 'ExitOnForwardFailure=yes',
  '-o', 'StrictHostKeyChecking=yes',
  '-o', 'IdentitiesOnly=yes',
  '-o', 'ServerAliveInterval=15',
  '-o', 'ServerAliveCountMax=4',
  '-o', 'TCPKeepAlive=yes',
  '-o', 'ConnectTimeout=15',
  '-i', key,
  '-L', '127.0.0.1:15381:127.0.0.1:13381',
  'wsmon@43.142.52.47',
]
let stopping = false

function start () {
  const now = () => new Date().toLocaleTimeString('zh-CN', { hour12: false })
  console.log(`[${now()}] 正在连接监测网站隧道 http://127.0.0.1:15381/ …`)
  const child = spawn('ssh', args, { stdio: 'inherit' })
  child.on('error', e => console.log(`[${now()}] 无法启动 ssh：${e.message}`))
  child.on('exit', code => {
    if (stopping) return
    console.log(`[${now()}] 隧道断开（退出码 ${code}），5 秒后自动重连`)
    setTimeout(start, 5000)
  })
  process.once('SIGINT', () => { stopping = true; child.kill('SIGINT') })
  process.once('SIGTERM', () => { stopping = true; child.kill('SIGTERM') })
}

start()

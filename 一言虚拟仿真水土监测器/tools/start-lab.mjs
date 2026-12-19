// 启动项目自带的回环实验站（云端服务器/ws-monitor/tools/r2-lab.mjs），并把它打印的凭据写入 config/lab.json。
// 只读调用项目内工具，不修改 ws-monitor；实验站使用系统临时目录，Ctrl+C 时自动清理。
// 用法：node tools/start-lab.mjs
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const LAB = path.join(path.dirname(ROOT), '云端服务器', 'ws-monitor', 'tools', 'r2-lab.mjs')
if (!fs.existsSync(LAB)) {
  console.error('未找到实验站脚本：' + LAB)
  process.exit(1)
}
console.log('正在启动本机回环实验站（虚构站 ws_dev_demo，不连接生产）…')
const child = spawn(process.execPath, [LAB], { stdio: ['inherit', 'pipe', 'inherit'] })
let buf = ''
child.stdout.on('data', d => {
  const text = d.toString()
  process.stdout.write(text)
  buf += text
  try {
    const info = JSON.parse(buf)
    if (info && info.mqtt) {
      fs.mkdirSync(path.join(ROOT, 'config'), { recursive: true })
      fs.writeFileSync(path.join(ROOT, 'config', 'lab.json'), JSON.stringify(info, null, 2) + '\n')
      console.log('\n已写入 config/lab.json。仿真器启动时会自动采用；也可在界面“通信”页点“载入实验站配置”。')
      console.log('实验站网页：' + info.page + '  （账号 ' + info.web_user + '）')
      console.log('保持本窗口开启；Ctrl+C 结束实验站并清理临时库。\n')
      buf = ''
    }
  } catch { /* JSON 尚未收全 */ }
})
child.on('exit', code => process.exit(code ?? 0))
process.on('SIGINT', () => child.kill('SIGINT'))
process.on('SIGTERM', () => child.kill('SIGTERM'))

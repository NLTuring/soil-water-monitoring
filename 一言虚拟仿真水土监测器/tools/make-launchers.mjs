// 生成三个纯 ASCII、CRLF 换行的启动脚本（cmd 按 OEM 代码页解析，含中文会吞掉换行）。
import { writeFileSync } from 'node:fs'

const files = {
  '启动仿真器.cmd': [
    '@echo off',
    'chcp 65001 >nul',
    'cd /d "%~dp0"',
    'title Yiyan Virtual Soil Monitor - local lab',
    'node src/server.js %*',
    'pause',
  ],
  '启动仿真器（连接线上站）.cmd': [
    '@echo off',
    'chcp 65001 >nul',
    'cd /d "%~dp0"',
    'title Yiyan Virtual Soil Monitor - production site',
    'node src/server.js --profile production %*',
    'pause',
  ],
  '启动本地实验站.cmd': [
    '@echo off',
    'chcp 65001 >nul',
    'cd /d "%~dp0"',
    'title Local loopback lab - ws_dev_demo',
    'node tools/start-lab.mjs',
    'pause',
  ],
}
for (const [name, lines] of Object.entries(files)) {
  const text = lines.join('\r\n') + '\r\n'
  if (/[^\x20-\x7e\r\n]/.test(text)) throw new Error('non-ascii in ' + name)
  writeFileSync(name, text, 'latin1')
  console.log('written', name, text.length, 'bytes')
}

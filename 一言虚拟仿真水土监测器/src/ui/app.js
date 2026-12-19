// 界面主程序：SSE 状态/日志、面板渲染、三维视图与屏幕联动、指令下发与轻提示。
import { View3D } from '/view3d.js'
import { LcdRenderer } from '/lcd.js'

const $ = id => document.getElementById(id)
const state = { snap: null, logs: [], paused: false, held: [], filter: 'all', lensBusy: false, lastSeq: -1, hist: { temp: [], water: [], ec: [], ph: [] } }
let view = null
const lcd = new LcdRenderer()
const LAYER_NAMES = { case: '外壳', base: '底板', core: '核心板', screen: '屏幕板', signal: '信号板', camera: '相机', probe: '探针', env: '土体' }
const LOG_TYPES = [['all', '全部'], ['at', 'AT'], ['rs485', 'RS485'], ['mqtt', 'MQTT'], ['batch', '批次'], ['photo', '照片'], ['camera', '相机'], ['gnss', 'GNSS'], ['control', '控制'], ['net', '网络'], ['tf', '存储卡'], ['sys', '系统']]
const SPARKS = [['spTemp', 'temp', '#e8862e'], ['spWater', 'water', '#4c9a45'], ['spEc', 'ec', '#e8862e'], ['spPh', 'ph', '#4c9a45']]

// ---------------- 轻提示 ----------------
function toast (text, kind = 'ok', ms = 2600) {
  const box = $('toasts')
  if (!box) return
  const el = document.createElement('div')
  el.className = 'toast ' + kind
  el.textContent = text
  box.appendChild(el)
  while (box.childElementCount > 4) box.firstElementChild.remove()
  setTimeout(() => { el.classList.add('out'); setTimeout(() => el.remove(), 220) }, ms)
}

const FEEDBACK = {
  power_on: () => '已上电，设备开始自检与联网',
  power_cut: () => '已断电：RAM 队列丢失，时钟回到未校时',
  mcu_reset: () => '已复位 MCU（Air780EG 保持当前会话）',
  time_scale: r => `时间倍率 ${r.time_scale}×`,
  scenario: (r, a) => (r.ok ? `场景：${state.snap?.faults.scenarios[a.name]?.label || a.name}` : '未知场景'),
  fault: (r, a) => `故障注入：${a.target} → ${typeof a.value === 'boolean' ? (a.value ? '开' : '关') : a.value}`,
  set_config: r => (r.ok ? `配置已保存 v${r.version}` : `配置未保存：${r.error}`),
  set_daily: r => (r.ok ? '定时拍照已保存' : `未保存：${r.error}`),
  set_clock: () => '时钟已设置',
  drop_link: () => '已触发受控掉线，模组按退避重连',
  modem_reconnect: () => '模组重连中',
  link: () => '链路配置已应用，正在重连',
  photo_unblock: r => `已换一组编号（组号 ${r.group_seq}）并恢复上传`,
  camera_pad: () => '照片补齐长度已更新',
  camera_pref: () => '相机取景来源已更新',
  sim: () => '仿真设置已更新',
  env: () => '环境已更新',
  env_config: () => '环境参数已更新',
}
const REQUEST_TEXT = { photo1: '已请求单拍', photo4: '已请求四拍', locate: '已请求定位', upload: '已封批并开始上传' }
const REQUEST_FAIL = { NO_TF: '无存储卡，无法拍照', QUEUE_FULL: '任务队列已满', REJECTED: '请求被拒绝（需存储卡已挂载且 RAM 已清空）', BUSY: '设备忙' }

async function cmd (name, args = {}, opts = {}) {
  try {
    const r = await fetch('/api/cmd', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, args }) })
    const j = await r.json()
    if (!opts.silent) {
      if (name === 'request') toast(j.ok ? REQUEST_TEXT[args.what] : (REQUEST_FAIL[j.error] || `请求被拒绝：${j.error}`), j.ok ? 'ok' : 'warn')
      else if (FEEDBACK[name]) toast(FEEDBACK[name](j, args), j && j.ok === false ? 'warn' : 'ok')
    }
    return j
  } catch (e) {
    if (!opts.silent) toast('指令发送失败：' + e.message, 'error')
    return { ok: false, error: e.message }
  }
}

// ---------------- 日志 ----------------
function fmtLog (ev) {
  const d = new Date(ev.at)
  const t = d.toLocaleTimeString('zh-CN', { hour12: false }) + '.' + String(ev.at % 1000).padStart(3, '0')
  const kind = ev.type + (ev.dir ? ' ' + ev.dir : '')
  let text = ev.text ?? ''
  if (ev.type === 'net') text = `${ev.step || ''} ${ev.detail || ''}`.trim()
  if (ev.type === 'mqtt' && ev.topic) text = `[${ev.topic.split('/').pop()}] ${text}`
  if (ev.note) text += '  // ' + ev.note
  return { t, kind, type: ev.type, text, cls: [ev.dir, ev.level].filter(Boolean).join(' ') }
}
function appendLine (item) {
  const box = $('log')
  const el = document.createElement('div')
  el.className = 'ln ' + item.cls
  el.dataset.type = item.type
  el.innerHTML = '<span class="t"></span><span class="k"></span><span class="x"></span>'
  el.children[0].textContent = item.t
  el.children[1].textContent = item.kind
  el.children[2].textContent = item.text
  if (state.filter !== 'all' && item.type !== state.filter) el.classList.add('dimmed')
  box.appendChild(el)
  while (box.childElementCount > 500) box.firstElementChild.remove()
  box.scrollTop = box.scrollHeight
}
function appendLog (ev) {
  const item = fmtLog(ev)
  state.logs.push(item)
  if (state.logs.length > 800) state.logs.splice(0, state.logs.length - 800)
  if (state.paused) { state.held.push(item); return }
  appendLine(item)
}
function applyFilter () {
  for (const el of $('log').children) el.classList.toggle('dimmed', state.filter !== 'all' && el.dataset.type !== state.filter)
}

// ---------------- 小工具 ----------------
function setText (id, text) { const el = $(id); if (el && el.textContent !== text) el.textContent = text }
function setChip (id, text, cls) { const el = $(id); if (!el) return; el.textContent = text; el.className = 'chip ' + (cls || '') }
function kv (id, rows) {
  const el = $(id)
  if (!el) return
  const html = rows.map(([k, v, cls]) => `<tr><td>${k}</td><td class="${cls || ''}">${v ?? '—'}</td></tr>`).join('')
  if (el.dataset.h !== html) { el.dataset.h = html; el.innerHTML = html }
}
function setVal (id, v) { const el = $(id); if (el && document.activeElement !== el && String(el.value) !== String(v ?? '')) el.value = v ?? '' }
function setChk (id, v) { const el = $(id); if (el && document.activeElement !== el) el.checked = Boolean(v) }
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
const fmtAge = ms => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`)
const pad2 = n => String(n).padStart(2, '0')
const hhmmss = utc => new Date((utc + 8 * 3600) * 1000).toISOString().slice(11, 19)

/** 迷你趋势线：最近 24 条有效样本 */
function spark (id, arr, color) {
  const el = $(id)
  if (!el) return
  if (arr.length < 2) { el.innerHTML = ''; return }
  const min = Math.min(...arr), span = Math.max(...arr) - min || 1
  const pts = arr.map((v, i) => [(i / (arr.length - 1)) * 58 + 3, 19 - ((v - min) / span) * 14])
  const last = pts[pts.length - 1]
  const d = pts.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(' ')
  el.innerHTML = `<path d="${d}" fill="none" stroke="${color}" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/><circle cx="${last[0].toFixed(1)}" cy="${last[1].toFixed(1)}" r="2" fill="${color}"/>`
}

// ---------------- 渲染 ----------------
function render (s) {
  state.snap = s
  const cfg = s.state
  const online = s.powered && s.link.connected && s.air.lcd === 'ONLINE'
  // 顶栏
  setText('devId', `${s.device.id} · ${s.device.mode} · ${s.device.host}:${s.device.port}`)
  let statusText = '已断电', statusCls = 'err'
  if (s.powered) {
    if (online) {
      statusText = s.control.enabled ? (s.control.probe_answered ? '在线 · 可远程控制' : '在线 · 等待握手确认') : '在线 · r1 模式'
      statusCls = s.control.enabled && !s.control.probe_answered ? 'warn' : 'ok'
    } else { statusText = `${s.air.lcd === 'OFF' ? '启动中' : s.air.lcd} · 未联网`; statusCls = 'warn' }
  }
  setText('statusText', statusText)
  $('statusMain').className = 'status ' + statusCls
  for (const b of $('timeScaleSeg').children) b.classList.toggle('on', Number(b.dataset.scale) === Number(s.time_scale))
  $('btnPower').textContent = s.powered ? '12 V 断电' : '12 V 上电'
  $('btnPower').className = 'btn ' + (s.powered ? 'danger' : 'primary')

  // 状态胶囊
  setChip('chipPower', s.powered ? `12 V · ${(s.power.mv / 1000).toFixed(2)} V ${s.power.ma} mA` : '已断电', s.powered ? (s.power.valid ? 'ok' : 'warn') : 'err')
  setChip('chipNet', `网络 ${s.air.lcd}`, s.air.lcd === 'ONLINE' ? 'ok' : s.air.powered ? 'warn' : 'err')
  setChip('chipLink', s.link.connected ? `MQTT ↑${s.link.stats.tx} ↓${s.link.stats.rx}` : 'MQTT 未连接', s.link.connected ? 'ok' : 'err')
  setChip('chipUpload', `上传 ${s.upload.hint.replace(/^SEND /, '')} · 队列 ${s.upload.queue}`, s.upload.cap ? 'ok' : 'warn')
  setChip('chipClock', s.clock.source === 'UNSET' ? '时钟未校时' : `时钟 ${s.clock.source} ${s.clock.beijing.time}`, s.clock.source === 'RTC' ? 'ok' : 'warn')
  setChip('chipTf', s.tf.mounted ? `存储卡 ${s.tf.saved} 条 · ${s.tf.photos} 张` : (s.tf.fault === 'no_card' ? '存储卡未插卡' : '存储卡未挂载'), s.tf.mounted ? 'ok' : 'err')
  setChip('chipCtl', s.control.enabled ? `R2 ${s.control.phase === 'active' ? '已握手' : s.control.phase} · 水位 ${s.control.last_command_id}` : 'R2 未启用', !s.control.enabled ? '' : s.control.phase === 'active' ? 'ok' : 'warn')

  // 读数条
  const smp = s.last_sample
  const ok = smp && smp.error === 0
  const f1 = v => (v / 10).toFixed(1)
  setText('stripName', s.device.id)
  setText('stripState', !s.powered ? '已断电' : online ? '在线' : s.air.lcd)
  $('stripState').className = 'pill ' + (!s.powered ? 'err' : online ? '' : 'warn')
  setText('stripTime', smp ? `采样 #${smp.seq} · ${smp.utc ? hhmmss(smp.utc) : '未校时'}` : '尚无样本')
  setText('rTemp', ok ? f1(smp.temp_x10) : '--')
  setText('rWater', ok ? f1(smp.water_x10) : '--')
  setText('rEc', ok ? String(smp.ec) : '--')
  setText('rPh', ok ? f1(smp.ph_x10) : '--')
  for (const id of ['mTemp', 'mWater', 'mEc', 'mPh']) {
    $(id).classList.toggle('bad', Boolean(smp && smp.error !== 0))
    $(id).title = smp && smp.error !== 0 ? `探针：${s.probe.last?.error_cn || '异常'}` : ''
  }
  if (ok && smp.seq !== state.lastSeq) {
    state.lastSeq = smp.seq
    const h = state.hist
    h.temp.push(smp.temp_x10 / 10); h.water.push(smp.water_x10 / 10); h.ec.push(smp.ec); h.ph.push(smp.ph_x10 / 10)
    for (const k of Object.keys(h)) if (h[k].length > 24) h[k].shift()
  }
  for (const [id, key, color] of SPARKS) spark(id, state.hist[key], color)

  kv('kvDevice', [
    ['网络阶段', `${s.air.lcd}${s.air.phase ? ' · ' + s.air.phase : ''}`],
    ['模组', `${s.air.state}（射频 ${s.air.cfun}，注册 ${s.air.cereg}，附着 ${s.air.cgatt}）`],
    ['信号 CSQ', s.air.csq === 99 ? '未知' : `${s.air.csq} / 31`],
    ['SIM', ['未知', 'READY', '无卡', 'PIN/PUK 锁', '其他'][s.air.sim_state] || s.air.sim_state],
    ['会话失败 / 模组重启', `${s.air.session_fails} / ${s.air.resets}`],
    ['开机 / 复位 / 断电', `${s.boot_count} / ${s.reset_count} / ${s.power_cuts}`],
    ['采样', `序号 ${s.sample_seq} · 未封批 ${s.pending} · RAM ${s.ram} · 丢失 ${s.lost}`],
    ['探针', s.probe.last ? (s.probe.last.error === 0 ? '正常' : s.probe.last.error_cn) : '未采样'],
    ['GNSS', `${s.gnss.status_cn}${s.gnss.state === 'SAMPLING' ? ` ${s.gnss.progress}/12` : ''}${s.gnss.last ? ` · ${(s.gnss.last.lat_e6 / 1e6).toFixed(5)}, ${(s.gnss.last.lon_e6 / 1e6).toFixed(5)}` : ''}`],
    ['相机', `${s.camera.status_cn} · 画质档 ${s.camera.quality} · 队列 ${s.camera.queue}`],
    ['存储卡', s.tf.mounted ? `SL${String(s.tf.part).padStart(6, '0')}.BIN ${s.tf.used}/2880 · 照片 ${s.tf.photos} 张` : (s.tf.last_error || '未挂载')],
    ['底板输入', s.power.valid ? `${(s.power.mv / 1000).toFixed(3)} V  ${s.power.ma} mA` : 'INA226 不可用'],
    ['健康', `迟到 ${s.health.late_ms} ms · 漏采 ${s.health.missed} · 写卡 ${s.health.save_ms} ms · 通信间隔 ${s.health.air_gap_ms} ms`],
  ])

  setText('uploadHint', `${s.upload.cap ? '能力已协商' : '能力未协商'} · 完成 ${s.upload.stats.done} · 有效不足 ${s.upload.stats.low} · 缺项 ${s.upload.stats.missing}`)
  const rows = (s.upload.recent || []).map(b => `<tr><td>${b.batch}</td><td>${b.total}</td><td>${b.saved}</td><td>${b.valid}</td><td class="${b.status === 'DONE' ? 'tag-ok' : 'tag-warn'}">${b.status}</td></tr>`).join('')
  const tb = $('tblBatches').querySelector('tbody')
  if (tb.dataset.h !== rows) { tb.dataset.h = rows; tb.innerHTML = rows || '<tr><td colspan="5" class="dim">尚无批次</td></tr>' }

  const c = s.control
  kv('kvControl', [
    ['模式 / 阶段', `${s.device.mode} / ${c.enabled ? c.phase : '未启用'}${c.key_error ? '（' + c.key_error + '）' : ''}`],
    ['握手 / 探测', `${c.stats.handshakes} 次 / ${c.stats.probes} 次`],
    ['帧计数', `S ${c.stats.s} · B ${c.stats.b} · K ${c.stats.k} · Q ${c.stats.q}`],
    ['命令', `收到 ${c.stats.cmd} · 完成 ${c.stats.done} · 失败 ${c.stats.failed} · 忙 ${c.stats.busy}`],
    ['水位 / 当前命令', `${c.last_command_id} / ${c.current ? `#${c.current.id} ${c.current.op}` : '无'}`],
    ['能力 caps', `0x${c.caps.toString(16).padStart(2, '0')}（配置/定位/单拍/四拍${c.caps & 16 ? '/HTTPS' : ''}）`],
    ['照片上传', s.photo_up.enabled ? `完成 ${s.photo_up.stats.complete} · 失败 ${s.photo_up.stats.failed} · 分块 ${s.photo_up.stats.chunks}` : '未启用'],
  ])

  // 相册
  const album = s.camera.album || []
  const ah = album.slice(0, 8).map(p => `<figure>${p.thumb ? `<img loading="lazy" src="/api/photo/thumb?id=${p.id}" alt="照片 ${p.id}">` : '<img alt="无缩略图">'}<figcaption>#${p.id.toString(16).toUpperCase().padStart(8, '0')} 组${p.group} 槽${p.slot} ${Math.round(p.bytes / 1024)}KB</figcaption></figure>`).join('')
  if ($('album').dataset.h !== ah) { $('album').dataset.h = ah; $('album').innerHTML = ah || '<span class="empty">尚无照片</span>' }
  setText('albumHint', album.length ? `共 ${s.tf.photos} 张` : '')
  $('btnUnblock').hidden = !s.camera.upload_blocked

  // 通信面板
  const link = s.device
  setVal('lMode', link.mode); setVal('lUrl', link.mqtt_url); setVal('lDevice', link.id); setVal('lUser', link.username); setVal('lClient', link.client_id)
  kv('kvComm', [
    ['MQTT', `${s.link.connected ? '已连接' : '未连接'} · ${s.link.url}`],
    ['发布 / 接收', `${s.link.stats.tx} / ${s.link.stats.rx} 条 · ${(s.link.stats.bytesTx / 1024).toFixed(1)} KB / ${(s.link.stats.bytesRx / 1024).toFixed(1)} KB`],
    ['连接 / 断开', `${s.link.stats.connects} / ${s.link.stats.disconnects} · 发布失败 ${s.link.stats.pubFails}`],
    ['AT 事务', `${s.air.stats.at} 次 · 失败 ${s.air.stats.atFail} · 会话 ${s.air.stats.sessions}`],
    ['最近错误', s.link.last_error || s.air.stats.last_error || '无'],
    ['S1 上传', `批次 ${s.upload.stats.batches} · 样本 ${s.upload.stats.samples} · 回执 ${s.upload.stats.acks} · 查询 ${s.upload.stats.askTries}`],
    ['pong / 忽略下行', `${s.stats.pongs} / ${s.stats.downIgnored}`],
  ])
  setText('linkNote', s.control.key_error ? `控制密钥问题：${s.control.key_error}` : (s.device.mode === 'r2' ? 'R2 模式：控制帧与照片上传已启用。' : 'r1 模式：只发 S1 样本、GNSS 定位与 pong，不处理 A3 控制帧。'))

  // 屏幕
  lcd.draw(s.screen)
  $('lcd2d').getContext('2d').drawImage(lcd.canvas, 0, 0)
  view?.update(s)
  kv('kvScreen', [
    ['页面', `${s.screen.page}${s.screen.on ? '' : '（已息屏）'}`],
    ['标题', s.screen.title], ['亮度 / 息屏延时', `${s.screen.brightness}% / ${s.screen.dark_s} s`],
    ['提示', s.screen.toast || '—'],
  ])

  // 故障注入取值
  setVal('fProbe', s.probe.fault); setVal('fProbeRate', s.probe.fault_rate); setChk('fProbePower', s.probe.powered)
  setVal('fModem', s.air.fault); setVal('fTf', s.tf.fault); setVal('fPower', s.power.fault); setVal('fGnss', s.gnss.fault); setVal('fCamera', s.camera.fault)

  // 场景面板
  const e = s.env
  setVal('eTemp', e.held.includes('temp') ? e.temperature_c : ''); setVal('eWater', e.held.includes('moisture') ? e.moisture_pct : '')
  setVal('eEc', e.held.includes('ec') ? e.ec_us_cm : ''); setVal('ePh', e.held.includes('ph') ? e.ph : '')
  setVal('eRain', e.rain_mm_h); setChk('eIrrig', e.irrigating); setVal('eSky', e.sky_view); setVal('eSignal', e.signal)
  setText('eSkyText', Number(e.sky_view).toFixed(2)); setText('eSignalText', Number(e.signal).toFixed(2))
  setChk('eMoving', e.speed > 0)
  for (const b of $('scenarios').children) b.classList.toggle('on', b.dataset.name === e.scenario)
  kv('kvEnv', [
    ['场景', `${state.snap.faults.scenarios[e.scenario]?.label || e.scenario} · 已运行 ${fmtAge(e.t * 1000)}`],
    ['气温 / 降雨', `${e.air_temp_c} ℃ · ${e.rain_mm_h} mm/h${e.rain_left_s ? `（剩 ${e.rain_left_s} s）` : ''}`],
    ['土壤真值', `${e.temperature_c} ℃ · ${e.moisture_pct} % · ${e.ec_us_cm} µS/cm · pH ${e.ph}`],
    ['位置', `${e.lat}, ${e.lon} · 速度 ${e.speed} m/s`],
    ['信号 / 天空', `${e.signal} / ${e.sky_view}`],
  ])

  // 设置面板
  setVal('cSample', cfg.sample_s); setVal('cUpload', cfg.upload_min); setVal('cDark', cfg.dark_s); setVal('cBright', cfg.brightness)
  setVal('cTimes', cfg.minute.slice(0, cfg.count).map(m => `${pad2(Math.floor(m / 60))}:${pad2(m % 60)}`).join(','))
  kv('kvTf', [
    ['目录', 'data/tf/（W2LOG / W2ACK / W3STATE / W3PHOTO）'],
    ['样本 / 照片', `${s.tf.total} 条 / ${s.tf.photos} 张`],
    ['占用', `${(s.tf.bytes / 1024).toFixed(1)} KB · 错误 ${s.tf.errors}`],
    ['配置版本', `v${cfg.version}`],
  ])
}

// ---------------- 初始化 ----------------
async function init () {
  const manifest = await (await fetch('/api/manifest')).json()
  view = new View3D($('view3d'), manifest, lcd.canvas, p => {
    if (p.type === 'key') cmd('key', { k: p.k }, { silent: true })
    else cmd('touch', { x: p.x, y: p.y }, { silent: true })
  })
  await view.load()
  // 预热镜头取景渲染器（编译着色器），避免首次拍照时等待
  setTimeout(() => { if (document.visibilityState === 'visible') view.warmLens() }, 4000)
  // 图层开关
  const groups = [...new Set(manifest.parts.map(p => p.group))]
  $('layers').innerHTML = groups.map(g => `<label class="inline"><input type="checkbox" data-layer="${g}" checked> ${LAYER_NAMES[g] || g}</label>`).join('')
  for (const el of $('layers').querySelectorAll('input')) el.onchange = () => view.setLayer(el.dataset.layer, el.checked)
  const viewButtons = [...document.querySelectorAll('[data-view]')]
  const setView = name => { view.setView(name); for (const b of viewButtons) b.classList.toggle('on', b.dataset.view === name) }
  for (const b of viewButtons) b.onclick = () => setView(b.dataset.view)
  setView('iso')
  $('btnExplode').onclick = () => { const on = !view.explodeTarget; view.setExplode(on); $('btnExplode').textContent = on ? '合拢分层' : '分层展开'; $('btnExplode').classList.toggle('on', on) }
  $('lidAlpha').oninput = e => { view.setLidOpacity(e.target.value / 100); $('lidAlphaText').textContent = e.target.value + '%' }
  $('chkLabels').onchange = e => view.setLabels(e.target.checked)
  $('btnLens').onclick = () => sendLensFrame(true).then(ok => toast(ok ? '已回传一帧镜头取景' : '镜头取景失败', ok ? 'ok' : 'warn'))
  // 导航
  for (const b of document.querySelectorAll('#tabs button')) b.onclick = () => {
    for (const x of document.querySelectorAll('#tabs button')) x.classList.toggle('on', x === b)
    for (const p of document.querySelectorAll('.panel')) p.classList.toggle('on', p.dataset.panel === b.dataset.tab)
  }
  // 顶栏
  $('btnPower').onclick = () => cmd(state.snap?.powered ? 'power_cut' : 'power_on')
  $('btnReset').onclick = () => cmd('mcu_reset')
  for (const b of $('timeScaleSeg').children) b.onclick = () => cmd('time_scale', { value: Number(b.dataset.scale) })
  // 快捷操作
  const quick = { upload: ['request', { what: 'upload' }], locate: ['request', { what: 'locate' }], photo1: ['request', { what: 'photo1' }], photo4: ['request', { what: 'photo4' }], drop: ['drop_link'], reconnect: ['modem_reconnect'], unblock: ['photo_unblock'] }
  for (const b of document.querySelectorAll('[data-cmd]')) b.onclick = () => cmd(...quick[b.dataset.cmd])
  // 屏幕面板
  const lcd2d = $('lcd2d')
  lcd2d.onclick = e => { const r = lcd2d.getBoundingClientRect(); cmd('touch', { x: Math.floor((e.clientX - r.left) / r.width * 240), y: Math.floor((e.clientY - r.top) / r.height * 320) }, { silent: true }) }
  for (const b of document.querySelectorAll('[data-key]')) b.onclick = () => cmd('key', b.dataset.key === 'K3L' ? { k: 'K3', long: true } : { k: b.dataset.key }, { silent: true })
  // 键盘 1/2/3 = K1/K2/K3（焦点不在输入框时）
  document.addEventListener('keydown', e => {
    if (e.ctrlKey || e.metaKey || e.altKey || /INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName || '')) return
    const k = { 1: 'K1', 2: 'K2', 3: 'K3' }[e.key]
    if (k) { cmd('key', { k }, { silent: true }); e.preventDefault() }
  })
  // 日志
  $('logFilters').innerHTML = LOG_TYPES.map(([k, n]) => `<button data-f="${k}" class="${k === 'all' ? 'on' : ''}">${n}</button>`).join('')
  for (const b of $('logFilters').children) b.onclick = () => { state.filter = b.dataset.f; for (const x of $('logFilters').children) x.classList.toggle('on', x === b); applyFilter() }
  $('logPause').onchange = e => {
    state.paused = e.target.checked
    if (!state.paused) for (const item of state.held.splice(0)) appendLine(item)
  }
  $('logTall').onclick = e => { const tall = $('left').classList.toggle('log-tall'); e.currentTarget.textContent = tall ? '收矮' : '加高' }
  $('logClear').onclick = () => { $('log').innerHTML = ''; state.logs = []; state.held = [] }
  // 链路
  const linkPatch = () => ({
    mode: $('lMode').value, mqttUrl: $('lUrl').value.trim(), deviceId: $('lDevice').value.trim(), username: $('lUser').value.trim(),
    clientId: $('lClient').value.trim(), password: $('lPass').value, controlKeyHex: $('lKey').value.trim(),
    photo: { url: $('lPhoto').value.trim(), token: $('lToken').value, auth: $('lPhotoAuth').value }, publishIntervalMs: Number($('lInterval').value) || 700,
  })
  const applyLink = async persist => {
    try {
      const r = await fetch('/api/link', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ patch: linkPatch(), persist }) })
      const j = await r.json()
      if (j.ok) { $('lPass').value = ''; $('lToken').value = ''; toast(persist ? '已保存到 config/local.json 并重连' : '已应用并重连') } else toast('链路配置未生效', 'warn')
    } catch (e) { toast('链路配置失败：' + e.message, 'error') }
  }
  $('btnLinkApply').onclick = () => applyLink(false)
  $('btnLinkSave').onclick = () => applyLink(true)
  $('btnLinkLab').onclick = async () => {
    const lab = await (await fetch('/api/lab')).json()
    if (!lab) { toast('未找到 config/lab.json：请先运行 启动本地实验站.cmd', 'warn'); return }
    $('lMode').value = 'r2'; $('lUrl').value = lab.mqtt; $('lDevice').value = lab.device; $('lUser').value = lab.username; $('lClient').value = lab.clientId
    $('lPass').value = lab.password; $('lPhoto').value = lab.photo; $('lToken').value = lab.photo_token; $('lPhotoAuth').value = 'bearer'
    if (lab.device === 'ws_dev_demo') $('lKey').value = '000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f'
    $('linkNote').textContent = '已载入实验站配置，点“应用并重连”生效。网页：' + lab.page
    toast('已载入实验站配置')
  }
  // 故障注入表单（等首帧状态到后再建）
  const sel = (id, label, map) => `<label>${label}<select id="${id}">${Object.entries(map).map(([k, v]) => `<option value="${k}">${v}</option>`).join('')}</select></label>`
  const wait = setInterval(() => {
    if (!state.snap) return
    clearInterval(wait)
    const f = state.snap.faults
    $('faultForm').innerHTML = sel('fProbe', '探针（RS485）', f.probe) + sel('fModem', 'Air780EG 模组', f.modem) + sel('fTf', '存储卡', f.tf) +
      sel('fPower', '底板电源', f.power) + sel('fGnss', 'GNSS', f.gnss) + sel('fCamera', '相机', f.camera) +
      '<label>探针随机故障率（0–1）<input id="fProbeRate" type="number" min="0" max="1" step="0.01"></label>' +
      '<label>探针隔离 12 V 供电<input id="fProbePower" type="checkbox"></label>'
    const bind = (id, target) => { $(id).onchange = e => cmd('fault', { target, value: e.target.type === 'checkbox' ? e.target.checked : e.target.value }) }
    bind('fProbe', 'probe'); bind('fModem', 'modem'); bind('fTf', 'tf'); bind('fPower', 'power'); bind('fGnss', 'gnss'); bind('fCamera', 'camera')
    bind('fProbeRate', 'probe_rate'); bind('fProbePower', 'probe_power')
    $('btnFaultClear').onclick = () => {
      for (const [t, v] of [['probe', 'none'], ['modem', 'none'], ['tf', 'none'], ['power', 'none'], ['gnss', 'none'], ['camera', 'none']]) cmd('fault', { target: t, value: v }, { silent: true })
      cmd('fault', { target: 'probe_rate', value: 0 }, { silent: true }); cmd('fault', { target: 'probe_power', value: true }, { silent: true })
      toast('已全部恢复正常')
    }
    $('scenarios').innerHTML = Object.entries(f.scenarios).map(([k, v]) => `<button class="btn small" data-name="${k}" title="${esc(v.desc)}">${v.label}</button>`).join('')
    for (const b of $('scenarios').children) b.onclick = () => cmd('scenario', { name: b.dataset.name })
  }, 200)
  // 场景输入
  const hold = (id, key) => { $(id).onchange = e => cmd('env', { key, value: e.target.value === '' ? null : Number(e.target.value) }) }
  hold('eTemp', 'temp'); hold('eWater', 'moisture'); hold('eEc', 'ec'); hold('ePh', 'ph')
  $('eRain').onchange = e => cmd('env_config', { patch: { rain: Number(e.target.value) || 0, rainMinutes: e.target.value > 0 ? 999999 : 0 } })
  $('eIrrig').onchange = e => cmd('env_config', { patch: { irrigateMinutes: e.target.checked ? 999999 : 0 } })
  $('eSky').oninput = e => cmd('env_config', { patch: { skyView: Number(e.target.value) } }, { silent: true })
  $('eSignal').oninput = e => cmd('env_config', { patch: { signal: Number(e.target.value) } }, { silent: true })
  $('eMoving').onchange = e => cmd('env_config', { patch: { moving: e.target.checked } })
  $('eSpeed').onchange = e => cmd('env_config', { patch: { speed: Number(e.target.value) || 1 } })
  $('btnEnvReset').onclick = () => { cmd('env', { reset: true }, { silent: true }); cmd('env_config', { patch: { rain: 0, rainMinutes: 0, irrigateMinutes: 0, skyView: 1, signal: 0.9, moving: false, baseTemp: 24, targetMoisture: null, evapK: 1, basePh: 6.8, baseEc: 420 } }, { silent: true }); cmd('scenario', { name: 'sunny' }); toast('已解除锁定并恢复默认') }
  // 设置
  $('btnCfgSave').onclick = () => {
    const times = $('cTimes').value.split(',').map(t => t.trim()).filter(Boolean).map(t => { const m = /^(\d{1,2}):(\d{2})$/.exec(t); return m ? Number(m[1]) * 60 + Number(m[2]) : null }).filter(v => v !== null).sort((a, b) => a - b)
    cmd('set_config', { patch: { sample_s: Number($('cSample').value), upload_min: Number($('cUpload').value), dark_s: Number($('cDark').value), brightness: Number($('cBright').value), minute: [...times, 0, 0, 0, 0].slice(0, 4), count: Math.min(4, times.length) } })
  }
  $('btnClockNow').onclick = () => cmd('set_clock', { utc: 'now' })
  $('btnClockUnset').onclick = () => cmd('set_clock', { utc: 0, source: 'UNSET' })
  $('sPad').onchange = e => cmd('camera_pad', { value: Number(e.target.value) || 0 })
  $('sCamPref').onchange = e => cmd('camera_pref', { prefer: e.target.value === '1' })
  // 配置里的敏感字段
  const cfg = await (await fetch('/api/config')).json()
  $('lPass').placeholder = cfg.link.password ? '已配置（留空保持）' : '实验站打印的密码'
  $('lKey').value = cfg.link.controlKeyHex || ''
  $('lPhoto').value = cfg.link.photo?.url || ''
  $('lToken').placeholder = cfg.link.photo?.token ? '已配置（留空保持）' : '实验站打印的令牌'
  $('lPhotoAuth').value = cfg.link.photo?.auth || 'bearer'
  $('lInterval').value = cfg.link.publishIntervalMs || 700
  $('sPad').value = 110204
  setChk('sAutoClock', cfg.sim?.autoSetClock !== false)
  $('sAutoClock').onchange = e => cmd('sim', { patch: { autoSetClock: e.target.checked } })
  setChk('sAlwaysOn', cfg.sim?.screenAlwaysOn !== false)
  $('sAlwaysOn').onchange = e => { cmd('sim', { patch: { screenAlwaysOn: e.target.checked } }); if (e.target.checked) cmd('lcd', { on: true }, { silent: true }) }

  // 事件流
  const es = new EventSource('/api/events?replay=150')
  es.addEventListener('state', e => render(JSON.parse(e.data)))
  es.addEventListener('log', e => { const ev = JSON.parse(e.data); appendLog(ev); if (ev.want_frame) sendLensFrame(true) })
  es.onerror = () => { setText('statusText', '与仿真器服务断开'); $('statusMain').className = 'status err' }
}

async function sendLensFrame (force) {
  if (!view || state.lensBusy || !state.snap?.powered) return false
  if (!force && !$('chkLens').checked) return false
  if (!force && document.visibilityState !== 'visible') return false
  state.lensBusy = true
  try {
    const s = state.snap
    const stamp = s.clock.beijing ? `${s.clock.beijing.date} ${s.clock.beijing.time}` : 'TIME UNSET'
    const values = `T ${s.env.temperature_c}C  M ${s.env.moisture_pct}%  EC ${s.env.ec_us_cm}  PH ${s.env.ph}`
    const blob = await view.renderLensFrame({ stamp, values })
    const r = await fetch('/api/camera/frame', { method: 'POST', body: blob })
    return r.ok
  } catch (e) { console.warn('镜头取景失败', e); return false } finally { state.lensBusy = false }
}

window.__sim = { state, get view () { return view }, lcd }

init().catch(e => { console.error(e); document.body.insertAdjacentHTML('beforeend', `<pre style="position:fixed;left:10px;bottom:10px;color:#c8483c">界面初始化失败：${esc(e.message)}</pre>`) })

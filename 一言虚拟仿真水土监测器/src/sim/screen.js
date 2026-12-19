// 2.0 寸屏幕（ST7789V2，240×320 竖屏）中文界面仿真：12 行 × 26 px，17 个页面。
// 依据：StationA3/Src/a3_ui.c（页面枚举、行布局、触摸分区、K1/K2/K3 语义、提示串）与 a3_ui_zh.h（中文文案）。
// 触摸与按键由界面回传；这里只维护页面状态并产出 12 行文本 + 按钮矩形，前端负责绘制。
const ROWS = 12
const STEPS_NUMBER = [1, 5, 10, 60, 300]
const STEPS_JUMP = [1, 10, 100, 1000, 2880, 10000, 100000, 1000000]
const PARAMS = {
  sample_s: { name: '采样间隔', unit: '秒', min: 10, max: 3600, steps: [1, 5, 10, 60, 300] },
  upload_min: { name: '上传间隔', unit: '分钟', min: 1, max: 120, steps: [1, 5, 10] },
  dark_s: { name: '息屏延时', unit: '秒', min: 15, max: 3600, steps: [1, 5, 10, 60, 300] },
  brightness: { name: '屏幕亮度', unit: '%', min: 5, max: 100, steps: [1, 5, 10] },
}
const pad = (n, w = 2) => String(n).padStart(w, '0')
const fmt1 = v => (v / 10).toFixed(1)
const hhmm = m => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`

export class Screen {
  constructor (dev) {
    this.dev = dev
    this.on = true
    this.pageId = 'HOME'
    this.stack = []
    this.focus = 0
    this.toastText = ''
    this.toastUntil = 0
    this.lastInput = 0
    this.edit = null
    this.hist = { index: 0, step: 1, record: null, mode: 'record' }
    this.albumIndex = 0
    this.rows = new Array(ROWS).fill('')
    this.buttons = []
    this.title = ''
    this.dirty = true
    this.lastDraw = 0
    this.albumThumb = null
    this.fieldIndex = -1
  }

  get page () { return this.pageId }
  toast (text, ms = 2500) { this.toastText = text; this.toastUntil = this.dev.sched.now + ms; this.dirty = true }
  go (id, { push = true, edit = null } = {}) {
    if (push && this.pageId !== id) this.stack.push(this.pageId)
    this.pageId = id
    this.focus = 0
    if (edit !== null) this.edit = edit
    this.dirty = true
  }
  home () { this.stack = []; this.pageId = 'HOME'; this.focus = 0; this.edit = null; this.dirty = true }
  back () {
    if (this.pageId === 'HOME') { this.setOn(false); return }
    this.pageId = this.stack.length ? this.stack.pop() : 'HOME'
    this.focus = 0
    this.edit = null
    this.dirty = true
  }
  setOn (on) { this.on = on; this.dirty = true; this.lastInput = this.dev.sched.now }
  wake () { if (!this.on) { this.setOn(true); return false } return true }

  /** 按键：K1 返回/主页息屏；K2 下一项；K3 确认（长按 0.8 s 返回） */
  key (k, long = false) {
    const s = this.dev.sched
    this.lastInput = s.now
    if (!this.wake()) return
    if (k === 'K1') return this.back()
    if (k === 'K3' && long) return this.back()
    if (k === 'K2' && this.pageId === 'HOME') return this.go('MENU')      // 主页按 K2 进菜单
    this.refresh()
    if (!this.buttons.length) return
    if (k === 'K2') { this.focus = (this.focus + 1) % this.buttons.length; this.dirty = true; return }
    if (k === 'K3') this.activate(this.buttons[this.focus % this.buttons.length])
  }

  /** 触摸：x 0..239，y 0..319。标题栏返回；按钮区触发；主页按区域跳转 */
  touch (x, y) {
    this.lastInput = this.dev.sched.now
    if (!this.wake()) return
    if (y < 26) { if (this.pageId !== 'HOME') this.back(); return }
    if (y >= 286) return
    this.refresh()
    const hit = this.buttons.find(b => y >= b.row * 26 && y < (b.row + b.span) * 26)
    if (hit) { this.focus = this.buttons.indexOf(hit); this.activate(hit); return }
    if (this.pageId === 'HOME') {
      if (y < 78) this.go('SETTINGS')
      else if (y < 260) this.go('DATA_LOG')
      else this.go('POWER')
    }
  }

  activate (b) {
    if (!b || typeof b.run !== 'function') return
    try { b.run() } catch (e) { this.toast('系统忙 请重试'); this.dev.emit('ui', { text: `界面动作异常：${e.message}`, level: 'error' }) }
    this.dirty = true
  }

  /** 每 500 ms 或有变化时重绘（由主循环调用） */
  refresh () {
    const dev = this.dev, s = dev.sched
    if (!this.on) return
    if (!this.dirty && s.now - this.lastDraw < 500) return
    this.lastDraw = s.now
    this.dirty = false
    if (this.toastText && s.now > this.toastUntil) this.toastText = ''
    // 仿真便利：sim.screenAlwaysOn 为真时屏幕不自动熄灭（真实设备按 dark_s 息屏）
    if (!dev.cfg.sim?.screenAlwaysOn && s.now - this.lastInput > dev.state.dark_s * 1000 && this.pageId === 'HOME') { this.setOn(false); return }
    const build = this[`page_${this.pageId}`] || this.page_HOME
    const out = build.call(this) || {}
    this.title = out.title || ''
    const rows = new Array(ROWS).fill('')
    for (const [k, v] of Object.entries(out.rows || {})) rows[Number(k)] = v == null ? '' : String(v)
    this.buttons = (out.buttons || []).map((b, i) => ({ row: b.row, span: b.span || 2, label: b.label, focus: i === this.focus, run: b.run }))
    this.rows = rows
    this.albumThumb = out.albumThumb ?? null
    this.fieldIndex = out.fieldIndex ?? -1
  }

  // ---------------- 页面 ----------------
  page_HOME () {
    const d = this.dev, c = d.state
    const smp = d.lastSample
    const bj = d.clock.beijing()
    const probe = smp ? (smp.error === 0 ? '正常' : smp.error === 'range' ? '超量程' : (d.probeErrorCn(smp.error) || '异常')) : '未采样'
    const up = d.upload
    const net = d.air.lcdState()
    const rows = {
      1: d.clock.source === 'UNSET' ? '时间未设置' : `${bj.date} ${bj.time}`,
      2: `${d.clock.source === 'RTC' ? 'RTC' : d.clock.source === 'SOFT' ? 'SOFT' : 'UNSET'} ${c.sample_s}秒 / ${c.upload_min}分`,
      3: `RS485 ${probe}`,
      4: `序号 ${smp ? smp.seq : 0}`,
      5: smp ? `温度 ${smp.error === 0 ? fmt1(smp.temp_x10) : '--'}℃ 含水 ${smp.error === 0 ? fmt1(smp.water_x10) : '--'}%` : '温度 -- 含水 --',
      6: smp ? `电导 ${smp.error === 0 ? smp.ec : '--'} 酸碱 ${smp.error === 0 ? fmt1(smp.ph_x10) : '--'}` : '电导 -- 酸碱 --',
      7: d.tf.mounted ? `存储卡 已存 ${d.tf.stats.saved}` : '存储卡 未挂载',
      8: `缓存 ${d.ramQueue.length} 丢失 ${d.lost}`,
      9: d.prevRecord ? `上轮 序号${d.prevRecord.seq} ${d.prevRecord.ok ? '正常' : '异常'}` : '上轮 无记录',
      10: `网络 ${net} 队列${up.queue} 已发${up.sent}`,
    }
    let hint = up.hint()
    return { title: '水土监测 1息屏 菜单', rows: { ...rows, 11: hint }, buttons: [] }
  }

  page_MENU () {
    const b = (row, label, to) => ({ row, label, run: () => this.go(to) })
    return { title: '监测站菜单', rows: {}, buttons: [b(1, '历史记录', 'DATA_LOG'), b(3, '相机', 'PHOTO'), b(5, '卫星定位', 'POSITION'), b(7, '电源与同步', 'POWER'), b(9, '设置', 'SETTINGS')] }
  }

  _historyRecord () {
    const d = this.dev
    if (!d.tf.mounted) { this.toast('请插入存储卡'); return null }
    this.hist.record = d.readHistory(this.hist.index)
    return this.hist.record
  }

  page_DATA_LOG () {
    const d = this.dev
    const r = this.hist.record || this._historyRecord()
    const rows = {}
    if (!r) { rows[1] = d.tf.mounted ? '暂无记录' : '无存储卡记录' } else {
      const bj = d.clock.beijing(r.utc)
      rows[1] = r.utc ? `${bj.date} ${bj.time}` : `未校时 ${r.uptime_ms} 毫秒`
      rows[2] = `开机号 ${r.boot} 序号 ${r.seq}`
      rows[3] = r.error === 0 ? `温度 ${fmt1(r.temp_x10)}℃ 含水 ${fmt1(r.water_x10)}%` : `探针 ${d.probeErrorCn(r.error) || '异常'}`
      rows[4] = r.error === 0 ? `电导 ${r.ec} 酸碱 ${fmt1(r.ph_x10)}` : ''
    }
    const step = this.hist.step
    return {
      title: '历史记录', rows,
      buttons: [
        { row: 6, label: `跳步长 ${step}`, run: () => { const i = STEPS_JUMP.indexOf(step); this.hist.step = STEPS_JUMP[(i + 1) % STEPS_JUMP.length]; this.dirty = true } },
        { row: 8, label: '更早', run: () => { this.hist.index += step; if (!this._historyRecord()) { this.hist.index = Math.max(0, this.hist.index - step); this.toast('已到历史边界') } this.dirty = true } },
        { row: 9, span: 1, label: '更新 / 更晚', run: () => { this.hist.index = Math.max(0, this.hist.index - step); this._historyRecord(); this.dirty = true } },
        { row: 10, span: 1, label: '查找记录', run: () => this.go('FIND') },
      ],
    }
  }

  page_FIND () {
    return {
      title: '查找历史', rows: {},
      buttons: [
        { row: 1, label: '按记录号', run: () => this.go('RECORD_EDIT', { edit: { kind: 'record', n: 0, step: 1 } }) },
        { row: 3, label: '按日期时间', run: () => { const bj = this.dev.clock.beijing(); this.go('LIMIT_EDIT', { edit: { kind: 'limit', y: bj.y, mo: bj.mo, d: bj.d, h: bj.h, mi: bj.mi, s: bj.s, field: 0 } }) } },
        { row: 5, label: '最新一条', run: () => { this.hist.index = 0; this._historyRecord(); this.go('DATA_LOG') } },
      ],
    }
  }

  page_RECORD_EDIT () {
    const e = this.edit || { kind: 'record', n: 0, step: 1 }
    const total = this.dev.tf.totalSamples()
    const move = dir => { e.n = Math.max(0, Math.min(Math.max(0, total - 1), e.n + dir * e.step)); this.dirty = true }
    return {
      title: '查找记录', rows: { 1: `后退 ${e.n} 条（共 ${total} 条）` },
      buttons: [
        { row: 3, label: `步长 ${e.step}`, run: () => { e.step = STEPS_JUMP[(STEPS_JUMP.indexOf(e.step) + 1) % STEPS_JUMP.length]; this.dirty = true } },
        { row: 5, label: '减', run: () => move(-1) },
        { row: 7, label: '加', run: () => move(1) },
        { row: 9, label: '查找记录', run: () => { this.hist.index = e.n; this.hist.mode = 'record'; if (!this._historyRecord()) this.toast('暂无记录'); else this.go('DATA_LOG', { push: false }) } },
      ],
    }
  }

  page_LIMIT_EDIT () {
    const e = this.edit || { kind: 'limit', y: 2026, mo: 1, d: 1, h: 0, mi: 0, s: 0, field: 0 }
    const fields = ['y', 'mo', 'd', 'h', 'mi', 's']
    const lim = { y: [2001, 2099], mo: [1, 12], d: [1, 31], h: [0, 23], mi: [0, 59], s: [0, 59] }
    const bump = dir => {
      const f = fields[e.field]
      const [lo, hi] = lim[f]
      let v = e[f] + dir
      if (v < lo) v = hi
      if (v > hi) v = lo
      e[f] = v
      this.dirty = true
    }
    return {
      title: '截止时间', fieldIndex: e.field,
      rows: { 1: `${e.y}-${pad(e.mo)}-${pad(e.d)}`, 2: `${pad(e.h)}:${pad(e.mi)}:${pad(e.s)}` },
      buttons: [
        { row: 4, label: '下一项', run: () => { e.field = (e.field + 1) % 6; this.dirty = true } },
        { row: 6, label: '减', run: () => bump(-1) },
        { row: 8, label: '加', run: () => bump(1) },
        { row: 10, span: 1, label: '按时间查找', run: () => {
          const utc = Math.floor(Date.UTC(e.y, e.mo - 1, e.d, e.h, e.mi, e.s) / 1000) - 8 * 3600
          const r = this.dev.findByTime(utc)
          if (!r) { this.toast('无匹配记录'); return }
          this.hist.index = r.index; this.hist.record = r.rec; this.hist.mode = 'time'; this.go('DATA_LOG', { push: false })
        } },
      ],
    }
  }

  page_PHOTO () {
    const d = this.dev, cam = d.camera
    const last = cam.lastShot
    return {
      title: '相机',
      rows: { 1: `相机 ${cam.statusCn}`, 2: last ? `快门 组${last.group} ${last.bytes}字节` : '快门 尚无照片' },
      buttons: [
        { row: 3, label: '拍一张', run: () => { const r = d.requestPhoto(1, 'local'); this.toast(r.ok ? '已请求拍照' : '相机忙或异常') } },
        { row: 5, label: '拍四张', run: () => { const r = d.requestPhoto(4, 'local'); this.toast(r.ok ? '已请求拍照' : '相机忙或异常') } },
        { row: 7, label: '存储卡相册', run: () => { this.albumIndex = 0; this.go('ALBUM') } },
        { row: 9, label: '定时拍照', run: () => this.go('ALARMS') },
      ],
    }
  }

  page_ALBUM () {
    const d = this.dev
    const list = d.camera.album()
    if (!list.length) return { title: '存储卡相册', rows: { 1: d.tf.mounted ? '无照片' : '无存储卡' }, buttons: [{ row: 10, span: 1, label: '刷新', run: () => { this.dirty = true } }] }
    this.albumIndex = Math.max(0, Math.min(list.length - 1, this.albumIndex))
    const p = list[this.albumIndex]
    const bj = d.clock.beijing(p.utc)
    return {
      title: '存储卡相册',
      albumThumb: d.camera.thumbs.has(p.id) ? p.id : null,
      rows: {
        1: p.utc ? bj.date : '未校时', 2: `组 ${p.group} 第 ${p.slot + 1} 张`,
        8: `${p.bytes} 字节 ${p.ok ? '校验正常' : '照片损坏'}`,
      },
      buttons: [
        { row: 9, span: 1, label: '更早一张', run: () => { this.albumIndex++; this.dirty = true } },
        { row: 10, span: 1, label: '更新/更晚', run: () => { this.albumIndex = Math.max(0, this.albumIndex - 1); this.dirty = true } },
      ],
    }
  }

  page_POSITION () {
    const d = this.dev, g = d.gnss
    const last = g.last
    return {
      title: '卫星定位',
      rows: {
        1: '状态', 2: `${g.statusCn}${g.state === 'SAMPLING' ? ` ${g.progress}/12` : ''}`,
        3: '本次开机最近定位', 4: last ? `纬度 ${(last.lat_e6 / 1e6).toFixed(6)}` : '纬度 --',
        5: last ? `经度 ${(last.lon_e6 / 1e6).toFixed(6)}` : '经度 --',
        6: g.offWarn ? '关闭定位失败' : '', 7: `待确认 ${g.outbox.length} 帧`, 8: `回执 ${g.stats.acks}/${g.stats.frames}`,
      },
      buttons: [{ row: 9, label: '立即定位', run: () => { const r = d.requestLocate('local'); this.toast(r.ok ? '已请求定位' : '定位忙或异常') } }],
    }
  }

  page_POWER () {
    const d = this.dev, p = d.power
    return {
      title: '电源与同步',
      rows: { 1: '电池', 2: '电量未知', 3: '底板输入', 4: p.valid ? `${(p.mv / 1000).toFixed(3)} V  ${p.ma} mA` : 'INA226 不可用' },
      buttons: [
        { row: 6, label: '设备运行状态', run: () => this.go('HEALTH') },
        { row: 9, label: '立即上传', run: () => { const r = d.requestUpload(); this.toast(r.ok ? '已请求上传' : '请求被拒绝') } },
      ],
    }
  }

  page_HEALTH () {
    const h = this.dev.health
    return {
      title: '设备运行状态',
      rows: {
        1: `开机号 ${h.boot}`, 2: `最大迟到 ${h.late_ms} 毫秒`, 3: `漏采 ${h.missed}`, 4: `丢失 ${h.lost}`,
        5: `写卡 ${h.save_ms} 毫秒`, 6: `挂载 ${h.mount_ms} 毫秒`, 7: `界面 ${h.ui_ms} 毫秒`, 8: `通信间隔 ${h.air_gap_ms} 毫秒`,
        9: `接收溢出 ${h.overflow}`, 10: `串口错误 ${h.uart_errors}`,
      },
      buttons: [],
    }
  }

  page_SETTINGS () {
    const b = (row, label, run) => ({ row, label, run })
    return {
      title: '设置', rows: {},
      buttons: [
        b(1, '采样间隔', () => this.go('NUMBER', { edit: { kind: 'number', key: 'sample_s', step: 1 } })),
        b(3, '上传间隔', () => this.go('NUMBER', { edit: { kind: 'number', key: 'upload_min', step: 1 } })),
        b(5, '定时拍照', () => this.go('ALARMS')),
        b(7, '屏幕设置', () => this.go('PANEL')),
        b(9, '设置时钟', () => { const bj = this.dev.clock.beijing(); this.go('CLOCK_EDIT', { edit: { kind: 'clock', y: bj.y, mo: bj.mo, d: bj.d, h: bj.h, mi: bj.mi, s: bj.s, field: 0 } }) }),
      ],
    }
  }

  page_PANEL () {
    return {
      title: '屏幕设置',
      rows: { 5: '息屏后首次按键', 6: '仅唤醒屏幕' },
      buttons: [
        { row: 1, label: '亮度', run: () => this.go('NUMBER', { edit: { kind: 'number', key: 'brightness', step: 1 } }) },
        { row: 3, label: '立即息屏', run: () => this.setOn(false) },
      ],
    }
  }

  page_ALARMS () {
    const d = this.dev, c = d.state
    const buttons = []
    for (let i = 0; i < 4; i++) {
      const has = i < c.count
      buttons.push({ row: 1 + i * 2, label: has ? hhmm(c.minute[i]) : '添加时段', run: () => {
        const bj = d.clock.beijing()
        this.go('ALARM_EDIT', { edit: { kind: 'alarm', slot: i, h: has ? Math.floor(c.minute[i] / 60) : bj.h, mi: has ? c.minute[i] % 60 : bj.mi, field: 0, enabled: has } })
      } })
    }
    return {
      title: '定时拍照',
      rows: { 9: '北京时间 UTC+8', 10: d.clock.source === 'UNSET' ? '请先设置时钟' : '时钟已设置' },
      buttons,
    }
  }

  page_NUMBER () {
    const d = this.dev
    const e = this.edit || { kind: 'number', key: 'sample_s', step: 1 }
    const p = PARAMS[e.key] || PARAMS.sample_s
    const value = d.state[e.key]
    const bump = dir => {
      const v = value + dir * e.step
      if (v < p.min) { this.toast('已达最小值'); return }
      if (v > p.max) { this.toast('已达最大值'); return }
      const r = d.setConfig({ [e.key]: v }, 'ui')
      if (!r.ok) this.toast(r.error === 'BUSY' ? '系统忙 请重试' : r.error === 'CHANGED' ? '设置已变 请重开' : '保存失败')
      this.dirty = true
    }
    return {
      title: p.name,
      rows: { 1: `当前值 ${value} ${p.unit}`, 2: `范围 ${p.min} - ${p.max}` },
      buttons: [
        { row: 3, label: `步长 ${e.step}`, run: () => { const i = p.steps.indexOf(e.step); e.step = p.steps[(i + 1) % p.steps.length]; this.dirty = true } },
        { row: 5, label: '减', run: () => bump(-1) },
        { row: 7, label: '加', run: () => bump(1) },
        { row: 9, label: '保存', run: () => { const r = d.setConfig({}, 'ui'); this.toast(r.ok ? '设置已保存' : '保存失败'); this.back() } },
      ],
    }
  }

  page_CLOCK_EDIT () {
    const e = this.edit || { kind: 'clock', y: 2026, mo: 1, d: 1, h: 0, mi: 0, s: 0, field: 0 }
    const fields = ['y', 'mo', 'd', 'h', 'mi', 's']
    const lim = { y: [2001, 2099], mo: [1, 12], d: [1, 31], h: [0, 23], mi: [0, 59], s: [0, 59] }
    const bump = dir => { const f = fields[e.field]; const [lo, hi] = lim[f]; let v = e[f] + dir; if (v < lo) v = hi; if (v > hi) v = lo; e[f] = v; this.dirty = true }
    return {
      title: '设置时钟', fieldIndex: e.field,
      rows: { 1: `${e.y}-${pad(e.mo)}-${pad(e.d)}`, 2: `${pad(e.h)}:${pad(e.mi)}:${pad(e.s)}` },
      buttons: [
        { row: 3, label: '下一项', run: () => { e.field = (e.field + 1) % 6; this.dirty = true } },
        { row: 5, label: '减', run: () => bump(-1) },
        { row: 7, label: '加', run: () => bump(1) },
        { row: 9, label: '设置时钟', run: () => {
          const d = new Date(Date.UTC(e.y, e.mo - 1, e.d, e.h, e.mi, e.s))
          if (Number.isNaN(d.getTime()) || d.getUTCDate() !== e.d) { this.toast('日期无效'); return }
          this.dev.setClock(Math.floor(d.getTime() / 1000) - 8 * 3600, 'RTC')
          this.toast('时间已设置')
          this.back()
        } },
      ],
    }
  }

  page_ALARM_EDIT () {
    const d = this.dev
    const e = this.edit || { kind: 'alarm', slot: 0, h: 8, mi: 0, field: 0, enabled: true }
    const bump = dir => { if (e.field === 0) e.h = (e.h + dir + 24) % 24; else e.mi = (e.mi + dir + 60) % 60; this.dirty = true }
    return {
      title: '拍照时段', fieldIndex: e.field,
      rows: { 1: `${pad(e.h)}:${pad(e.mi)} ${e.enabled ? '启用' : '删除'}` },
      buttons: [
        { row: 3, label: '下一项', run: () => { e.field = (e.field + 1) % 2; this.dirty = true } },
        { row: 5, label: '减', run: () => bump(-1) },
        { row: 7, label: '加', run: () => bump(1) },
        { row: 9, label: '保存', run: () => {
          const minute = [...d.state.minute]
          const value = e.h * 60 + e.mi
          if (!e.enabled) { const r = d.setDailyTime(e.slot, null); this.toast(r.ok ? '设置已保存' : '保存失败'); if (r.ok) this.back(); return }
          if (minute.some((m, i) => i !== e.slot && m === value)) { this.toast('拍照时段重复'); return }
          const r = d.setDailyTime(e.slot, value)
          this.toast(r.ok ? '设置已保存' : '保存失败')
          if (r.ok) this.back()
        } },
      ],
    }
  }

  snapshot () {
    this.refresh()
    return {
      on: this.on, brightness: this.dev.state.brightness, page: this.pageId, title: this.title,
      rows: this.rows, buttons: this.buttons.map(b => ({ row: b.row, span: b.span, label: b.label, focus: b.focus })),
      toast: this.toastText || null, album_thumb: this.albumThumb, field_index: this.fieldIndex,
      dark_s: this.dev.state.dark_s,
    }
  }
}

export { PARAMS, STEPS_JUMP }

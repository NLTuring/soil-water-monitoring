// R2 控制状态机（设备侧）：握手 S→B→S→K、探测 Q 应答、命令 C/L/1/4 执行与结果上报、释放。
// 依据：整机联调方案与端云接口.md 第 7 节、云端 lib/control.js（会话、探测、下发条件、水位与释放）。
//   · 收到匹配 K 之前忽略 Q；探测须 10 s 内答复（command_id=探测号、op 空、code=12、task_id=0、水位低于探测号）
//   · 终态须经 K 确认后再发空闲 S（command_id=0 且 last_command_id=终态号）才释放占位
//   · BUSY 不推进水位，便于服务端用新 seq 重投同号命令
import { AbortError } from './core.js'
import { seal, open, buildStatus, parseStatus, parseDown, randomSalt, ZERO_CHALLENGE, CAP, CAPS, CODE, FLAG, isProbeId } from '../net/a3.js'
import { offer, confirmation, grantRequest, parseSelectionReply, parseGrantReply, OP, STATE, REASONS, eventId as permitEventId } from '../net/permit.js'

const PROBE_WINDOW_MS = 10000
const HANDSHAKE_MS = 30000
const SESSION_MS = 55 * 60000          // 服务端 1 小时后会话过期：提前换 salt 重新握手
const IDLE_BEAT_MS = 60000
const WAIT_BEAT_MS = 10000

const cameraReason = error => (error === 'NO TF' || String(error).startsWith('TF') || error === 'CRC ERR' ? 2 : error === 'TOO LARGE' ? 4 : 3)
const gnssReason = reason => (reason === 'timeout' ? 5 : reason === 'insufficient_samples' ? 6 : 7)

export class R2Control {
  constructor (dev) {
    this.dev = dev
    this.enabled = false
    this.key = null
    this.keyError = ''
    this.salt = null
    this.upSeq = 0
    this.phase = 'idle'             // idle | hello | active
    this.challenge = ZERO_CHALLENGE
    this.sessionStart = 0
    this.serverUtc = 0
    this.lastCommandId = 0
    this.current = null
    this.lastTerminal = null
    this.probeAnswered = false
    this.waiters = []
    this.nextProgressAt = 0
    this.lastProgressSent = 0
    this.stats = { s: 0, b: 0, k: 0, q: 0, cmd: 0, done: 0, failed: 0, busy: 0, handshakes: 0, errors: 0, probes: 0 }
    this.history = []               // 最近命令记录（界面展示）
    this.permits = false            // 许可模式（线上站点启用；本机实验站不启用）
    this.selection = null
    this.selectionConfirmed = false
    this.offerUp = 0
    this.grantWaiters = []
    this.locateJob = null
    this.localSeq = 0
  }

  /** 从链路配置读取控制密钥；不合法则停用并给出原因 */
  configure () {
    const link = this.dev.cfg.link
    this.enabled = link.mode === 'r2'
    this.permits = link.permits === true
    this.keyError = ''
    this.key = null
    if (!this.enabled) return
    try {
      const key = Buffer.from(link.controlKeyHex || '', 'hex')
      if (key.length !== 32 || key.toString('hex') !== (link.controlKeyHex || '').toLowerCase()) throw new Error('控制密钥须为 64 位十六进制')
      this.key = key
    } catch (e) { this.enabled = false; this.keyError = e.message }
  }

  get caps () {
    const dev = this.dev
    let caps = CAP.CONFIG | CAP.LOCATE | CAP.ONE | CAP.FOUR
    if (dev.photoUp.enabled) caps |= CAP.HTTPS
    return caps
  }

  baseStatus () {
    const dev = this.dev
    const storageError = !dev.tf.mounted || dev.tf.fault !== 'none'
    return {
      caps: this.caps,
      clock_source: dev.clock.source === 'RTC' ? 1 : dev.clock.source === 'SOFT' ? 2 : 0,
      flags: (dev.clock.trusted ? FLAG.TIME_TRUSTED : 0) | (!storageError ? FLAG.PERSISTABLE : 0) |
        (dev.camera.busy ? FLAG.CAMERA_BUSY : 0) | (dev.gnss.busy ? FLAG.GNSS_BUSY : 0) |
        (dev.camera.queue.length ? FLAG.PHOTO_QUEUED : 0) | (storageError ? FLAG.STORAGE_ERROR : 0) |
        (dev.gnss.offWarn ? FLAG.GNSS_OFF_ERROR : 0),
      utc: dev.clock.utc >>> 0,
      boot_id: dev.bootId >>> 0,
      state_epoch: dev.cfg.link.stateEpochHex,
      config: {
        version: dev.state.version, sample_s: dev.state.sample_s, upload_min: dev.state.upload_min,
        dark_s: dev.state.dark_s, brightness: dev.state.brightness, minute: dev.state.minute.slice(0, dev.state.count),
      },
      command_id: 0, command_op: null, code: 0, reason: 0, task_id: 0, applied_version: 0,
      photo_count: 0, saved_mask: 0, gps_progress: 0,
      board_mv: dev.power.valid ? dev.power.mv : 0, board_ma: dev.power.valid ? dev.power.ma : 0,
      challenge: this.challenge,
      last_command_id: this.lastCommandId >>> 0,
      uploaded_id: dev.uploadedPhotoId >>> 0,
    }
  }

  /** 封装并发送一条 S 帧；本地先按云端同规则自检，不合规不出网 */
  sendStatus (patch = {}) {
    const dev = this.dev
    if (!this.enabled || !this.key || !this.salt) return null
    let body
    try {
      body = buildStatus({ ...this.baseStatus(), ...patch })
      parseStatus(body)
    } catch (e) {
      this.stats.errors++
      dev.emit('control', { text: `S 帧自检未通过（${e.code || e.message}），已放弃发送：${JSON.stringify(patch)}`, level: 'error' })
      return null
    }
    const seq = ++this.upSeq
    const frame = seal(dev.cfg.link.deviceId, this.key, this.salt, seq, body, true)
    this.stats.s++
    dev.sendApp(frame, { hi: true, kind: 'A3' })
    return { seq, frame }
  }

  /** 发送一帧非 S 的上行控制帧（V 提议 / V 确认 / G 许可请求） */
  sendFrame (body) {
    const dev = this.dev
    if (!this.enabled || !this.key || !this.salt) return null
    const seq = ++this.upSeq
    const frame = seal(dev.cfg.link.deviceId, this.key, this.salt, seq, body, true)
    this.stats.s++
    dev.sendApp(frame, { hi: true, kind: 'A3' })
    return { seq, frame }
  }

  waitFor (kind, seq, ms, token) {
    return new Promise(resolve => {
      const w = { kind, seq, resolve }
      w.timer = setTimeout(() => { this.waiters = this.waiters.filter(x => x !== w); resolve(null) }, ms)
      this.waiters.push(w)
      token?.onAbort(() => { clearTimeout(w.timer); this.waiters = this.waiters.filter(x => x !== w); resolve(null) })
    })
  }

  /** 下行帧入口（down 主题上以 A3. 开头的载荷） */
  onDown (text) {
    const dev = this.dev
    if (!this.enabled || !this.key || !this.salt) return false
    let opened
    try { opened = open(dev.cfg.link.deviceId, this.key, text, this.salt) } catch (e) {
      this.stats.errors++
      dev.emit('control', { text: `下行帧解封失败：${e.code || e.message}`, level: 'error' })
      return true
    }
    const plain = opened.plain
    if (this.permits && plain[0] === 118) { this.onSelectionReply(opened); return true }
    if (this.permits && (plain[0] === 103 || plain[0] === 101)) { this.onGrantReply(opened); return true }
    let p
    try { p = parseDown(plain) } catch (e) {
      this.stats.errors++
      dev.emit('control', { text: `下行帧无法解析：${e.code || e.message}`, level: 'error' })
      return true
    }
    switch (p.op) {
      case 'B':
        this.stats.b++
        this.challenge = p.challenge
        this.serverUtc = p.server_utc
        dev.emit('control', { text: `收到 B：挑战 ${p.challenge.slice(0, 8)}…，服务器 UTC ${p.server_utc}` })
        for (const w of this.waiters.filter(x => x.kind === 'B')) { clearTimeout(w.timer); this.waiters = this.waiters.filter(x => x !== w); w.resolve(p) }
        break
      case 'K': {
        this.stats.k++
        for (const w of this.waiters.filter(x => x.kind === 'K' && x.seq === p.ack_up_seq)) { clearTimeout(w.timer); this.waiters = this.waiters.filter(x => x !== w); w.resolve(p) }
        if (this.lastTerminal && this.lastTerminal.id === p.command_id && this.lastTerminal.seq === p.ack_up_seq) this.lastTerminal.confirmed = true
        break
      }
      case 'Q':
        this.stats.q++
        this.onQuery(p.command_id)
        break
      case 'C': case 'L': case '1': case '4':
        this.onCommand(p)
        break
      default:
        dev.emit('control', { text: `收到暂不支持的下行帧 ${p.op}（${p.raw || ''}）`, level: 'warn' })
    }
    return true
  }

  /** v 选择应答：第一次记下服务端选定的掩码并回 V 确认，第二次即 selection_confirmed */
  onSelectionReply (opened) {
    const dev = this.dev
    let sel
    try { sel = parseSelectionReply(opened.plain) } catch (e) {
      this.stats.errors++
      dev.emit('control', { text: `许可选择应答无法解析：${e.message}`, level: 'error' })
      return
    }
    if (!this.selection) {
      if (sel.up !== this.offerUp) {
        this.stats.errors++
        dev.emit('control', { text: `许可选择序号不符（应答 ${sel.up}，提议 ${this.offerUp}）`, level: 'error' })
        return
      }
      this.selection = { selected: sel.selected, offerUp: this.offerUp, selectionDown: opened.seq }
      this.sendFrame(confirmation(dev.cfg.link.stateEpochHex, sel.selected, this.offerUp, opened.seq))
      dev.emit('control', { text: `许可选择：服务端选定掩码 ${sel.selected}，已回送确认` })
      return
    }
    this.selectionConfirmed = true
    this.stats.selections = (this.stats.selections || 0) + 1
    dev.emit('control', { text: '许可选择已确认（selection_confirmed）', level: 'ok' })
  }

  /** g/e 应答交给等待中的许可请求（同一站点一次只发一个 G） */
  onGrantReply (opened) {
    let g
    try { g = parseGrantReply(opened.plain) } catch (e) {
      this.stats.errors++
      this.dev.emit('control', { text: `许可应答无法解析：${e.message}`, level: 'error' })
      return
    }
    const w = this.grantWaiters.shift()
    if (w) w.resolve(g)
  }
  waitGrant (ms) {
    return new Promise(resolve => {
      const w = { resolve }
      w.timer = setTimeout(() => { this.grantWaiters = this.grantWaiters.filter(x => x !== w); resolve(null) }, ms)
      this.grantWaiters.push(w)
    })
  }

  onQuery (id) {
    if (this.phase !== 'active') return
    if (isProbeId(id)) {
      // 探测：10 s 内回一条“未知命令”的 S，证明链路可写且状态新鲜
      this.stats.probes++
      this.probeAnswered = true
      this.sendStatus({ command_id: id >>> 0, command_op: null, code: CODE.UNKNOWN, reason: 0, task_id: 0, applied_version: 0, photo_count: 0, saved_mask: 0, gps_progress: 0 })
      this.dev.emit('control', { text: `已应答探测 Q（${id >>> 0}）` })
      return
    }
    if (this.current && (id === 0 || id === this.current.id)) { this.reportCurrent(); return }
    if (this.lastTerminal && (id === 0 || id === this.lastTerminal.id)) { this.release(); return }
    this.sendStatus({})
  }

  reportBusy (id, op) {
    this.stats.busy++
    this.sendStatus({
      command_id: id >>> 0, command_op: op, code: CODE.BUSY, reason: 0, task_id: 0, applied_version: 0,
      photo_count: op === '1' || op === '4' ? Number(op) : 0, saved_mask: 0, gps_progress: 0,
    })
    this.dev.emit('control', { text: `命令 ${id}（${op}）被拒：设备忙`, level: 'warn' })
  }

  reportCurrent () {
    const c = this.current
    if (!c) return
    // 许可模式下，定位命令在许可绑定前不得上报中间态；查询时回空闲 S。
    if (c.op === 'L' && this.permits) { this.sendStatus({}); return }
    const patch = {
      command_id: c.id >>> 0, command_op: c.op, code: c.code, reason: 0, task_id: c.op === 'C' ? 0 : c.taskId,
      applied_version: 0, last_command_id: this.lastCommandId >>> 0,
    }
    if (c.op === 'L') patch.gps_progress = c.gps || 0
    if (c.op === '1' || c.op === '4') { patch.photo_count = Number(c.op); patch.saved_mask = c.savedMask || 0 }
    this.sendStatus(patch)
    this.lastProgressSent = Date.now()
  }

  reportCurrentThrottled () {
    const now = Date.now()
    if (now - this.lastProgressSent < 2000) return
    this.reportCurrent()
  }

  /** 上报终态；正结果（1/2/8）同时推进水位 */
  reportTerminal (id, op, code, reason = 0, extra = {}) {
    const positive = [CODE.ACCEPTED, CODE.DONE, CODE.RUNNING].includes(code)
    const patch = { command_id: id >>> 0, command_op: op, code, reason, ...extra }
    if (positive) { this.lastCommandId = Math.max(this.lastCommandId, id); patch.last_command_id = this.lastCommandId >>> 0 }
    const r = this.sendStatus(patch)
    this.lastTerminal = { id, op, code, reason, seq: r ? r.seq : 0, confirmed: false, at: Date.now() }
    if (code === CODE.DONE) this.stats.done++
    else if (code !== CODE.ACCEPTED && code !== CODE.RUNNING) this.stats.failed++
    this.history.unshift({ id, op, code, reason, at: Date.now() })
    this.history.length = Math.min(this.history.length, 20)
    this.current = null
    this.dev.emit('control', { text: `命令 ${id}（${op}）终态：${code}${reason ? '，原因 ' + reason : ''}`, level: code === CODE.DONE ? 'ok' : 'warn' })
  }

  /** 空闲 S（command_id=0 且水位=终态号）释放服务端占位 */
  release () {
    const t = this.lastTerminal
    if (!t) return
    this.lastCommandId = Math.max(this.lastCommandId, t.id)
    this.sendStatus({ command_id: 0, command_op: null, code: 0, reason: 0, task_id: 0, applied_version: 0, photo_count: 0, saved_mask: 0, gps_progress: 0, last_command_id: this.lastCommandId >>> 0 })
    this.lastTerminal = null
    this.dev.emit('control', { text: `命令 ${t.id} 已释放（水位 ${this.lastCommandId}）` })
  }

  onCommand (p) {
    const dev = this.dev
    const id = p.command_id
    this.stats.cmd++
    dev.emit('control', { text: `收到命令 ${id}：${p.op}${p.op === 'C' ? `（基准版本 ${p.base_version}，采样 ${p.config.sample_s}s，上传 ${p.config.upload_min}min，时段 ${p.config.minute.join('/')}）` : ''}` })
    if (this.current || this.lastTerminal) return this.reportBusy(id, p.op)
    if (!dev.clock.trusted) return this.reportTerminal(id, p.op, CODE.CLOCK_UNSET, 9)
    if (!dev.tf.mounted || dev.tf.fault !== 'none') return this.reportTerminal(id, p.op, CODE.STORAGE_ERROR, 2)
    if (!(this.caps & CAPS[p.op])) return this.reportTerminal(id, p.op, CODE.UNSUPPORTED)
    if (p.op === 'C') {
      const cfg = p.config
      if (p.base_version !== dev.state.version) return this.reportTerminal(id, 'C', CODE.VERSION_CONFLICT)
      if (!(cfg.sample_s >= 10 && cfg.sample_s <= 3600 && cfg.upload_min >= 1 && cfg.upload_min <= 120) ||
        cfg.minute.length > 4 || !cfg.minute.every((m, i) => Number.isInteger(m) && m >= 0 && m <= 1439 && (i === 0 || m > cfg.minute[i - 1]))) {
        return this.reportTerminal(id, 'C', CODE.BAD_ARGUMENT)
      }
      const applied = dev.applyRemoteConfig({ sample_s: cfg.sample_s, upload_min: cfg.upload_min, minute: cfg.minute })
      if (!applied.ok) return this.reportTerminal(id, 'C', applied.code, applied.reason)
      return this.reportTerminal(id, 'C', CODE.DONE, 0, { applied_version: applied.version, task_id: 0 })
    }
    if (p.op === 'L' && this.permits) {
      // 许可模式下的远程定位（query→reserve→定位→confirm）尚未在类生产环境验证通过：
      // 默认关闭，明确回 UNSUPPORTED，避免半成品的许可流程触发服务端 RESULT_MAPPING 停控。
      if (dev.cfg.link.permitLocate !== true) return this.reportTerminal(id, 'L', CODE.UNSUPPORTED)
      if (this.locateJob || dev.gnss.busy || dev.gnss.queue.length) return this.reportBusy(id, 'L')
      const job = { id, local: (this.localSeq = (this.localSeq % 0xfffffffe) + 1) }
      this.locateJob = job
      this.sendStatus({})
      dev.emit('control', { text: `定位命令 ${id} 进入许可流程（本地号 ${job.local}）` })
      this.runPermitLocate(job).catch(e => dev.emit('control', { text: `许可定位异常：${e.message}`, level: 'error' }))
      return
    }
    if (p.op === 'L') {
      if (dev.gnss.busy || dev.gnss.queue.length) return this.reportBusy(id, 'L')
      let taskId = 0
      const r = dev.gnss.request({
        source: 'remote', commandId: id,
        onProgress: i => { if (this.current && this.current.id === id) { this.current.gps = i; this.reportCurrentThrottled() } },
        onDone: res => {
          if (this.current && this.current.id !== id) return
          if (res.status === 'FIX') this.reportTerminal(id, 'L', CODE.DONE, 0, { task_id: taskId, gps_progress: 12 })
          else this.reportTerminal(id, 'L', CODE.FAILED, gnssReason(res.reason), { task_id: taskId, gps_progress: 0 })
        },
      })
      if (!r.ok) return this.reportBusy(id, 'L')
      taskId = r.taskId
      this.current = { id, op: 'L', code: CODE.RUNNING, taskId, gps: 0, startedAt: Date.now() }
      this.lastCommandId = Math.max(this.lastCommandId, id)
      this.reportCurrent()
      return
    }
    const count = Number(p.op)
    if (dev.camera.busy || dev.camera.queue.length) return this.reportBusy(id, p.op)
    let jobId = 0
    const r = dev.camera.shoot(count, {
      source: 'remote', commandId: id,
      onProgress: mask => { if (this.current && this.current.id === id) { this.current.savedMask = mask; this.reportCurrentThrottled() } },
      onDone: res => {
        if (this.current && this.current.id !== id) return
        if (res.ok) this.reportTerminal(id, p.op, CODE.DONE, 0, { task_id: jobId, photo_count: count, saved_mask: res.savedMask })
        else this.reportTerminal(id, p.op, CODE.FAILED, cameraReason(res.error), { task_id: jobId, photo_count: count, saved_mask: res.savedMask })
      },
    })
    if (!r.ok) return this.reportBusy(id, p.op)
    jobId = r.jobId
    this.current = { id, op: p.op, code: CODE.RUNNING, taskId: jobId, savedMask: 0, startedAt: Date.now() }
    this.lastCommandId = Math.max(this.lastCommandId, id)
    this.reportCurrent()
  }

  /** 许可模式下的远程定位：query → reserve（取得许可号）→ 定位并上报 → confirm → 终态 S */
  async runPermitLocate (job) {
    const dev = this.dev
    const epoch = dev.cfg.link.stateEpochHex
    const ask = async (verb, n = 0) => {
      const sent = this.sendFrame(grantRequest({ verb, source: 3, epoch, local: job.local, cmd: job.id, n }))
      if (!sent) throw new Error('G 帧未发出')
      const reply = await this.waitGrant(15000)
      if (!reply) throw new Error('许可应答超时')
      if (reply.error) throw new Error(`许可错误 ${REASONS[reply.code - 1] || reply.code}`)
      if (reply.local !== job.local || reply.cmd !== job.id) throw new Error('许可应答与请求不符')
      return reply
    }
    try {
      let g = await ask(OP.query)
      if (g.status === STATE.absent) g = await ask(OP.reserve)
      if (g.status !== STATE.reserved && g.status !== STATE.bound) throw new Error(`许可状态异常 ${g.status}`)
      job.grant = g.n
      dev.emit('control', { text: `许可号 ${g.n}（事件号 ${permitEventId(g.n)}），开始定位` })
      const result = await new Promise((resolve, reject) => {
        const r = dev.gnss.request({ source: 'remote', commandId: job.id, eventId: permitEventId(g.n), onDone: resolve })
        if (!r.ok) reject(new Error(r.error))
      })
      if (result.status === 'FIX') {
        const c = await ask(OP.confirm, g.n)
        if (c.status !== STATE.bound) throw new Error(`许可未绑定（状态 ${c.status}）`)
        this.stats.grants = (this.stats.grants || 0) + 1
        this.reportTerminal(job.id, 'L', CODE.DONE, 0, { task_id: g.n, gps_progress: 12 })
      } else {
        this.reportTerminal(job.id, 'L', CODE.FAILED, gnssReason(result.reason), { task_id: 0, gps_progress: 0 })
      }
    } catch (e) {
      dev.emit('control', { text: `许可定位失败：${e.message}`, level: 'error' })
      this.reportTerminal(job.id, 'L', CODE.FAILED, 7, { task_id: 0, gps_progress: 0 })
    } finally {
      this.locateJob = null
    }
  }

  async handshake (token) {
    const dev = this.dev
    this.salt = randomSalt()
    this.upSeq = 0
    this.phase = 'hello'
    this.challenge = ZERO_CHALLENGE
    this.sessionStart = Date.now()
    this.stats.handshakes++
    const deadline = Date.now() + HANDSHAKE_MS
    let gotB = false
    while (!gotB && Date.now() < deadline) {
      this.sendStatus({ challenge: ZERO_CHALLENGE })
      gotB = Boolean(await this.waitFor('B', null, 10000, token))
    }
    if (!gotB) throw new Error('未收到 B（挑战）')
    const echo = this.sendStatus({ challenge: this.challenge })
    if (!echo) throw new Error('回显 S 帧未发出')
    const k = await this.waitFor('K', echo.seq, 10000, token)
    if (!k) throw new Error('未收到 K（握手确认）')
    this.phase = 'active'
    this.probeAnswered = false
    this.selection = null
    this.selectionConfirmed = false
    this.grantWaiters = []
    this.locateJob = null
    dev.emit('control', { text: `握手完成：salt ${this.salt.toString('hex').slice(0, 8)}…，配置版本 ${k.actual_version}`, level: 'ok' })
    if (this.permits) {
      const sent = this.sendFrame(offer(dev.cfg.link.stateEpochHex, 1))
      this.offerUp = sent ? sent.seq : 0
      dev.emit('control', { text: '已发送许可提议 V（掩码 1：等网）' })
    }
  }

  /** 会话主循环（按真实时间运行，与服务端计时一致） */
  async run (token) {
    const dev = this.dev
    while (!token.aborted) {
      if (!this.enabled || !dev.air.online || !dev.link.subscribed) {
        this.phase = 'idle'; this.salt = null; this.current = null; this.lastTerminal = null
        await dev.sched.realSleep(500, token)
        continue
      }
      try {
        await this.handshake(token)
      } catch (e) {
        if (e instanceof AbortError) return
        this.phase = 'idle'; this.salt = null
        this.kTimeouts = /未收到 K/.test(e.message) ? (this.kTimeouts || 0) + 1 : 0
        dev.emit('control', { text: `握手失败：${e.message}，5 s 后换 salt 重来`, level: 'warn' })
        if (this.kTimeouts === 2) {
          dev.emit('control', { text: '连续收不到 K：若服务端此前记录过另一台设备的状态代号，会判 EPOCH_CHANGED 并停控。请重启实验站（Ctrl+C 后重新运行 启动本地实验站.cmd），或让仿真器沿用原来的 data/identity.json。', level: 'error' })
        }
        await dev.sched.realSleep(5000, token)
        continue
      }
      let lastBeat = Date.now()
      while (!token.aborted && dev.air.online && this.phase === 'active') {
        await dev.sched.realSleep(500, token)
        const now = Date.now()
        if (now - this.sessionStart > SESSION_MS) { dev.emit('control', { text: '会话将满 1 小时，换 salt 重新握手' }); break }
        if (this.lastTerminal && (this.lastTerminal.confirmed || now - this.lastTerminal.at > 4000)) this.release()
        if (this.current) {
          if (now - this.lastProgressSent > WAIT_BEAT_MS) this.reportCurrent()
        } else if (!this.lastTerminal && now - lastBeat > IDLE_BEAT_MS) {
          this.sendStatus({})
          lastBeat = now
        }
      }
      this.phase = 'idle'
      this.salt = null
    }
  }

  snapshot () {
    return {
      enabled: this.enabled, key_error: this.keyError, phase: this.phase,
      salt: this.salt ? this.salt.toString('hex') : null, up_seq: this.upSeq, challenge: this.challenge,
      server_utc: this.serverUtc, last_command_id: this.lastCommandId, probe_answered: this.probeAnswered,
      permits: this.permits, selection: this.selection, selection_confirmed: this.selectionConfirmed,
      locate_job: this.locateJob ? { id: this.locateJob.id, local: this.locateJob.local, grant: this.locateJob.grant ?? null } : null,
      current: this.current ? { ...this.current } : null,
      last_terminal: this.lastTerminal ? { ...this.lastTerminal } : null,
      caps: this.caps, stats: { ...this.stats }, history: this.history,
    }
  }
}

export { PROBE_WINDOW_MS, HANDSHAKE_MS, SESSION_MS }

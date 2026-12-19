// Air780EG（AT 固件 V1182）仿真：UART4 上的一次只允许一个未结束 AT 事务的命令调度者。
// 依据：Core/Src/air780_mqtt.c 的 19 步连接序列、各步超时、10/20/40 s 退避、
//       连续 2 次会话失败 AT+RESET、连续 3 次发布失败掉线、30 s 健康检查；
//       GNSS URC 前缀 +UGNSINF（21 字段，见 gnss.js）。
// 真实 MQTT 连接由 net/link.js 完成；这里把它映射成 AT 对话与网络阶段。
import { AbortError } from './core.js'

export const AT_RESULT = { OK: 'OK', ERROR: 'ERROR', CME_ERROR: 'CME_ERROR', TIMEOUT: 'TIMEOUT', MQTT_UNACKED: 'MQTT_UNACKED', TCP_DOWN: 'TCP_DOWN', UART_FAULT: 'UART_FAULT', MODEM_RESTART: 'MODEM_RESTART' }
export const MODEM_FAULTS = {
  none: '正常',
  antenna: '天线碰到底板（AT 无应答）',
  no_sim: '未插 SIM 卡',
  sim_lock: 'SIM 被 PIN/PUK 锁',
  no_network: '无蜂窝网络（注册不上）',
  weak_signal: '信号极弱（注册慢、CSQ 低）',
  download_key: '按下下载键 SW3（不响应 AT）',
  modem_dead: '模组死机（需断 12 V）',
}
const BACKOFF_FIRST = 10000, BACKOFF_MAX = 40000
const PAYLOAD_MAX = 320

class SessionError extends Error {
  constructor (step, detail) { super(`${step}: ${detail}`); this.step = step; this.detail = detail }
}

export class Air780 {
  constructor (dev) {
    this.dev = dev
    this.state = 'OFF'            // OFF | BOOT | CONNECTING | ONLINE | BACKOFF | WAIT_RDY
    this.phase = ''               // 当前步骤名（界面显示）
    this.cfun = 0; this.cereg = 0; this.cgatt = 0; this.csq = 99
    this.simState = 0             // 0 未知 1 READY 2 无卡 3 PIN/PUK 4 其他
    this.mqttState = 0
    this.fault = 'none'
    this.sessionFails = 0
    this.backoffMs = BACKOFF_FIRST
    this.resetCount = 0
    this.pubFails = 0
    this.healthFails = 0
    this.busy = false
    this.gnssOn = false
    this.gnssUrc = 0
    this.regAt = Infinity
    this.token = null
    this.stats = { at: 0, atFail: 0, sessions: 0, lastStep: '', lastError: '' }
  }

  get powered () { return this.state !== 'OFF' }
  get online () { return this.state === 'ONLINE' }
  responds () { return this.powered && !['antenna', 'download_key', 'modem_dead'].includes(this.fault) }

  /** 屏幕显示的网络阶段（a2_air.c 的映射） */
  lcdState () {
    if (!this.powered) return 'OFF'
    if (!this.responds()) return 'UART ERR'
    if (this.simState === 2) return 'NO SIM'
    if (this.simState === 3) return 'SIM LOCK'
    if (this.state === 'ONLINE') return 'ONLINE'
    if (this.state === 'BACKOFF') return 'BACKOFF'
    if (this.state === 'WAIT_RDY') return 'WAIT RDY'
    if (this.state === 'BOOT') return 'BOOT'
    return this.phase === 'SUBSCRIBE' || this.phase === 'SUB_ACK_TOPIC' ? 'SUB WAIT' : 'CONNECT'
  }

  rssi () {
    let s = this.dev.env.signal
    if (this.fault === 'weak_signal') s *= 0.3
    if (s < 0.05) return 99
    return Math.max(0, Math.min(31, Math.round(s * 31 + (Math.random() - 0.5) * 3)))
  }

  log (dir, text) { this.dev.emit('at', { dir, text }) }

  /** 一个 AT 事务：排队 → 发送 → 等应答 → 释放通道 */
  async at (cmd, { timeout = 3000, token, tolerate = false } = {}) {
    const dev = this.dev, s = dev.sched
    token?.check()
    while (this.busy) await s.sleep(5, token)
    this.busy = true
    this.stats.at++
    const started = s.now
    try {
      this.log('tx', cmd)
      if (!this.responds()) {
        await s.sleep(Math.min(timeout, 3000), token)
        this.stats.atFail++
        this.log('rx', '(无应答)')
        return { ok: false, result: AT_RESULT.TIMEOUT, lines: [], ms: s.now - started }
      }
      const reply = await this.respond(cmd, { token, timeout })
      this.log('rx', reply.lines.join('\n'))
      if (!reply.ok) this.stats.atFail++
      return { ...reply, ms: s.now - started }
    } finally {
      this.busy = false
      this.dev.lastAirService = s.now
    }
  }

  /** 发布：走 AT+MPUB（QoS 1，等 PUBACK）。载荷中的双引号按固件习惯转义为 \22 */
  async publish (topic, payload, token) {
    const dev = this.dev, s = dev.sched
    token?.check()
    while (this.busy) await s.sleep(5, token)
    this.busy = true
    const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8')
    const text = data.toString('utf8')
    const started = s.now
    try {
      if (data.length > PAYLOAD_MAX) {
        this.log('tx', `AT+MPUB="${topic}",1,0,${data.length}（超长，未发送）`)
        this.log('rx', 'ERROR')
        return { ok: false, result: AT_RESULT.ERROR, ms: s.now - started }
      }
      this.log('tx', `AT+MPUB="${topic}",1,0,"${text.replace(/"/g, '\\22')}"`)
      if (!this.online || !dev.link.connected) {
        this.log('rx', 'ERROR')
        return { ok: false, result: AT_RESULT.MQTT_UNACKED, ms: s.now - started }
      }
      try {
        await dev.link.publish(topic, data, 1)
      } catch (e) {
        this.pubFails++
        this.log('rx', `ERROR (${e.message})`)
        if (this.pubFails >= 3) this.breakSession('PUB_FAIL')
        return { ok: false, result: AT_RESULT.MQTT_UNACKED, ms: s.now - started }
      }
      this.pubFails = 0
      this.log('rx', 'PUBACK')
      return { ok: true, result: AT_RESULT.OK, ms: s.now - started }
    } finally {
      this.busy = false
      this.dev.lastAirService = s.now
    }
  }

  async respond (cmd, { token, timeout }) {
    const dev = this.dev, s = dev.sched
    const ok = (...lines) => ({ ok: true, result: AT_RESULT.OK, lines: [...lines, 'OK'] })
    const err = (...lines) => ({ ok: false, result: AT_RESULT.ERROR, lines: [...lines, 'ERROR'] })
    const cme = n => ({ ok: false, result: AT_RESULT.CME_ERROR, lines: [`+CME ERROR: ${n}`] })
    const c = cmd.trim()
    if (c === 'AT' || c === 'ATE0' || c === 'AT+CMEE=2') { await s.sleep(30, token); return ok() }
    if (c === 'ATI') { await s.sleep(60, token); return ok('Air780EG', 'AirM2M_780EG_V1182_LTE_AT') }
    if (c === 'AT+CGMR') { await s.sleep(60, token); return ok('AirM2M_780EG_V1182_LTE_AT') }
    if (c === 'AT+MPUBEX=?') { await s.sleep(40, token); return ok('+MPUBEX: (0-1),(0-1),(0-1),(1-320)') }
    if (c === 'AT+CFUN=1') {
      await s.sleep(1200, token)
      this.cfun = 1
      const delay = this.fault === 'no_network' ? Infinity : this.fault === 'weak_signal' ? 25000 : 4000
      this.regAt = s.now + delay
      return ok()
    }
    if (c === 'AT+CFUN=0') { await s.sleep(600, token); this.cfun = 0; this.cereg = 0; this.cgatt = 0; this.regAt = Infinity; return ok() }
    if (c === 'AT+CFUN?') return ok(`+CFUN: ${this.cfun}`)
    if (c === 'AT+CPIN?') {
      await s.sleep(200, token)
      if (this.fault === 'no_sim') { this.simState = 2; return cme(10) }
      if (this.fault === 'sim_lock') { this.simState = 3; return cme(13) }
      this.simState = 1
      return ok('+CPIN: READY')
    }
    if (c === 'AT+CSQ') { this.csq = this.rssi(); return ok(`+CSQ: ${this.csq},0`) }
    if (c === 'AT+CEREG?') {
      if (this.cfun !== 1) this.cereg = 0
      else if (s.now >= this.regAt) this.cereg = 1
      else this.cereg = 2
      return ok(`+CEREG: 0,${this.cereg}`)
    }
    if (c === 'AT+CGATT?') { this.cgatt = this.cereg === 1 ? 1 : 0; return ok(`+CGATT: ${this.cgatt}`) }
    if (c === 'AT+MDISCONNECT') { this.mqttState = 0; await s.sleep(100, token); return ok() }
    if (c === 'AT+MIPCLOSE') { await s.sleep(100, token); return ok() }
    if (c === 'AT+MQTTMSGSET=0') { await s.sleep(50, token); return ok() }
    if (c.startsWith('AT+MCONFIG=')) { await s.sleep(80, token); return ok() }
    if (c.startsWith('AT+MIPSTART=')) {
      await s.sleep(300, token)
      const realTimeout = new Promise((_, rej) => setTimeout(() => rej(new Error('TCP_TIMEOUT')), 40000))
      try { await Promise.race([dev.link.connect(), realTimeout]) } catch (e) {
        this.mqttState = 0
        return { ok: false, result: AT_RESULT.TCP_DOWN, lines: ['CONNECT FAIL'] }
      }
      return ok('CONNECT OK')
    }
    if (c.startsWith('AT+MCONNECT=')) {
      await s.sleep(200, token)
      if (!dev.link.connected) return { ok: false, result: AT_RESULT.MQTT_UNACKED, lines: ['CONNACK FAIL'] }
      this.mqttState = 1
      return ok('CONNACK OK')
    }
    if (c.startsWith('AT+MSUB=')) {
      const m = /^AT\+MSUB="([^"]+)",(\d)$/.exec(c)
      if (!m) return err()
      await s.sleep(100, token)
      try { await dev.link.subscribe([m[1]]) } catch { return { ok: false, result: AT_RESULT.MQTT_UNACKED, lines: ['ERROR'] } }
      return ok('SUBACK')
    }
    if (c === 'AT+MQTTSTATU') {
      await s.sleep(80, token)
      return ok(`+MQTTSTATU : ${dev.link.connected ? 1 : 0}`)
    }
    if (c === 'AT+RESET') { await s.sleep(8000, token); return ok('RDY') }
    if (c.startsWith('AT+CGNSPWR=')) {
      await s.sleep(150, token)
      const on = c.endsWith('=1')
      if (on && this.fault === 'modem_dead') return err()
      this.gnssOn = on
      if (!on) this.gnssUrc = 0
      return ok()
    }
    if (c === 'AT+CGNSPWR?') return ok(`+CGNSPWR: ${this.gnssOn ? 1 : 0}`)
    if (c.startsWith('AT+CGNSURC=')) { await s.sleep(80, token); this.gnssUrc = Number(c.split('=')[1]) || 0; return ok() }
    if (c === 'AT+CGNSINF') { await s.sleep(120, token); return ok(dev.gnss.buildUrcLine().replace('+UGNSINF:', '+CGNSINF:')) }
    return err()
  }

  /** 连续 2 次会话失败后的模组重启 */
  async resetModem (token) {
    this.state = 'WAIT_RDY'
    this.resetCount++
    this.log('tx', 'AT+RESET')
    await this.dev.sched.sleep(8000, token)
    this.log('urc', 'RDY')
    this.cfun = 0; this.cereg = 0; this.cgatt = 0; this.mqttState = 0; this.simState = 0; this.regAt = Infinity
    this.gnssOn = false; this.gnssUrc = 0
  }

  breakSession (reason) {
    if (this.state === 'ONLINE') { this.stats.lastError = reason; this.sessionBroken = reason }
  }

  /** 一次完整连接序列（19 步） */
  async runSession (token) {
    const dev = this.dev, s = dev.sched
    const step = async (name, cmd, opts = {}) => {
      this.phase = name
      this.stats.lastStep = name
      dev.emit('net', { step: name, cmd })
      return this.at(cmd, { token, ...opts })
    }
    const need = (r, name, detail) => { if (!r.ok) throw new SessionError(name, detail || r.lines.join(' ') || r.result) }
    this.state = 'CONNECTING'
    let synced = false
    for (let i = 0; i < 15 && !synced; i++) {
      this.phase = 'SYNC'
      synced = (await this.at('AT', { timeout: 3000, token })).ok
      if (!synced) await s.sleep(200, token)
    }
    if (!synced) throw new SessionError('SYNC', '检查 5V、CN2-5/6 接线、115200 8N1')
    await step('ECHO_OFF', 'ATE0')
    await step('CMEE', 'AT+CMEE=2', { tolerate: true })
    need(await step('IDENTITY', 'ATI'), 'IDENTITY')
    const ver = await step('VERSION', 'AT+CGMR')
    need(ver, 'VERSION')
    if (!/AirM2M_780EG|Air780EG/.test(ver.lines.join(' '))) throw new SessionError('VERSION', '固件身份不符')
    await step('MPUBEX_PROBE', 'AT+MPUBEX=?', { tolerate: true })
    need(await step('RADIO_ON', 'AT+CFUN=1', { timeout: 15000 }), 'RADIO_ON')
    const rc = await step('RADIO_CHECK', 'AT+CFUN?')
    if (rc.lines[0] !== '+CFUN: 1') throw new SessionError('RADIO_CHECK', '射频未开启')
    let sim = false
    for (let i = 0; i < 10 && !sim; i++) {
      const r = await step('SIM', 'AT+CPIN?')
      sim = r.ok
      if (!sim) await s.sleep(2000, token)
    }
    if (!sim) throw new SessionError('SIM', this.simState === 2 ? '未插 SIM 卡' : 'SIM 被锁')
    await step('CSQ', 'AT+CSQ', { tolerate: true })
    // 网络注册：每 3 s 轮询，总超时 120 s
    const t0 = s.now
    while (s.now - t0 < 120000) {
      const r = await step('CEREG', 'AT+CEREG?')
      const stat = Number((r.lines[0] || '').split(',').pop())
      if (stat === 1 || stat === 5) { this.cereg = stat; break }
      await s.sleep(3000, token)
    }
    if (this.cereg !== 1 && this.cereg !== 5) throw new SessionError('REGISTER', '网络注册超时')
    const t1 = s.now
    while (s.now - t1 < 120000) {
      const r = await step('CGATT', 'AT+CGATT?')
      if (r.lines[0] === '+CGATT: 1') break
      await s.sleep(3000, token)
    }
    if (this.cgatt !== 1) throw new SessionError('CGATT', '数据附着超时')
    await step('MQTT_CLOSE', 'AT+MDISCONNECT', { timeout: 5000, tolerate: true })
    await step('TCP_CLOSE', 'AT+MIPCLOSE', { timeout: 5000, tolerate: true })
    await step('MSGSET', 'AT+MQTTMSGSET=0', { timeout: 5000, tolerate: true })
    const link = dev.cfg.link
    need(await step('MCONFIG', `AT+MCONFIG="${link.clientId}","${link.username}","${link.password}"`, { timeout: 5000 }), 'MCONFIG')
    const tcp = await step('TCP_OPEN', `AT+MIPSTART="${link.host}","${link.port}"`, { timeout: 40000 })
    if (!tcp.ok) throw new SessionError('TCP_OPEN', 'CONNECT FAIL：检查 SIM 数据/APN、服务器主机端口')
    need(await step('SESSION', `AT+MCONNECT=1,${link.keepalive || 60}`, { timeout: 15000 }), 'SESSION')
    need(await step('SUBSCRIBE', `AT+MSUB="${link.topics.down}",1`, { timeout: 15000 }), 'SUBSCRIBE')
    need(await step('SUB_ACK_TOPIC', `AT+MSUB="${link.topics.ack}",1`, { timeout: 15000 }), 'SUB_ACK_TOPIC')
    this.state = 'ONLINE'
    this.phase = ''
    this.stats.sessions++
    this.pubFails = 0
    this.healthFails = 0
    dev.emit('net', { step: 'ONLINE', detail: `${link.host}:${link.port}` })
  }

  /** 模组主循环：启动 → 会话 → 健康检查 → 退避/重启 */
  async run (token) {
    const dev = this.dev, s = dev.sched
    this.token = token
    this.state = 'BOOT'
    this.cfun = 0; this.cereg = 0; this.cgatt = 0; this.mqttState = 0; this.simState = 0
    await s.sleep(5000, token)                     // BOOT_DELAY_MS：等模块就绪
    this.log('urc', 'RDY')
    while (!token.aborted) {
      try {
        await this.runSession(token)
        this.sessionFails = 0
        this.backoffMs = BACKOFF_FIRST
        while (!token.aborted && this.state === 'ONLINE' && !this.sessionBroken) {
          await s.sleep(30000, token)
          const a = await this.at('AT+CSQ', { timeout: 3000, token })
          const b = await this.at('AT+MQTTSTATU', { timeout: 3000, token })
          if (!a.ok || !b.ok || !dev.link.connected) {
            if (++this.healthFails >= 2 || !dev.link.connected) throw new SessionError('HEALTH', dev.link.connected ? '健康检查无应答' : '链路已关闭')
          } else this.healthFails = 0
        }
        if (this.sessionBroken) throw new SessionError('BROKEN', this.sessionBroken)
      } catch (e) {
        if (e instanceof AbortError) return
        this.sessionBroken = null
        this.stats.lastError = `${e.step || 'ERR'}: ${e.detail || e.message}`
        dev.emit('net', { step: 'FAIL', detail: this.stats.lastError, level: 'error' })
        await dev.link.disconnect()
        this.mqttState = 0
        this.sessionFails++
        if (this.sessionFails >= 2) {
          await this.resetModem(token)
          this.sessionFails = 0
          this.backoffMs = BACKOFF_FIRST
        } else {
          this.state = 'BACKOFF'
          dev.emit('net', { step: 'BACKOFF', detail: `${this.backoffMs / 1000} s 后重连` })
          await s.sleep(this.backoffMs, token)
          this.backoffMs = Math.min(BACKOFF_MAX, this.backoffMs * 2)
        }
      }
    }
  }

  /** GNSS URC 循环：+UGNSINF 每 gnssUrc 秒一条 */
  async urcLoop (token) {
    const dev = this.dev, s = dev.sched
    while (!token.aborted) {
      await s.sleep(Math.max(1, this.gnssUrc || 5) * 1000, token)
      if (this.gnssOn && this.gnssUrc > 0 && this.responds()) {
        const line = dev.gnss.buildUrcLine()
        this.log('urc', line)
        dev.gnss.onUrc(line)
      }
    }
  }

  /** 受控掉线（测试用）：关闭 TCP/MQTT，模拟网络或服务器断开 */
  async dropLink (token) {
    if (!this.powered) return
    if (this.busy) await this.dev.sched.sleep(50, token)
    this.log('tx', 'AT+MIPCLOSE')
    await this.dev.link.disconnect()
    this.log('urc', 'CLOSED')
    this.breakSession('受控掉线')
  }

  /** 12 V 断电：模组立即失电 */
  async powerOff () {
    this.token?.abort('power_off')
    this.state = 'OFF'
    this.phase = ''
    this.cfun = 0; this.cereg = 0; this.cgatt = 0; this.mqttState = 0; this.simState = 0
    this.gnssOn = false; this.gnssUrc = 0
    this.busy = false
    await this.dev.link.disconnect()
  }
}

export { SessionError }

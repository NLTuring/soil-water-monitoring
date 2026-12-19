// MQTT 链路（真实 TCP/TLS 连接）。重连策略由 Air780EG 状态机控制，这里只负责一次会话。
// 依据：MQTT 3.1.1、clean session、QoS 1、keepalive 60 s、非 retained（服务端强制 clean，retain 被抹除）。
import { EventEmitter } from 'node:events'
import mqtt from 'mqtt'

export class Link extends EventEmitter {
  constructor (cfg) {
    super()
    this.cfg = cfg
    this.client = null
    this.connected = false
    this.subscribed = false
    this.stats = { tx: 0, rx: 0, bytesTx: 0, bytesRx: 0, connects: 0, disconnects: 0, pubFails: 0 }
    this.lastError = ''
  }

  get url () { return this.cfg.mqttUrl }

  /** 建立会话：Promise 在收到 CONNACK 时兑现 */
  connect () {
    return new Promise((resolve, reject) => {
      let settled = false
      const opts = {
        clientId: this.cfg.clientId,
        username: this.cfg.username,
        password: this.cfg.password,
        protocolVersion: 4,
        clean: true,
        keepalive: this.cfg.keepalive || 60,
        reconnectPeriod: 0,            // 不自动重连：由模组状态机决定
        connectTimeout: 10000,
        reschedulePings: true,
        queueQoSZero: false,
      }
      if (this.cfg.tls) {
        if (this.cfg.tls.ca) opts.ca = this.cfg.tls.ca
        if (this.cfg.tls.cert) opts.cert = this.cfg.tls.cert
        if (this.cfg.tls.key) opts.key = this.cfg.tls.key
        opts.rejectUnauthorized = this.cfg.tls.rejectUnauthorized !== false
        if (this.cfg.tls.servername) opts.servername = this.cfg.tls.servername
      }
      let client
      try { client = mqtt.connect(this.cfg.mqttUrl, opts) } catch (e) { return reject(e) }
      const timer = setTimeout(() => fail(new Error('CONNECT_TIMEOUT')), 20000)
      const fail = e => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.lastError = String(e?.message || e)
        // 失败后客户端仍可能再抛 'error'（如 DNS 失败后的收尾），必须留一个空监听，否则进程会因未处理事件退出。
        client.removeAllListeners('error')
        client.on('error', () => {})
        try { client.end(true) } catch { /* 忽略 */ }
        reject(e)
      }
      client.once('connect', () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        this.client = client
        this.connected = true
        this.subscribed = false
        this.stats.connects++
        resolve()
      })
      client.on('error', e => {
        this.lastError = String(e?.message || e)
        if (!settled) return fail(e)
        if (this.listenerCount('error')) this.emit('error', e)      // 没有监听者时不抛，避免进程退出
      })
      client.on('close', () => {
        const was = this.connected
        this.connected = false
        this.subscribed = false
        if (was) { this.stats.disconnects++; this.emit('close') }
      })
      client.on('message', (topic, payload, packet) => {
        this.stats.rx++
        this.stats.bytesRx += payload.length
        this.emit('message', topic, payload, packet)
      })
    })
  }

  /** 订阅下行与回执主题（clean session 下每次重连都要重订） */
  subscribe (topics = [this.cfg.topics.down, this.cfg.topics.ack].filter(Boolean)) {
    return new Promise((resolve, reject) => {
      if (!this.client || !this.connected) return reject(new Error('NOT_CONNECTED'))
      topics = topics.filter(Boolean)
      const timer = setTimeout(() => reject(new Error('SUBACK_TIMEOUT')), 15000)
      this.client.subscribe(topics, { qos: 1 }, err => {
        clearTimeout(timer)
        if (err) return reject(err)
        this.subscribed = true
        resolve()
      })
    })
  }

  /** QoS 1 发布：Promise 在收到 PUBACK 后兑现 */
  publish (topic, payload, qos = 1) {
    return new Promise((resolve, reject) => {
      if (!this.client || !this.connected) { this.stats.pubFails++; return reject(new Error('NOT_CONNECTED')) }
      const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8')
      const timer = setTimeout(() => { this.stats.pubFails++; reject(new Error('PUBACK_TIMEOUT')) }, 15000)
      this.client.publish(topic, data, { qos, retain: false }, err => {
        clearTimeout(timer)
        if (err) { this.stats.pubFails++; return reject(err) }
        this.stats.tx++
        this.stats.bytesTx += data.length
        resolve()
      })
    })
  }

  async disconnect () {
    const client = this.client
    this.client = null
    const was = this.connected
    this.connected = false
    this.subscribed = false
    if (!client) return
    await new Promise(resolve => { try { client.end(true, {}, resolve) } catch { resolve() } })
    if (was) this.stats.disconnects++
  }
}

// 五插针土壤多参数变送器（RS485 / Modbus RTU）模型。
// 依据：station_probe.c —— 4800 8N1、从站地址 1、功能码 03、起始 0x0000、长度 4；
//       应答 13 字节：01 03 08 [含水率][温度][EC][pH] CRClo CRChi；异常帧 5 字节：01 83 code CRC。
// 寄存器：0x0000 体积含水率 ÷10（%）；0x0001 温度 int16 ÷10（℃）；0x0002 EC 原值（µS/cm）；0x0003 pH ÷10。
import { gauss } from './core.js'

export const PROBE_ERRORS = [
  { code: 0, key: 'OK', cn: '探针正常' },
  { code: 1, key: 'TIMEOUT', cn: '探针超时' },
  { code: 2, key: 'CRC', cn: '探针校验失败' },
  { code: 3, key: 'LENGTH', cn: '探针数据长度异常' },
  { code: 4, key: 'HEADER', cn: '探针报文头异常' },
  { code: 5, key: 'UART', cn: '探针串口异常' },
  { code: 6, key: 'FRAME_GAP', cn: '探针报文中断' },
  { code: 7, key: 'TX_TIMEOUT', cn: '探针发送超时' },
  { code: 8, key: 'EXCEPTION', cn: '探针返回异常' },
]
export const probeError = code => PROBE_ERRORS[code] || { code, key: 'UNKNOWN', cn: '未知错误' }
export const probeErrorByKey = key => PROBE_ERRORS.find(e => e.key === key) || PROBE_ERRORS[0]

/** Modbus CRC-16（多项式 0xA001，初值 0xFFFF），返回低字节在前的 16 位值 */
export function crc16 (buf) {
  let crc = 0xFFFF
  for (const b of buf) {
    crc ^= b
    for (let i = 0; i < 8; i++) crc = (crc & 1) ? ((crc >> 1) ^ 0xA001) : (crc >> 1)
  }
  return crc & 0xFFFF
}
function withCrc (body) {
  const b = Buffer.concat([body, Buffer.alloc(2)])
  const crc = crc16(body)
  b[body.length] = crc & 0xFF
  b[body.length + 1] = (crc >> 8) & 0xFF
  return b
}
export const REQUEST = withCrc(Buffer.from([0x01, 0x03, 0x00, 0x00, 0x00, 0x04]))

export function encodeResponse (v) {
  const body = Buffer.alloc(11)
  body[0] = 0x01; body[1] = 0x03; body[2] = 0x08
  body.writeUInt16BE(v.water_x10 & 0xFFFF, 3)
  body.writeUInt16BE(v.temp_x10 & 0xFFFF, 5)
  body.writeUInt16BE(v.ec & 0xFFFF, 7)
  body.writeUInt16BE(v.ph_x10 & 0xFFFF, 9)
  return withCrc(body)
}
export const encodeException = (code = 0x02) => withCrc(Buffer.from([0x01, 0x83, code]))

/** 设备侧解析：返回 { error, water_x10, temp_x10, ec, ph_x10 }；error 为 PROBE_ERRORS 的 code */
export function parseResponse (frame) {
  const bad = error => ({ error, water_x10: 0, temp_x10: 0, ec: 0, ph_x10: 0 })
  if (!frame || frame.length === 0) return bad(1)
  const crcOk = (b, n) => crc16(b.subarray(0, n)) === (b[n] | (b[n + 1] << 8))
  if (frame.length === 5) {
    if (!crcOk(frame, 3)) return bad(2)
    if (frame[0] !== 0x01 || frame[1] !== 0x83) return bad(4)
    return bad(8)
  }
  if (frame.length !== 13) return bad(3)
  if (!crcOk(frame, 11)) return bad(2)
  if (frame[0] !== 0x01 || frame[1] !== 0x03 || frame[2] !== 0x08) return bad(4)
  return {
    error: 0,
    water_x10: frame.readUInt16BE(3),
    temp_x10: frame.readInt16BE(5),
    ec: frame.readUInt16BE(7),
    ph_x10: frame.readUInt16BE(9),
  }
}

export const hex = buf => buf ? buf.toString('hex').replace(/(..)/g, '$1 ').trim() : ''

/** 变送器模型：把环境真值量化成寄存器值，并可注入 8 类故障 */
export class ProbeModel {
  constructor () {
    this.fault = 'none'        // none | TIMEOUT | CRC | LENGTH | HEADER | UART | FRAME_GAP | TX_TIMEOUT | EXCEPTION
    this.faultRate = 0         // 随机故障概率（0..1），随机时在 1..8 中抽取
    this.noise = 1             // 测量噪声倍数
    this.powered = true        // 隔离 12 V 是否供电
  }

  /** 量化 + 测量噪声 */
  measure (truth) {
    const n = this.noise
    const q = (v, step) => Math.round(v / step) * step
    const temp = q(truth.temperature_c + gauss() * 0.12 * n, 0.1)
    const water = q(truth.moisture_pct + gauss() * 0.25 * n, 0.1)
    const ec = Math.round(truth.ec_us_cm + gauss() * 6 * n)
    const ph = q(truth.ph + gauss() * 0.04 * n, 0.1)
    return {
      temp_x10: Math.max(-400, Math.min(800, Math.round(temp * 10))),
      water_x10: Math.max(0, Math.min(1000, Math.round(water * 10))),
      ec: Math.max(0, Math.min(20000, ec)),
      ph_x10: Math.max(0, Math.min(140, Math.round(ph * 10))),
    }
  }

  /** 一次完整事务：返回 { request, response, parsed, ms } */
  transact (truth) {
    const request = REQUEST
    let fault = this.fault
    if (!this.powered) fault = 'TIMEOUT'
    else if (fault === 'none' && this.faultRate > 0 && Math.random() < this.faultRate) {
      fault = PROBE_ERRORS[1 + Math.floor(Math.random() * 8)].key
    }
    const values = this.measure(truth)
    let response = encodeResponse(values)
    switch (fault) {
      case 'TIMEOUT': response = null; break
      case 'UART': response = null; break
      case 'FRAME_GAP': response = null; break
      case 'TX_TIMEOUT': response = null; break
      case 'CRC': response = Buffer.from(response); response[11] ^= 0xFF; break
      case 'LENGTH': response = response.subarray(0, 12); break
      case 'HEADER': { const b = Buffer.from(response); b[1] = 0x04; const c = crc16(b.subarray(0, 11)); b[11] = c & 0xFF; b[12] = c >> 8; response = b; break }
      case 'EXCEPTION': response = encodeException(0x02); break
      default: break
    }
    const parsed = parseResponse(response)
    if (fault === 'UART') parsed.error = 5
    if (fault === 'FRAME_GAP') parsed.error = 6
    if (fault === 'TX_TIMEOUT') parsed.error = 7
    // 4800 8N1：每字节约 2.08 ms；请求 8 字节 + 应答 13 字节 + 变送器处理与方向切换
    const ms = response ? 60 + (request.length + response.length) * 2.08 : 500
    return { request, response, parsed, ms: Math.round(ms), fault }
  }
}

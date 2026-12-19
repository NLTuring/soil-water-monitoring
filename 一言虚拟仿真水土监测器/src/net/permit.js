// R2 许可扩展（设备侧）：V/v 许可选择与 G/g/e 许可请求。
// 依据：云端 lib/gnss-codec.js（帧格式）与 lib/permit-control.js、lib/permit-ledger.js（服务端处理）。
//   · 握手确认（K）之后设备先发 V 提议（20 字节），服务端回 v 选择（24 字节，含提议的上行序号）；
//     设备在 10 秒内回 V 确认（28 字节，带提议序号与选择的下行序号），服务端回 v 并记 selection_confirmed。
//   · 远程定位命令 L 在许可模式下必须走 G：先 query（QUERY_FIRST），再 reserve 取得许可号 n，
//     定位事件号 = n 的十六进制 + "-1"，观测完成并上报后再 confirm 绑定；结果 S 帧的 task_id 必须是已绑定的 n。
//     绑定之前不得上报 L 的中间态（ACCEPTED/RUNNING），否则服务端判 RESULT_MAPPING 并停控。
//   · 本服务端版本只接受 mode=0（等网，不带观测时间与摘要）；source=3（远程）时必须带命令号。
export const OP = Object.freeze({ reserve: 1, query: 2, confirm: 3, cancel: 4 })
export const STATE = Object.freeze({ absent: 0, reserved: 1, bound: 2, cancelled: 3 })
export const REASONS = ['QUERY_FIRST', 'IDENTITY_CONFLICT', 'NUMBER_MISMATCH', 'COMMAND_CONFLICT',
  'NO_SENT_L', 'NO_GRANT', 'TOO_LATE', 'REVIEW', 'EXPIRED', 'EXHAUSTED', 'CLOCK']
export const eventId = n => (n >>> 0).toString(16).padStart(8, '0') + '-1'
const validMask = caps => caps === 1 || caps === 3
const validEpoch = epoch => typeof epoch === 'string' && /^[a-f0-9]{32}$/.test(epoch) && !/^0+$/.test(epoch)

/** V 提议：'V', ver=1, suite=1, caps, epoch[16] */
export function offer (epoch, caps) {
  if (!validMask(caps) || !validEpoch(epoch)) throw new Error('OFFER')
  return Buffer.concat([Buffer.of(86, 1, 1, caps), Buffer.from(epoch, 'hex')])
}

/** V 确认：提议 20 字节 + 提议的上行序号 + 选择的下行序号 */
export function confirmation (epoch, selected, offerUp, selectionDown) {
  const b = Buffer.alloc(28)
  b.set(offer(epoch, selected))
  b.writeUInt32LE(offerUp >>> 0, 20)
  b.writeUInt32LE(selectionDown >>> 0, 24)
  return b
}

/** G 许可请求（73 字节）：'G', ver=1, verb, mode=0, source, epoch[16], local, cmd, n, requested_utc=0, captured_utc=0, 摘要全零 */
export function grantRequest ({ verb, source, epoch, local, cmd = 0, n = 0 }) {
  if (!Object.values(OP).includes(verb) || ![1, 2, 3].includes(source) || !validEpoch(epoch)) throw new Error('G_FORMAT')
  if (!Number.isInteger(local) || local < 1 || local >= 0xffffffff) throw new Error('G_IDENTITY')
  if (source === 3 ? !(cmd > 0) : cmd !== 0) throw new Error('G_IDENTITY')
  const b = Buffer.alloc(73)
  b.set([71, 1, verb, 0, source])
  Buffer.from(epoch, 'hex').copy(b, 5)
  b.writeUInt32LE(local >>> 0, 21)
  b.writeUInt32LE(cmd >>> 0, 25)
  b.writeUInt32LE(n >>> 0, 29)
  return b
}

/** v 选择应答（24 字节） */
export function parseSelectionReply (b) {
  if (!Buffer.isBuffer(b) || b.length !== 24 || b[0] !== 118 || b[1] !== 1 || b[2] !== 1 || !validMask(b[3])) throw new Error('SELECTION_REPLY')
  const epoch = b.toString('hex', 4, 20)
  if (!validEpoch(epoch)) throw new Error('SELECTION_REPLY')
  return { selected: b[3], epoch, up: b.readUInt32LE(20) }
}

/** g 许可应答 / e 许可错误（20 字节）：type, ver=1, verb, status|code, local, cmd, n, 本帧下行序号 */
export function parseGrantReply (b) {
  if (!Buffer.isBuffer(b) || b.length !== 20 || b[1] !== 1 || (b[0] !== 103 && b[0] !== 101)) throw new Error('GRANT_REPLY')
  return {
    error: b[0] === 101, verb: b[2], code: b[3],
    local: b.readUInt32LE(4), cmd: b.readUInt32LE(8), n: b.readUInt32LE(12), seq: b.readUInt32LE(16),
  }
}

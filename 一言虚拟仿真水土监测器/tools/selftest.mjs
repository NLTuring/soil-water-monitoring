// 协议与格式自检（不联网、不起服务）。与项目内公开夹具/向量逐字节比对：
//   · A3 帧：云端 tools/r2-fixture.mjs 的 statusBody()/up()/fixed[]，以及 lib/photo-https.js 的签名函数
//   · S1 报文：整机联调方案与端云接口.md 的真实示例与回执样例
//   · 探针：手册示例 01 03 08 02 92 FF 9B 03 E8 00 38 57 B6 → 65.8 % / −10.1 ℃ / 1000 µS/cm / pH 5.6
//   · GNSS：+UGNSINF 21 字段解析与选点；TF：WSL1 / W3P1 / 配置页 / 双扇区日志
// 用法：node tools/selftest.mjs
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { createHash, randomBytes } from 'node:crypto'
import { crc32 } from 'node:zlib'
import jpeg from 'jpeg-js'
import { seal, open, buildStatus, parseStatus, buildDown, parseDown, CAP, CODE, FLAG } from '../src/net/a3.js'
import { photoSignature, padJpeg, CHUNK } from '../src/net/photo.js'
import { sampleFrame, parseS1Ack, parseCapAck, errorString } from '../src/sim/uploader.js'
import { REQUEST, encodeResponse, parseResponse, crc16, ProbeModel } from '../src/sim/probe.js'
import { parseUrc, pickCenter } from '../src/sim/gnss.js'
import { TfCard } from '../src/sim/tf.js'
import { Camera, FRAME_BYTES, REAL_FRAME_BYTES } from '../src/sim/camera.js'
import { Environment } from '../src/sim/env.js'
import { Screen } from '../src/sim/screen.js'
import { DeviceClock } from '../src/sim/core.js'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const WS = path.join(path.dirname(ROOT), '云端服务器', 'ws-monitor')
const results = []
const check = async (name, fn) => {
  try { const detail = await fn(); results.push({ name, ok: true, detail }) } catch (e) { results.push({ name, ok: false, detail: e.message }) }
}
const importWs = rel => import(pathToFileURL(path.join(WS, rel)).href)

// ---------- A3 帧 ----------
let fixture = null, photoSig = null
await check('A3：与云端夹具 statusBody()/up()/fixed[] 逐字节一致', async () => {
  fixture = await importWs('tools/r2-fixture.mjs')
  const { device, key, epoch, start, config, statusBody, up, fixed, bytes } = fixture
  const salt = bytes(32)
  const mine = buildStatus({ caps: 15, flags: 3, clock_source: 1, utc: start, boot_id: 0x12345678, state_epoch: epoch, config, command_id: 0, code: 0, reason: 0, last_command_id: 100, uploaded_id: 90, challenge: null })
  assert.ok(mine.equals(statusBody()), 'S 帧明文不一致')
  assert.equal(up(salt, 1), seal(device, key, salt, 1, mine, true), '上行封装不一致')
  const challenge = bytes(64).toString('hex')
  assert.equal(up(salt, 2, { challenge }), seal(device, key, salt, 2, buildStatus({ caps: 15, flags: 3, clock_source: 1, utc: start, boot_id: 0x12345678, state_epoch: epoch, config, command_id: 0, code: 0, reason: 0, last_command_id: 100, uploaded_id: 90, challenge }), true), '回显挑战帧不一致')
  // fixed[0] 是上行 hello 帧（自带头部 salt），其余为下行帧
  const hello = open(device, key, fixed[0])
  const hs = parseStatus(hello.plain)
  assert.equal(hello.seq, 1)
  assert.deepEqual({ caps: hs.caps, flags: hs.flags, clock: hs.clock_source, utc: hs.utc, boot: hs.boot_id, epoch: hs.state_epoch, last: hs.last_command_id, up: hs.uploaded_id, ch: hs.challenge }, { caps: 15, flags: 3, clock: 1, utc: start, boot: 0x12345678, epoch, last: 100, up: 90, ch: '0'.repeat(32) })
  assert.deepEqual(hs.config, { version: 7, sample_s: 30, upload_min: 20, dark_s: 120, brightness: 80, minute: [480, 960] })
  const b = parseDown(open(device, key, fixed[1], salt).plain)
  assert.deepEqual({ op: b.op, challenge: b.challenge, server_utc: b.server_utc }, { op: 'B', challenge: bytes(64).toString('hex'), server_utc: start })
  const k2 = parseDown(open(device, key, fixed[2], salt).plain)
  assert.deepEqual(k2, { op: 'K', ack_up_seq: 2, actual_version: 7, command_id: 0 })
  const c = parseDown(open(device, key, fixed[3], salt).plain)
  assert.equal(c.op, 'C'); assert.equal(c.command_id, 101); assert.equal(c.base_version, 7); assert.deepEqual(c.config, { sample_s: 10, upload_min: 1, minute: [480, 960] })
  const k4 = parseDown(open(device, key, fixed[4], salt).plain)
  assert.deepEqual(k4, { op: 'K', ack_up_seq: 3, actual_version: 8, command_id: 101 })
  return `S 帧 100 字节、上行 ${up(salt, 1).length} 字符；hello/B/K/C/K 五帧解封一致`
})

await check('A3：下行封装与解析互逆（含 C 帧未用时段 0xFFFF）', async () => {
  const { device, key } = fixture
  const salt = randomBytes(16)
  for (const p of [
    { op: 'B', challenge: randomBytes(16).toString('hex'), server_utc: 1797341476 },
    { op: 'K', ack_up_seq: 7, actual_version: 3, command_id: 0 },
    { op: 'Q', command_id: 0xfffffff0 },
    { op: 'L', expiry: 100, command_id: 55 }, { op: '1', expiry: 100, command_id: 56 }, { op: '4', expiry: 100, command_id: 57 },
    { op: 'C', expiry: 100, command_id: 58, base_version: 2, config: { sample_s: 3600, upload_min: 120, minute: [0, 1439] } },
    { op: 'C', expiry: 100, command_id: 59, base_version: 2, config: { sample_s: 10, upload_min: 1, minute: [] } },
  ]) {
    const plain = buildDown(p)
    const wire = seal(device, key, salt, 9, plain, false)
    assert.ok(wire.length <= 63)
    assert.deepEqual(parseDown(open(device, key, wire, salt).plain), { ...p, ...(p.op === 'C' ? { config: p.config } : {}) })
  }
  return 'B/K/Q/L/1/4/C 全部往返一致'
})

await check('A3：S 帧自检拒绝不合规组合', async () => {
  const base = () => ({ caps: 15, flags: 3, clock_source: 1, utc: 1, boot_id: 1, state_epoch: 'ab'.repeat(16), config: { version: 1, sample_s: 30, upload_min: 20, dark_s: 120, brightness: 80, minute: [480] }, last_command_id: 5 })
  const bad = [
    ['command_id≠0 但 code=0', { command_id: 9, command_op: 'L', code: 0 }],
    ['探测应答缺 code=12', { command_id: 0xffffffff, command_op: null, code: 1 }],
    ['C 帧带 task_id', { command_id: 9, command_op: 'C', code: 2, applied_version: 1, task_id: 3 }],
    ['L 帧 DONE 缺 task_id', { command_id: 9, command_op: 'L', code: 2, gps_progress: 12 }],
    ['四拍 DONE 未存满', { command_id: 9, command_op: '4', code: 2, task_id: 1, photo_count: 4, saved_mask: 7 }],
    ['非 L 帧带 gps_progress', { command_id: 9, command_op: '1', code: 8, task_id: 1, photo_count: 1, gps_progress: 3 }],
    ['时段非严格升序', { config: { version: 1, sample_s: 30, upload_min: 20, dark_s: 120, brightness: 80, minute: [480, 480] } }],
    ['水位低于命令号', { command_id: 9, command_op: 'L', code: 8, task_id: 1, last_command_id: 4 }],
  ]
  for (const [name, patch] of bad) assert.throws(() => parseStatus(buildStatus({ ...base(), ...patch })), undefined, name)
  parseStatus(buildStatus({ ...base(), command_id: 0xffffffff, command_op: null, code: CODE.UNKNOWN, task_id: 0, last_command_id: 5 }))
  parseStatus(buildStatus({ ...base(), command_id: 9, command_op: 'L', code: 8, task_id: 1, gps_progress: 5, last_command_id: 9 }))
  parseStatus(buildStatus({ ...base(), command_id: 9, command_op: '1', code: 2, task_id: 1, photo_count: 1, saved_mask: 1, last_command_id: 9 }))
  return `${bad.length} 种违规组合全部被拒`
})

await check('A3：篡改密文解封失败（A3_AUTH）', async () => {
  const { device, key } = fixture
  const salt = randomBytes(16)
  const wire = seal(device, key, salt, 1, Buffer.from('S'), true)
  const tampered = wire.slice(0, -2) + (wire.slice(-2) === 'AA' ? 'AB' : 'AA')
  assert.throws(() => open(device, key, tampered), e => e.code === 'A3_AUTH')
  assert.throws(() => open(device, key, 'A3.invalid'), e => e.code === 'A3_FRAME')
  return '解封失败与格式错误均按预期拒绝'
})

await check('照片签名：与云端 photoRequestSignature 一致', async () => {
  const mod = await importWs('lib/photo-https.js')
  photoSig = mod.photoRequestSignature
  const args = { key: randomBytes(32), device: 'ws_dev_demo', stateEpoch: 'ab'.repeat(16), mediaEpoch: 'cd'.repeat(16), timestamp: 1797341476, method: 'POST', path: '/v1/photos/0123456789abcdef0123456789abcdef/chunk', body: randomBytes(1008), offset: '1008', chunkSha256: createHash('sha256').update('x').digest('hex') }
  assert.equal(photoSignature(args), photoSig(args))
  const init = { ...args, path: '/v1/photos/init', body: Buffer.from('{"v":1}'), offset: undefined, chunkSha256: undefined }
  assert.equal(photoSignature(init), photoSig(init))
  return 'init 与 chunk 两种签名一致'
})

// ---------- S1 ----------
await check('S1：样本帧键序、范围与故障帧', async () => {
  const ok = sampleFrame('ws_dev_demo', { boot: 0xab120007, seq: 1, utc: 1797120000, uptime_ms: 3000, temp_x10: 225, water_x10: 0, ec: 375, ph_x10: 67, error: 0 }, 'ab12000700000001', 0, 40)
  assert.equal(JSON.stringify(ok), '{"v":1,"device_id":"ws_dev_demo","boot_id":"ab120007","seq":1,"batch":"ab12000700000001","slot":0,"total":40,"sampled_at":1797120000,"uptime_ms":3000,"valid":true,"temperature_c":22.5,"moisture_pct":0,"ec_us_cm":375,"ph":6.7}')
  const bad = sampleFrame('ws_dev_demo', { boot: 1, seq: 2, utc: 1797120030, uptime_ms: 33000, temp_x10: 0, water_x10: 0, ec: 0, ph_x10: 0, error: 1 }, 'ab12000700000001', 1, 40)
  assert.equal(JSON.stringify(bad), '{"v":1,"device_id":"ws_dev_demo","boot_id":"00000001","seq":2,"batch":"ab12000700000001","slot":1,"total":40,"sampled_at":1797120030,"uptime_ms":33000,"valid":false,"error":"probe_1"}')
  const unset = sampleFrame('ws_dev_demo', { boot: 1, seq: 3, utc: 0, uptime_ms: 5000, temp_x10: 200, water_x10: 300, ec: 400, ph_x10: 70, error: 0 }, '0000000100000003', 0, 1)
  assert.equal(unset.time_valid, false)
  assert.equal(unset.sampled_at, 0)
  for (const f of [ok, bad, unset]) assert.ok(Buffer.byteLength(JSON.stringify(f)) <= 320, '超过 320 字节')
  assert.equal(errorString(9), 'range')
  return '有效/故障/未校时三种样本均符合约束且 ≤320 字节'
})

await check('S1：回执解析严格性（真实样例）', async () => {
  const a = parseS1Ack('S1:ab12000700000001:40:38:38:7fffffff7f', 'ab12000700000001', 40)
  assert.deepEqual({ saved: a.saved, valid: a.valid }, { saved: 38, valid: 38 })
  assert.equal(a.bits & 1n, 1n)
  assert.equal((a.bits >> 7n) & 1n, 0n)
  assert.equal((a.bits >> 39n) & 1n, 0n)   // 文档：缺 slot 7 与 39
  const zero = parseS1Ack('S1:0000000000000001:6:0:0:0000000000', '0000000000000001', 6)
  assert.equal(zero.saved, 0)
  for (const t of [
    'S1:ab12000700000001:40:38:38:7fffffff7f ', 'S1:ab12000700000001:40:38:38:7fffffff7', 'S1:ab12000700000001:40:39:38:7fffffff7f',
    'S1:ab12000700000001:41:38:38:7fffffff7f', 'S1:ab12000700000001:40:38:38:7fffffff80', 'S1:ab12000700000001:40:038:38:7fffffff7f',
    'S1:ab12000700000002:40:38:38:7fffffff7f', 'S1:ab12000700000001:40:38:38:7fffffff7f:1',
  ]) assert.equal(parseS1Ack(t, 'ab12000700000001', 40), null, t)
  assert.deepEqual(parseCapAck('S1_CAP:ws_dev_demo:40:320', 'ws_dev_demo'), { max: 40, bytes: 320 })
  assert.equal(parseCapAck('S1_CAP:ws_dev_demo:20:320', 'ws_dev_demo'), null)
  assert.equal(parseCapAck('S1_CAP:ws_dev_other:40:320', 'ws_dev_demo'), null)
  return '真实样例解析正确，8 种不合规回执被拒'
})

// ---------- 探针 ----------
await check('探针：请求帧与手册示例解析', async () => {
  assert.equal(REQUEST.toString('hex'), '0103000000044409')
  const manual = Buffer.from('0103080292ff9b03e80038 57b6'.replace(/ /g, ''), 'hex')
  const p = parseResponse(manual)
  assert.deepEqual({ e: p.error, w: p.water_x10, t: p.temp_x10, ec: p.ec, ph: p.ph_x10 }, { e: 0, w: 658, t: -101, ec: 1000, ph: 56 })
  assert.equal(crc16(manual.subarray(0, 11)), 0xb657)
  const pm = new ProbeModel()
  const r = pm.transact({ temperature_c: 22.5, moisture_pct: 30.0, ec_us_cm: 420, ph: 6.8 })
  assert.equal(r.response.length, 13)
  assert.equal(parseResponse(r.response).error, 0)
  for (const [fault, code] of [['TIMEOUT', 1], ['CRC', 2], ['LENGTH', 3], ['HEADER', 4], ['UART', 5], ['FRAME_GAP', 6], ['TX_TIMEOUT', 7], ['EXCEPTION', 8]]) {
    pm.fault = fault
    assert.equal(pm.transact({ temperature_c: 20, moisture_pct: 20, ec_us_cm: 100, ph: 7 }).parsed.error, code, fault)
  }
  return '请求帧 01 03 00 00 00 04 44 09；8 类故障码全部命中'
})

// ---------- GNSS ----------
await check('GNSS：+UGNSINF 21 字段解析与选点', async () => {
  const fix = parseUrc('+UGNSINF: 1,1,20261129083015.000,30.259100,120.130200,12.5,0.00,0.0,3,,1.20,1.50,0.90,,,8,14,0,,42,3.5')
  assert.deepEqual(fix, { ok: true, fix: true, utc: '20261129083015', lat_e6: 30259100, lon_e6: 120130200, hdop_x100: 120, sats_used: 8 })
  assert.deepEqual(parseUrc('+UGNSINF: ' + ['1', '0', '20261129083015.000', '', '', '', '', '', '2', '', '1.50', '2.00', '1.20', '', '', '0', '0', '0', '', '0', '0'].join(',')), { ok: true, fix: false })
  for (const bad of [
    '+UGNSINF: 1,1,20261129083015.000,30.259100,120.130200,12.5,0.00,0.0,2,,1.20,1.50,0.90,,,8,14,0,,42,3.5',   // 非 3D
    '+UGNSINF: 1,1,20261129083015.000,30.259100,120.130200,12.5,0.00,0.0,3,,1.20,1.50,0.90,,,3,14,0,,42,3.5',   // 卫星 <4
    '+UGNSINF: 1,1,20261129083015.000,30.259100,120.130200,12.5,0.00,0.0,3,,0.00,1.50,0.90,,,8,14,0,,42,3.5',   // HDOP=0
    '+UGNSINF: 1,1,20261129083015.000,30.259100,120.130200,12.5,0.00,0.0,3,,1.20,1.50,0.90,,,8,14,0,,42,3.5,9', // 22 字段
    '+UGNSINF: 1,1,20261129083015.000,30.259100,120.130200,12.5,0.00,0.0,3,,1.20,1.50,0.90,,,8,14,0,,42',        // 20 字段
  ]) assert.equal(parseUrc(bad).ok, false, bad)
  const obs = [
    { utc: '1', lat_e6: 30259100, lon_e6: 120130200, hdop_x100: 120, sats_used: 8 },
    { utc: '2', lat_e6: 30259180, lon_e6: 120130260, hdop_x100: 110, sats_used: 9 },
    { utc: '3', lat_e6: 30259040, lon_e6: 120130150, hdop_x100: 150, sats_used: 7 },
    { utc: '4', lat_e6: 30259250, lon_e6: 120130300, hdop_x100: 130, sats_used: 8 },
  ]
  // 1 号与 2 号到中位中心等距，按固件规则取 HDOP 更小者（2 号 110 < 1 号 120）
  assert.equal(pickCenter(obs).utc, '2')
  const skew = [{ utc: 'a', lat_e6: 30259100, lon_e6: 120130200, hdop_x100: 300, sats_used: 8 }, { utc: 'b', lat_e6: 30259120, lon_e6: 120130210, hdop_x100: 400, sats_used: 8 }, { utc: 'c', lat_e6: 30259500, lon_e6: 120130900, hdop_x100: 100, sats_used: 8 }]
  assert.equal(pickCenter(skew).utc, 'b')
  return '定/未定/忽略判定正确；中位中心选点命中最近观测'
})

// ---------- TF ----------
await check('TF：WSL1 / W3P1 / 配置页 / 双扇区日志', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yiyan-tf-'))
  const tf = new TfCard(dir, 'ws_dev_demo')
  assert.ok(tf.mount().ok)
  const rec = { boot: 0xab120007, seq: 1, utc: 1797120000, uptime_ms: 3000, temp_x10: 225, water_x10: 300, ec: 375, ph_x10: 67, error: 0 }
  const r = tf.appendSample(rec)
  assert.ok(r.ok)
  const back = tf.readRecent(1)[0]
  assert.deepEqual({ boot: back.boot, seq: back.seq, utc: back.utc, t: back.temp_x10, w: back.water_x10, ec: back.ec, ph: back.ph_x10 }, { boot: 0xab120007, seq: 1, utc: 1797120000, t: 225, w: 300, ec: 375, ph: 67 })
  const raw = fs.readFileSync(tf.logFile())
  assert.equal(raw.length, 512)
  assert.equal(raw.toString('ascii', 0, 4), 'WSL1')
  assert.equal(crc32(raw.subarray(0, 508)) >>> 0, raw.readUInt32LE(508))
  assert.ok(tf.saveConfig({ version: 3, sample_s: 10, upload_min: 1, dark_s: 60, brightness: 60, count: 2, minute: [480, 960, 0, 0], nextId: 0, boot: 1 }).ok)
  const page = tf.loadConfig()
  assert.equal(page.version, 3); assert.equal(page.sample_s, 10); assert.deepEqual(page.minute.slice(0, 2), [480, 960])
  assert.ok(tf.appendAck({ kind: 1, queue: 0, boot: 1, seq: 1, total: 2, valid: 2, bitmap: Buffer.alloc(40) }).ok)
  const journal = tf.replayAck()
  assert.equal(journal.length, 1); assert.equal(journal[0].kind, 1)
  assert.equal(fs.statSync(tf.ackFile()).size, 1024, '双扇区写入')
  const jpegBuf = Buffer.from(jpeg.encode({ data: Buffer.alloc(64 * 48 * 4, 200), width: 64, height: 48 }, 80).data)
  const ph = tf.savePhoto({ id: 0x5b, group: 7, slot: 1, attempt: 0, jpeg: jpegBuf, utc: 1797341476 })
  assert.ok(ph.ok)
  const idx = fs.readFileSync(path.join(dir, 'W3PHOTO', '0000005B.IDX'))
  assert.equal(idx.toString('ascii', 0, 4), 'W3P1')
  assert.equal(idx.readUInt32LE(4), 7); assert.equal(idx.readUInt32LE(8), 1); assert.equal(idx.readUInt32LE(24), 0x5b)
  assert.equal(crc32(idx.subarray(0, 28)) >>> 0, idx.readUInt32LE(28))
  assert.equal(tf.listPhotos()[0].id, 0x5b)
  fs.rmSync(dir, { recursive: true, force: true })
  return '样本/配置/迁移/照片四类文件落盘并可回读'
})

// ---------- 相机 ----------
await check('相机：1280×960 JPEG、帧长上限与补齐、缩略图', async () => {
  const dev = { env: new Environment({}), clock: new DeviceClock() }
  dev.clock.set(1797341476, 'RTC')
  const cam = new Camera(dev)
  const frame = cam.renderFrame(0)
  assert.equal(frame.rgba.length, 1280 * 960 * 4)
  assert.equal(frame.source, 'procedural')
  let jpg = frame.jpeg
  let level = 0
  while (jpg.length > FRAME_BYTES && level < 4) { level++; jpg = cam.renderFrame(level).jpeg }
  assert.ok(jpg.length <= FRAME_BYTES, `画质档 ${level} 仍超过 ${FRAME_BYTES}`)
  const padded = padJpeg(jpg, REAL_FRAME_BYTES)
  assert.equal(padded.length, REAL_FRAME_BYTES)
  const decoded = jpeg.decode(padded, { useTArray: true, maxMemoryUsageInMB: 512 })
  assert.equal(decoded.width, 1280); assert.equal(decoded.height, 960)
  const thumb = cam.thumbnail(frame.rgba)
  const t = jpeg.decode(thumb, { useTArray: true })
  assert.equal(t.width, 160); assert.equal(t.height, 120)
  assert.equal(Math.ceil(REAL_FRAME_BYTES / CHUNK), 110, '实机帧长对应 110 个分块')
  return `画质档 ${level}：${jpg.length} B → 补齐 ${padded.length} B，可完整解码`
})

// ---------- 界面 ----------
await check('界面：17 个页面均可构建且为 12 行', async () => {
  const dev = {
    sched: { now: 0 }, clock: new DeviceClock(), cfg: { dark_s: 120 }, state: { version: 1, sample_s: 30, upload_min: 20, dark_s: 120, brightness: 80, count: 2, minute: [480, 960, 0, 0] },
    lastSample: { seq: 5, boot: 1, utc: 1797120000, uptime_ms: 3000, temp_x10: 225, water_x10: 300, ec: 375, ph_x10: 67, error: 0 },
    prevRecord: { boot: 1, seq: 4, ok: true }, ramQueue: [], lost: 0,
    tf: { mounted: true, stats: { saved: 12 }, totalSamples: () => 12, listPhotos: () => [] },
    upload: { queue: 0, sent: 0, hint: () => 'S1 READY' },
    air: { lcdState: () => 'ONLINE' }, gnss: { state: 'IDLE', statusCn: '待定位', progress: 0, last: null, offWarn: false, outbox: 0, stats: { acks: 0, frames: 0 } },
    power: { mv: 12000, ma: 80, valid: true }, health: { boot: 1, late_ms: 0, missed: 0, lost: 0, save_ms: 1, mount_ms: 2, ui_ms: 1, air_gap_ms: 30000, overflow: 0, uart_errors: 0 },
    camera: { statusCn: '相机待机', lastShot: null, album: () => [], thumbs: new Map(), busy: false, queue: [] },
    probeErrorCn: () => '探针超时', readHistory: () => null, findByTime: () => null, requestPhoto: () => ({ ok: true }), requestLocate: () => ({ ok: true }), requestUpload: () => ({ ok: true }),
    setConfig: () => ({ ok: true }), setDailyTime: () => ({ ok: true }), setClock: () => ({ ok: true }), emit: () => {},
  }
  const screen = new Screen(dev)
  const pages = ['HOME', 'MENU', 'DATA_LOG', 'FIND', 'RECORD_EDIT', 'LIMIT_EDIT', 'PHOTO', 'ALBUM', 'POSITION', 'POWER', 'HEALTH', 'SETTINGS', 'PANEL', 'ALARMS', 'NUMBER', 'CLOCK_EDIT', 'ALARM_EDIT']
  const titles = []
  for (const id of pages) {
    screen.pageId = id
    screen.edit = id === 'NUMBER' ? { kind: 'number', key: 'sample_s', step: 1 } : id === 'CLOCK_EDIT' ? { kind: 'clock', y: 2026, mo: 12, d: 19, h: 14, mi: 0, s: 0, field: 0 } : id === 'ALARM_EDIT' ? { kind: 'alarm', slot: 0, h: 8, mi: 0, field: 0, enabled: true } : id === 'RECORD_EDIT' ? { kind: 'record', n: 0, step: 1 } : id === 'LIMIT_EDIT' ? { kind: 'limit', y: 2026, mo: 12, d: 19, h: 14, mi: 0, s: 0, field: 0 } : null
    screen.dirty = true
    const snap = screen.snapshot()
    assert.equal(snap.rows.length, 12, id)
    assert.ok(snap.title.length > 0, id)
    titles.push(snap.title)
  }
  assert.equal(new Set(titles).size >= 15, true)
  return `${pages.length} 页：${titles.slice(0, 6).join(' / ')} …`
})

// ---------- 汇总 ----------
let failed = 0
for (const r of results) {
  if (!r.ok) failed++
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.detail ? '\n      ' + r.detail : ''}`)
}
console.log(`\n${results.length - failed}/${results.length} 项通过`)
process.exit(failed ? 1 : 0)

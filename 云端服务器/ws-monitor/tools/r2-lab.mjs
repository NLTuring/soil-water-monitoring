// All listeners are ephemeral and loopback-only. No project config is loaded.
import fs from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes, createHash } from 'node:crypto'
import { crc32 } from 'node:zlib'
import jpeg from 'jpeg-js'
import { Store } from '../lib/store.js'
import { startBroker } from '../lib/broker.js'
import { startWeb } from '../lib/web.js'
import { hashPassword } from '../lib/auth.js'
import { PhotoStore } from '../lib/photo-store.js'
import { startPhotoLab } from '../lib/photo-lab.js'
import { device, key, start, bytes } from './r2-fixture.mjs'

export const sha = data => createHash('sha256').update(data).digest('hex')
export const upTopic = 'ws/test/demo/up', downTopic = 'ws/test/demo/down', ackTopic = 'ws/test/demo/ack'
export const media = bytes(128).toString('hex')
export function picture (slot = 0) {
  const width = 1280, height = 960, data = Buffer.alloc(width * height * 4, 255)
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = 4 * (y * width + x)
    data[i] = 20 + Math.floor(210 * x / width)
    data[i + 1] = 50 + slot * 40
    data[i + 2] = 220 - Math.floor(190 * y / height)
  }
  // A valid COM segment pads the sample to the measured length. No real image.
  const jpg = jpeg.encode({ width, height, data }, 80).data
  const pad = Buffer.alloc(110204 - jpg.length)
  let at = 0
  while (at < pad.length) {
    const size = Math.min(50000, pad.length - at)
    pad.writeUInt16BE(0xfffe, at); pad.writeUInt16BE(size - 2, at + 2); at += size
  }
  return Buffer.concat([jpg.subarray(0, 2), pad, jpg.subarray(2)])
}
export function metadata (data, fields = {}) {
  return { v: 1, device_id: device, media_epoch: media, photo_id: 91, group: 502, slot: 0,
    group_count: 4, captured_at: start, time_valid: true, bytes: data.length, width: 1280, height: 960,
    crc32: crc32(data).toString(16).padStart(8, '0'), sha256: sha(data), source: 'remote', command_id: 107,
    chunk_bytes: 1008, ...fields }
}
export async function startLab ({ now = Date.now, challenge } = {}) {
  const dir = fs.mkdtempSync(join(tmpdir(), 'ws-r2-'))
  const store = new Store(join(dir, 'test.db'))
  const endpoint = { host: '127.0.0.1', port: 0 }
  const password = () => randomBytes(16).toString('hex')
  const mqttPassword = password(), webPassword = password()
  const credentials = { username: device, clientId: 'ws_air_demo', password: mqttPassword }
  const user = { username: 'operator', passwordHash: hashPassword(webPassword), role: 'viewer',
    r2: { [device]: ['view', 'control', 'configure', 'photo_read'] } }
  const config = { mqtt: endpoint, web: { ...endpoint, users: [user] }, observers: [], devices: [
    { id: device, username: device, clientId: credentials.clientId, passwordHash: hashPassword(mqttPassword),
      up: upTopic, down: downTopic, name: 'R2 隔离演示站' }
  ] }
  const photos = new PhotoStore(store.db, join(dir, 'images'))
  let broker, web, upload
  const log = () => {}
  async function close () {
    if (upload) await upload.close()
    if (web) await web.close()
    if (broker) await broker.close()
    store.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
  try {
    broker = await startBroker({ config, store, now, log, lab: {
      photos, challenge, keyFor: id => id === device ? key : null,
      mqttBind: endpoint.host, allowedPeers: [endpoint.host]
    } })
    web = await startWeb({ config, store, broker, log })
    upload = await startPhotoLab(photos, [device])
    return { store, broker, photos, upload, credentials, webPassword, close,
      mqttUrl: `mqtt://127.0.0.1:${broker.port}`, webUrl: `http://127.0.0.1:${web.port}` }
  } catch (e) { await close(); throw e }
}

if (import.meta.main) {
  const lab = await startLab()
  console.log(JSON.stringify({ local_only: true, device, mqtt: lab.mqttUrl, ...lab.credentials,
    page: lab.webUrl + '/station/control?id=' + device, web_user: 'operator', web_password: lab.webPassword,
    photo: lab.upload.url, photo_token: lab.upload.tokens.get(device) }, null, 2))
  console.log('仅供本机虚构站联调。尚未握手时按钮禁用。Ctrl+C 退出并清理本次临时库。')
  let done = false
  const stop = async () => { if (!done) { done = true; await lab.close() } }
  process.on('SIGINT', stop); process.on('SIGTERM', stop)
}

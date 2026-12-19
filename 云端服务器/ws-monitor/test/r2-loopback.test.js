import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import mqtt from 'mqtt'
import jpeg from 'jpeg-js'
import { startLab, picture, metadata, sha, upTopic, downTopic, ackTopic } from '../tools/r2-lab.mjs'
import { bytes, device, start, fixed, up, key, config } from '../tools/r2-fixture.mjs'
import { open } from '../lib/a3-codec.js'

const prefix = `/api/v1/stations/${device}`
const auth = lab => ({ Authorization: 'Basic ' + Buffer.from('operator:' + lab.webPassword).toString('base64') })
const get = (lab, path) => fetch(lab.webUrl + path, { headers: auth(lab) })
const post = (lab, fields) => fetch(lab.webUrl + prefix + '/commands', { method: 'POST',
  headers: { ...auth(lab), Origin: lab.webUrl }, body: new URLSearchParams(fields) })

test('R2 browser form -> loopback MQTT -> committed snapshot and audit, same-connection rotation alongside S1 and GNSS', { timeout: 30000 }, async t => {
  const lab = await startLab({ now: () => start * 1000, challenge: () => bytes(64) })
  t.after(() => lab.close())
  const client = await mqtt.connectAsync(lab.mqttUrl, { ...lab.credentials, protocolVersion: 4, reconnectPeriod: 0, clean: true })
  const messages = []
  client.on('message', (topic, data) => messages.push([topic, data.toString()]))
  const publish = payload => client.publishAsync(upTopic, payload, { qos: 1 })
  async function messageAt (index, salt) {
    while (messages.length <= index) await once(client, 'message', { signal: AbortSignal.timeout(4000) })
    assert.equal(messages[index][0], downTopic)
    return open(device, key, messages[index][1], salt).plain
  }
  async function exchange (send, topic = downTopic) {
    const wait = once(client, 'message', { signal: AbortSignal.timeout(4000) })
    const [[got, data, packet], response] = await Promise.all([wait, send()])
    assert.equal(got, topic); assert.equal(packet.qos, 1); assert.equal(packet.retain, false)
    assert.ok(data.length <= 63)
    return [data.toString(), response]
  }
  try {
    await client.subscribeAsync([downTopic, ackTopic], { qos: 1 })
    const salt = bytes(32), challenge = bytes(64).toString('hex')
    assert.equal((await (await get(lab, prefix + '/state')).json()).state, null)
    assert.equal((await exchange(() => publish(up(salt, 1))))[0], fixed[1])
    assert.equal((await exchange(() => publish(up(salt, 2, { challenge }))))[0], fixed[2])
    const probe = await messageAt(2, salt)
    assert.equal(probe.toString('hex'), '51ffffffff')
    const { csrf, state } = await (await get(lab, prefix + '/state')).json()
    assert.equal(state.handshake_verified, true); assert.equal(state.action_ready, false)
    assert.equal(state.probe_pending, true); assert.equal(state.config.version, 7)
    const fields = { csrf, request: 'cfg-01', op: 'C', base_version: 7, sample_s: 10, upload_min: 1,
      time1: '08:00', time2: '16:00', ttl_s: 300 }
    const response = await post(lab, fields)
    assert.equal(response.status, 200)
    const job = await response.json()
    assert.equal(job.command_id, 101); assert.equal(job.sent_at, null)
    assert.equal(messages.length, 3)
    await publish(up(salt, 3, { challenge, command_id: probe.readUInt32LE(1), code: 12 }))
    assert.equal((await messageAt(3, salt)).toString('hex'), '4b0300000007000000ffffffff')
    assert.deepEqual(await messageAt(4, salt), open(device, key, fixed[3], salt).plain)
    assert.equal((await (await get(lab, prefix + '/state')).json()).state.action_ready, true)
    const actual = { ...config, version: 8, sample_s: 10, upload_min: 1 }
    const status = { challenge, config: actual, last_command_id: 101 }
    const done = { ...status, command_id: 101, command_op: 'C', code: 2, applied_version: 8 }
    const [doneK] = await exchange(() => publish(up(salt, 4, done)))
    assert.equal(open(device, key, doneK, salt).plain.toString('hex'), '4b040000000800000065000000')
    const first = await (await get(lab, prefix + '/commands/cfg-01')).json()
    assert.equal(first.state, 'done'); assert.equal(first.awaiting_confirmation, true)
    assert.equal((await post(lab, fields)).status, 200)
    assert.equal((await post(lab, { ...fields, sample_s: 60 })).status, 409)
    await exchange(() => publish(up(salt, 5, status)))
    assert.equal((await (await get(lab, prefix + '/state')).json()).pending, null)
    assert.equal((await post(lab, { ...fields, request: 'stale' })).status, 409)
    const newSalt = bytes(33)
    const hello = up(newSalt, 1, { ...status, challenge: null })
    assert.equal(open(device, key, (await exchange(() => publish(hello)))[0], newSalt).plain[0], 66)
    const echo = up(newSalt, 2, status)
    const [k] = await exchange(() => publish(echo))
    assert.equal(open(device, key, k, newSalt).plain.readUInt32LE(1), 2)
    assert.equal((await messageAt(9, newSalt)).toString('hex'), '51ffffffff')
    await publish(up(salt, 6, done))
    assert.equal((await (await get(lab, prefix + '/state')).json()).state.action_ready, false)
    await publish('A3.invalid')
    const cap = JSON.stringify({ v: 1, type: 'soil_cap', device_id: device })
    assert.equal((await exchange(() => publish(cap), ackTopic))[0], `S1_CAP:${device}:40:320`)
    const end = JSON.stringify({ v: 1, type: 'soil_end', device_id: device, batch: '0000000000000001', total: 6 })
    assert.equal((await exchange(() => publish(end), ackTopic))[0], 'S1:0000000000000001:6:0:0:0000000000')
    const gps = JSON.stringify({ v: 1, type: 'location', device_id: device, event_id: '000001c8-1', status: 'no_fix', reason: 'timeout' })
    assert.equal((await exchange(() => publish(gps), ackTopic))[0], `saved:${device}:000001c8-1`)
    assert.equal(lab.store.counts(device).messages, 3)
    assert.equal(messages.length, 13)
    assert.equal(lab.store.db.prepare("SELECT count(*) n FROM r2_audit WHERE event='queued' AND actor='operator'").get().n, 1)
    assert.equal(lab.store.db.prepare('SELECT count(*) n FROM r2_config').get().n, 2)
    const html = await (await get(lab, '/station/control?id=' + device)).text()
    assert.ok(html.includes('设备设置与任务') && html.includes('cfg-01') && html.includes('生效版本 8'))
  } finally { await client.endAsync(true) }
})

test('R2 isolated upload HTTP -> JPEG 110204 bytes -> authorized gallery/thumbnail/original, init/status resume and lost final response', { timeout: 30000 }, async t => {
  const lab = await startLab()
  t.after(() => lab.close())
  const image = picture()
  assert.equal(image.length, 110204)
  const meta = metadata(image)
  const request = async (route, data, headers = {}) => {
    const r = await fetch(lab.upload.url + '/' + route, { method: route.endsWith('/status') ? 'GET' : 'POST',
      body: data, headers: { Authorization: 'Bearer ' + lab.upload.tokens.get(device), ...headers } })
    return { code: r.status, body: await r.json() }
  }
  const init = () => request('init', JSON.stringify(meta), { 'Content-Type': 'application/json' })
  const first = await init()
  assert.equal(first.code, 200); assert.equal(first.body.chunk_bytes, 1008)
  const id = first.body.upload_id
  const chunk = (offset, data = image.subarray(offset, offset + 1008)) => request(id + '/chunk', data,
    { 'Content-Type': 'application/octet-stream', 'X-Offset': String(offset), 'X-Chunk-SHA256': sha(data) })
  assert.equal((await request(id + '/status', undefined, { Authorization: 'Bearer invalid' })).code, 403)
  assert.equal((await chunk(1008)).body.code, 'offset_mismatch')
  assert.equal((await chunk(0)).body.next_offset, 1008)
  assert.equal((await chunk(0)).body.next_offset, 1008)
  assert.equal((await chunk(0, Buffer.alloc(1008))).body.code, 'chunk_conflict')
  assert.equal((await init()).body.next_offset, 1008)
  let n = 1
  for (let offset = 1008; offset < image.length; offset += 1008) {
    const reply = await chunk(offset)
    assert.equal(reply.code, 200); assert.equal(reply.body.upload_id, id)
    assert.equal(reply.body.next_offset, Math.min(offset + 1008, image.length))
    assert.equal(reply.body.state, ++n === 110 ? 'received' : 'uploading')
    if (n === 30) assert.equal((await request(id + '/status')).body.next_offset, 30240)
  }
  assert.equal(n, 110)
  const listing = async () => (await get(lab, prefix + '/photos')).json()
  assert.equal((await listing()).total, 0)
  assert.equal((await get(lab, prefix + '/photos/' + id + '/original')).status, 404)
  const complete = await request(id + '/complete')
  assert.equal(complete.code, 200); assert.equal(complete.body.state, 'complete')
  assert.equal(complete.body.media_epoch, meta.media_epoch)
  assert.deepEqual(await request(id + '/status'), complete)
  assert.deepEqual(await init(), complete)
  assert.equal((await chunk(109872)).body.state, 'received')
  assert.equal((await listing()).total, 1)
  const view = await get(lab, prefix + '/photos/' + id + '/view')
  assert.equal(view.status, 200); assert.match(view.headers.get('content-disposition'), /^inline;/)
  assert.deepEqual(Buffer.from(await view.arrayBuffer()), image)
  const orig = await get(lab, prefix + '/photos/' + id + '/original')
  assert.equal(orig.status, 200); assert.deepEqual(Buffer.from(await orig.arrayBuffer()), image)
  const thumb = jpeg.decode(Buffer.from(await (await get(lab, prefix + '/photos/' + id + '/thumbnail')).arrayBuffer()))
  assert.equal(thumb.width, 320); assert.equal(thumb.height, 240)
  assert.ok(Math.abs(thumb.data[0] - thumb.data[2]) > 100)
  const page = await (await get(lab, '/station/photos?id=' + device)).text()
  assert.ok(page.includes('彩色相册') && page.includes('/' + id + '/thumbnail'))
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { dashboardHandler } from '../lib/web-router.js'
import { hashPassword } from '../lib/auth.js'
import { FileStation, order, start, frame } from '../tools/r2-next-fixture.mjs'

// No listeners, broker sessions or live configuration. Exercise the login
// and form middleware with synthetic request and response streams.
const id = 'ws_dev_demo', other = 'ws_dev_other', epoch = 'a'.repeat(32)
const api = `/api/v1/stations/${id}`, controlPage = `/station/control?id=${id}`, album = `/station/photos?id=${id}`
const passwordHash = hashPassword('local-test-only')
const all = ['view', 'control', 'configure', 'photo_read']
const users = Object.entries({ admin: [], op: all, read: ['view'], config: ['view', 'configure'], camera: ['view', 'control'], orphan: ['photo_read', 'configure', 'control'] })
  .map(([username, rights]) => ({ username, passwordHash, r2: { [id]: rights, [other]: username === 'config' ? all : [] } }))
function fixture () {
  const calls = [], kicked = [], state = { protocol: 1, caps: 31, online: true, ready: true, clock_ok: true, received_at: 1797341476000,
    flags: 3, state_epoch: 'e'.repeat(32), handshake_verified: true, action_ready: true, probe_pending: false,
    config: { version: 7, sample_s: 30, upload_min: 20, brightness: 80, dark_s: 120, minute: [0, 480, 960, 1439] }, internal: 'private-data' }
  const task = { device: id, op: '4', request: 'demo-1', command_id: 3, state: 'running', task_id: 99, saved_mask: 3, photo_count: 4, actor: 'op', internal: 'private-data' }
  const control = {
    state: () => state, pending: () => task.pending ? task : null, list: () => [task], get: (device, request) => request === task.request ? task : null,
    cancelUnsent (...args) { calls.push({ action: 'cancel', args }); return task },
    closeUnknown (...args) { calls.push({ action: 'close', args }); return task },
    issue (device, data, actor) { calls.push({ device, data, actor }); return { device, ...data, actor, command_id: 6, state: 'queued' } }
  }
  const photo = { device_id: id, media_epoch: epoch, upload_id: 'demo-2', photo_id: 7, group: 99, slot: 0, group_count: null,
    command_id: null, source: 'unknown', captured_at: 0, time_valid: false, bytes: 800, width: 640, height: 480, internal: 'private-data' }
  const photos = {
    async list (device, params) { calls.push({ device, params }); return { rows: [photo], page: 1, pages: 2, total: 14 } },
    async progress () { return [{ device_id: id, photo_id: 8, group: 99, next_offset: 1008, bytes: 2000, state: 'verifying' }] },
    async read (device, key, thumbnail) { calls.push({ device, key, thumbnail }); return key === 'demo-2' ? Buffer.from(thumbnail ? 'small' : 'full') : null }
  }
  const broker = { r2: { control, photos, kick: device => kicked.push(device) }, aedes: { clients: {} }, stations: { list: () => [id, other].map(id => ({ id, g2: false, name: '测试 <站>' })) } }
  const store = { counts: () => ({}), db: { prepare: () => ({ all: () => [], get: () => null }) } }
  const handle = dashboardHandler({ broker, store, config: { web: { users } }, log: () => {} })
  async function send (url, name = 'op', data, custom = {}) {
    const req = Readable.from(data ? [Buffer.from(new URLSearchParams(data).toString())] : [])
    req.method = data ? 'POST' : 'GET'; req.url = url
    req.headers = { host: 'web.invalid', origin: 'https://web.invalid', 'content-type': 'application/x-www-form-urlencoded',
      authorization: name ? 'Basic ' + Buffer.from(name + ':local-test-only').toString('base64') : '', ...custom }
    const headers = {}
    const res = { setHeader (k, v) { headers[k] = v }, writeHead (statusCode, extra) { this.status = statusCode; Object.assign(headers, extra); return this },
      end (body) { this.text = body?.toString() || '' } }
    await handle(req, res)
    return { status: res.status, headers, text: res.text, json: () => JSON.parse(res.text) }
  }
  const token = async (name = 'op') => (await send(api + '/state', name)).json().csrf
  return { control, photos, broker, send, token, calls, kicked, state, task, photo }
}

test('station entry, feature switch, view and photo grants are independent of the admin role', async () => {
  const { send, broker, calls } = fixture()
  assert.equal((await send(controlPage, '')).status, 401)
  for (const path of [controlPage, api + '/state', api + '/commands', api + '/commands/demo-1', api + '/photos', album, api + '/photos/demo-2/original']) {
    assert.equal((await send(path, 'admin')).status, 403, path)
  }
  for (const path of [controlPage, album, api + '/photos/demo-2/thumbnail']) assert.equal((await send(path, 'orphan')).status, 403)
  for (const path of [album, api + '/photos', api + '/photos/demo-2/original']) assert.equal((await send(path, 'read')).status, 403)
  assert.equal((await send(api.replace(id, other) + '/commands/demo-1')).status, 403)
  assert.equal((await send(api.replace(id, other) + '/photos/demo-2/original')).status, 403)
  assert.deepEqual(calls, [])
  const detail = `/station?id=${id}`
  assert.match((await send(detail)).text, /设备设置与任务/)
  assert.doesNotMatch((await send(detail, 'admin')).text, /设备设置与任务/)
  const read = await send(controlPage, 'read')
  assert.equal(read.status, 200); assert.doesNotMatch(read.text, /<script|name="csrf"|彩色相册|private-data|scrypt\$/)
  assert.equal((await send(api + '/state', 'read')).json().csrf, undefined)
  delete broker.r2
  assert.equal((await send(api + '/state')).status, 404)
  assert.equal((await send(controlPage)).status, 404)
  assert.doesNotMatch((await send(detail)).text, /设备设置与任务/)
})

test('existing station editor remains admin-only with its own CSRF scope', async () => {
  const { send, broker, calls } = fixture()
  broker.stations.edit = (station, data) => calls.push({ station, data })
  const admin = await send('/stations', 'admin')
  const csrf = admin.text.match(/name="csrf" value="([a-f0-9]{64})"/)[1]
  const form = { csrf, stationId: id, name: '测试站', region: '测试区' }
  assert.equal((await send('/stations/edit', 'op', form)).status, 403)
  assert.equal((await send('/stations/edit', 'admin', form, { origin: 'https://else.invalid' })).status, 403)
  assert.equal((await send('/stations/edit', 'admin', form)).status, 303)
  assert.equal(calls.length, 1); assert.equal(calls[0].station, id)
})

test('form submits a versioned schedule, sorts midnight, deletes slots and clears all', async () => {
  const { send, token, calls, kicked } = fixture()
  const page = await send(controlPage, 'config', null, { cookie: 'ws_theme=dark' })
  assert.match(page.text, /data-theme="dark"/); assert.match(page.text, /设备声明传图能力（HTTPS），公网传输未验证/)
  assert.equal(page.text.match(/type="time"/g).length, 4); assert.match(page.text, /value="00:00"/)
  assert.doesNotMatch(page.text, /name="(brightness|dark_s)"|<script|private-data/)
  assert.equal(page.headers['Cache-Control'], 'no-store'); assert.doesNotMatch(page.headers['Content-Security-Policy'], /script-src/)
  const csrf = page.text.match(/name="csrf" value="([a-f0-9]{64})"/)[1]
  const request = page.text.match(/name="request" value="([a-f0-9]{32})"/)[1]
  assert.equal(csrf, await token('config'))
  const data = { csrf, request, op: 'C', base_version: '7', sample_s: '10', upload_min: '1', time1: '23:59', time2: '08:00', delete2: 'on', time3: '', time4: '00:00' }
  const reply = await send(api + '/commands', 'config', data, { accept: 'text/html' })
  assert.equal(reply.status, 303); assert.equal(reply.headers.Location, controlPage)
  assert.deepEqual(calls[0], { device: id, actor: 'config', data: { request, op: 'C', base_version: 7, config: { sample_s: 10, upload_min: 1, minute: [0, 1439] }, ttl_s: 300 } })
  const clear = await send(api + '/commands', 'config', { ...data, request: 'clear', clear: 'on' })
  assert.deepEqual(clear.json().config.minute, []); assert.deepEqual(kicked, [id, id])
  for (const bad of [{ time3: '00:00' }, { time3: '24:00' }, { sample_s: '9' }, { upload_min: '121' }, { ttl_s: '29' }, { brightness: '50' }, { actor: 'admin' }]) {
    assert.equal((await send(api + '/commands', 'config', { ...data, ...bad })).status, 400)
  }
  assert.equal(calls.length, 2)
})

test('commands require same origin, signed per-station form, correct action grant and server identity', async () => {
  const { send, calls, token, control } = fixture()
  const data = { csrf: await token('config'), request: 'req', op: 'L' }
  const url = api + '/commands'
  assert.equal((await send(url, 'config', data)).status, 403)
  assert.equal((await send(url.replace(id, other), 'config', data)).status, 403)
  assert.equal((await send(url, 'camera', data)).status, 403)
  data.csrf = await token('camera')
  assert.equal((await send(url, 'camera', { ...data, op: 'C' })).status, 403)
  assert.equal((await send(url, 'camera', data, { origin: 'https://else.invalid' })).status, 403)
  assert.equal((await send(url, 'camera', data, { 'content-type': 'application/json' })).status, 415)
  assert.equal((await send(url, 'camera', [...Object.entries(data), ['op', '4']])).status, 400)
  assert.equal((await send(url, 'camera', { ...data, csrf: '' })).status, 403)
  assert.equal(calls.length, 0)
  for (const op of ['L', '1', '4']) {
    const reply = await send(url, 'camera', { ...data, op, request: 'req-' + op })
    assert.equal(reply.json().actor, 'camera'); assert.equal(calls.at(-1).data.op, op)
  }
  control.issue = () => { throw Object.assign(new Error('private-data'), { statusCode: 409, code: 'VERSION_CONFLICT' }) }
  const problem = await send(url, 'camera', data, { accept: 'text/html' })
  assert.equal(problem.status, 409); assert.match(problem.text, /版本冲突/); assert.doesNotMatch(problem.text, /private-data/)
})

test('legacy, blocked, unsupported and offline devices, pending versus reported state and task isolation', async () => {
  const { send, token, control, state, task, calls, broker } = fixture()
  const post = { csrf: await token(), request: 'shoot', op: '4' }
  const submit = () => send(api + '/commands', 'op', post)
  control.state = () => null
  assert.match((await send(controlPage)).text, /旧站/); assert.equal((await submit()).status, 409)
  control.state = () => state; state.ready = state.handshake_verified = state.action_ready = false
  assert.equal((await submit()).status, 409)
  state.blocked = 'EPOCH_CHANGED'; assert.match((await send(controlPage)).text, /EPOCH_CHANGED/); assert.equal((await submit()).status, 409)
  state.blocked = null; state.online = false; state.stale = true; state.caps = 1
  assert.equal((await submit()).status, 409); assert.equal(calls.length, 0)
  state.caps = 15; broker.r2.photos = null
  const page = await send(controlPage)
  assert.match(page.text, /排队等候/); assert.match(page.text, /图片服务未启用/); assert.match(page.text, /已存卡 2 \/ 4/)
  assert.equal((await submit()).status, 200); assert.equal((await send(album)).status, 404)
  control.pending = () => ({ ...task, op: 'C', base_version: 7, config: { sample_s: 40, upload_min: 2, minute: [] } })
  control.list = () => [{ ...task, state: 'expired' }, { ...task, state: 'version_conflict', reason: '<bad>' }]
  const pending = await send(controlPage)
  assert.match(pending.text, /设备实际/); assert.match(pending.text, /未决配置/); assert.match(pending.text, /<td>30<\/td><td>40<\/td>/)
  assert.match(pending.text, /已过期/); assert.match(pending.text, /&lt;bad&gt;/); assert.doesNotMatch(pending.text, /name="csrf"/)
  assert.equal((await send(api + '/commands')).json().length, 2)
  assert.equal((await send(api + '/commands/demo-1')).json().command_id, 3)
  assert.equal((await send(api + '/commands/missing')).status, 404)
  task.device = other
  assert.equal((await send(api + '/commands/demo-1')).status, 404)
})

test('verified handshake permits queueing while probe is outstanding, without exposing a probe as a task', async () => {
  const { send, token, state, calls, kicked, control } = fixture()
  Object.assign(state, { action_ready: false, probe_pending: true, probe_id: 4294967295, challenge: 'private-data' })
  control.list = () => []
  const { text } = await send(controlPage)
  for (const key of ['actions', 'config', 'tasks']) {
    assert.ok(text.includes(`href="#${key}"`)); assert.ok(text.includes(`id="${key}"`))
  }
  assert.match(text, /握手已验证，动作未就绪/); assert.match(text, /只读就绪探测中/)
  assert.match(text, /排队 · 四拍/); assert.match(text, /排队 · 提交配置/); assert.match(text, /本站暂无任务/)
  assert.doesNotMatch(text, /4294967295|private-data|动作通道已就绪|<script/)
  const exposed = (await send(api + '/state')).json().state
  for (const field of ['ready', 'handshake_verified', 'action_ready', 'probe_pending']) assert.equal(exposed[field], state[field])
  assert.equal(exposed.probe_id, undefined); assert.equal(exposed.challenge, undefined)
  const post = { csrf: await token(), request: 'queue-1', op: '4' }
  assert.equal((await send(api + '/commands', 'op', post)).json().state, 'queued')
  assert.equal(calls.length, 1); assert.deepEqual(kicked, [id])
  state.probe_pending = false
  assert.match((await send(controlPage)).text, /排队 · 单拍/)
  state.action_ready = true
  const ready = await send(controlPage)
  assert.match(ready.text, /动作通道已就绪/); assert.doesNotMatch(ready.text, /排队 ·|探测中/)
  state.handshake_verified = false
  assert.doesNotMatch((await send(controlPage)).text, /name="csrf"/)
  assert.equal((await send(api + '/commands', 'op', post)).status, 409)
  state.handshake_verified = true
  for (const flags of [1, 35]) {
    state.flags = flags
    assert.match((await send(controlPage)).text, /设备存储不可用/)
    assert.equal((await send(api + '/commands', 'op', post)).status, 409)
  }
  assert.equal(calls.length, 1)
})

test('configure grant can cancel only unsent tasks with scoped CSRF, second confirmation and reason', async () => {
  const x = fixture()
  Object.assign(x.task, { state: 'queued', pending: true, sent_at: null, command_id: 3 })
  const page = await x.send(controlPage, 'config')
  assert.match(page.text, /取消未投递任务/)
  assert.match(page.text, /name="confirm" required/)
  const csrf = page.text.match(/name="csrf" value="([a-f0-9]{64})"/)[1]
  const url = `${api}/commands/${x.task.request}/cancel`
  const body = { csrf, command_id: '3', confirm: 'on', reason: 'operator reviewed queued task' }
  assert.equal((await x.send(url, 'config')).status, 405)
  assert.equal((await x.send(url, 'read', body)).status, 403)
  assert.equal((await x.send(url, 'config', { ...body, command_id: '2' })).status, 409)
  assert.equal((await x.send(url, 'config', { ...body, confirm: '' })).status, 400)
  assert.equal((await x.send(url, 'config', { ...body, csrf: '' })).status, 403)
  assert.equal((await x.send(url, 'config', body, { origin: 'https://else.invalid' })).status, 403)
  const result = await x.send(url, 'config', body, { accept: 'text/html' })
  assert.equal(result.status, 303)
  assert.deepEqual(x.calls.at(-1), { action: 'cancel', args: [id, x.task.request, 'config', body.reason, true, 3] })
})

test('configure grant can manually close an expired unknown task while read-only users cannot', async () => {
  const x = fixture()
  Object.assign(x.task, { state: 'unknown', pending: true, sent_at: start * 1000 - 5000, command_id: 3 })
  const page = await x.send(controlPage, 'config')
  assert.match(page.text, /结束超时任务（结果未知）/)
  assert.match(page.text, /设备可能已经执行/)
  const csrf = page.text.match(/name="csrf" value="([a-f0-9]{64})"/)[1]
  const url = `${api}/commands/${x.task.request}/close`
  const body = { csrf, command_id: '3', confirm: 'on', reason: '现场核对后人工结案' }
  assert.equal((await x.send(url, 'read', body)).status, 403)
  assert.equal((await x.send(url, 'config', { ...body, reason: '短' })).status, 400)
  const result = await x.send(url, 'config', body)
  assert.equal(result.status, 200)
  assert.deepEqual(x.calls.at(-1), { action: 'close', args: [id, x.task.request, 'config', body.reason, true, 3] })
})

test('unknown and unconfirmed terminal keep the slot occupied for both actions and config', async () => {
  const { send, token, task, control, calls, kicked, state: snapshot } = fixture()
  const csrf = await token()
  snapshot.action_ready = false
  control.pending = () => task
  for (const [state, awaiting_confirmation, warning] of [['unknown', false, /设备可能已经执行/], ['done', true, /等待终态确认/]]) {
    Object.assign(task, { state, awaiting_confirmation, pending: true })
    const { text } = await send(controlPage)
    assert.match(text, /href="#pending"/); assert.match(text, warning)
    assert.doesNotMatch(text, /name="csrf"|解锁|unlock|重新发送|提交后排队/i)
    for (const data of [{ op: '1' }, { op: 'C', base_version: 7, sample_s: 30, upload_min: 5 }]) {
      const blocked = await send(api + '/commands', 'op', { ...data, request: 'new', csrf })
      assert.equal(blocked.status, 409); assert.match(blocked.json().message, warning)
    }
  }
  assert.deepEqual(calls, []); assert.deepEqual(kicked, [])
  control.issue = (device, data) => { assert.equal(data.request, task.request); return task }
  const replay = await send(api + '/commands', 'op', { csrf, request: task.request, op: task.op })
  assert.equal(replay.json().command_id, task.command_id)
})

test('conflicting version shows submitted and actual values, then edits from current device values only', async () => {
  const { send, token, state, control, task } = fixture()
  const data = { csrf: await token(), request: 'cfg-old', op: 'C', base_version: 7, sample_s: 45, upload_min: 15, time1: '17:00' }
  state.config.version = 8
  control.issue = () => { throw Object.assign(new Error('private-data'), { statusCode: 409, code: 'VERSION_CONFLICT' }) }
  const reply = await send(api + '/commands', 'op', data, { accept: 'text/html' })
  assert.equal(reply.status, 409); assert.match(reply.text, /冲突配置 · 未应用/)
  assert.match(reply.text, /<td>8<\/td><td>基于 7/); assert.match(reply.text, /<td>30<\/td><td>45/)
  assert.match(reply.text, /17:00/); assert.ok(reply.text.includes(`${controlPage}#config`))
  assert.doesNotMatch(reply.text, /name="csrf"|private-data/)
  control.list = () => [{ ...task, op: 'C', state: 'version_conflict', base_version: 7, config: { sample_s: 45, upload_min: 15, minute: [1020] } }]
  const page = await send(controlPage)
  assert.match(page.text, /此期望值未应用/); assert.match(page.text, /name="base_version" value="8"/)
  assert.match(page.text, /name="sample_s"[^>]*value="30"/); assert.doesNotMatch(page.text, /value="17:00"/)
})

test('task detail shows terminal K commit and exact idle-S release sequence', async () => {
  const { send, task, control } = fixture()
  Object.assign(task, { op: 'L', state: 'interrupted', task_id: 464, command_id: 105, awaiting_confirmation: true,
    terminal_confirmation: { terminal_up_seq: 8, terminal_down_seq: 9, release_up_seq: null, released: false } })
  control.pending = control.get = () => task
  const waiting = await send(controlPage)
  assert.match(waiting.text, /终态 S 上行序号 8/)
  assert.match(waiting.text, /K 下行序号 9/)
  assert.match(waiting.text, /等待终态确认/)
  assert.match((await send(api + '/commands/demo-1')).text, /"terminal_confirmation":\{"terminal_up_seq":8,"terminal_down_seq":9,"release_up_seq":null,"released":false\}/)
  task.terminal_confirmation = { terminal_up_seq: 8, terminal_down_seq: 9, release_up_seq: 11, released: true }
  task.awaiting_confirmation = false
  task.pending = false
  const released = await send(controlPage)
  assert.match(released.text, /终态 S 上行序号 8/)
  assert.match(released.text, /K 下行序号 9/)
  assert.match(released.text, /空闲 S#11 已确认释放/)
})

test('permit selection gates only new location delivery, independently of handshake, Q and GNSS busy', async () => {
  const { send, token, state, calls } = fixture()
  Object.assign(state, { flags: 0x0b, gnss_busy: true, permit_enabled: true, selection_confirmed: false,
    permit_review: null, review_generation: 7, salt: 'private-data', selection: { snapshot: 'private-data' } })
  const page = await send(controlPage)
  assert.match(page.text, /握手已验证/); assert.match(page.text, /Q 已就绪/)
  assert.match(page.text, /新定位等待许可选择确认/); assert.match(page.text, /许可审核代次 7/)
  assert.match(page.text, /定位设备忙/); assert.match(page.text, /排队 · 立即定位/)
  assert.doesNotMatch(page.text, /排队 · (单拍|四拍|提交配置)|设备忙，等待重试|private-data/)
  const response = await send(api + '/state', 'read')
  const view = response.json().state
  for (const name of ['permit_enabled', 'selection_confirmed', 'permit_review', 'review_generation', 'gnss_busy']) assert.equal(view[name], state[name])
  assert.doesNotMatch(response.text, /private-data|"salt"|"selection"|"csrf"/)
  const submit = await send(api + '/commands', 'camera', { csrf: await token('camera'), request: 'queued-location', op: 'L' })
  assert.equal(submit.json().state, 'queued'); assert.equal(calls.length, 1)
  state.selection_confirmed = true
  state.action_ready = false
  const probing = await send(controlPage)
  assert.match(probing.text, /Q 未就绪/); assert.match(probing.text, /定位许可选择已确认/)
  for (const action of ['立即定位', '单拍', '四拍', '提交配置']) assert.ok(probing.text.includes(`排队 · ${action}`))
  state.action_ready = true
  const busy = await send(controlPage)
  assert.match(busy.text, /排队 · 立即定位/)
  assert.doesNotMatch(busy.text, /排队 · (单拍|四拍|提交配置)/)
  state.gnss_busy = false; state.flags = 3
  const ready = await send(controlPage)
  assert.match(ready.text, /定位设备空闲/); assert.doesNotMatch(ready.text, /排队 ·|定位设备忙/)
  state.permit_enabled = false; state.selection_confirmed = false
  const legacy = await send(controlPage, 'camera')
  assert.match(legacy.text, /动作通道已就绪/); assert.match(legacy.text, />立即定位<\/button>/)
  assert.doesNotMatch(legacy.text, /许可选择|排队 ·|许可审核代次|提交配置/)
  delete state.gnss_busy
  state.flags = 0x0b
  assert.equal((await send(api + '/state')).json().state.gnss_busy, true)
})

test('station permit review stops all submissions, keeps station grants and offers no override', async () => {
  const { send, token, state, calls, kicked } = fixture()
  const csrf = await token()
  Object.assign(state, { permit_enabled: true, selection_confirmed: true, review_generation: 8, permit_review: 'IDENTITY_CONFLICT' })
  const page = await send(controlPage)
  assert.match(page.text, /许可审核暂停/); assert.match(page.text, /IDENTITY_CONFLICT/)
  assert.doesNotMatch(page.text, /name="csrf"|解锁|unlock|重新发送|提交后排队/i)
  assert.match((await send(`/station?id=${id}`)).text, /许可审核暂停/)
  for (const data of [{ op: 'L' }, { op: '1' }, { op: '4' }, { op: 'C', base_version: 7, sample_s: 30, upload_min: 20 }]) {
    const reply = await send(api + '/commands', 'op', { ...data, request: 'review', csrf })
    assert.equal(reply.status, 409); assert.equal(reply.json().code, 'PERMIT_REVIEW')
    assert.match(reply.json().message, /IDENTITY_CONFLICT/)
  }
  assert.equal((await send(api + '/commands', 'config', { csrf: await token('config'), request: 'denied', op: 'L' })).status, 403)
  assert.equal((await send(api + '/state', 'admin')).status, 403)
  assert.deepEqual(calls, []); assert.deepEqual(kicked, [])
})

function locationFixture () {
  const f = fixture()
  Object.assign(f.state, { permit_enabled: true, selection_confirmed: true, review_generation: 7, permit_review: null, gnss_busy: false })
  Object.assign(f.task, { op: 'L', state: 'done', command_id: 105, task_id: 464, gps_progress: 12, gnss_received: 12,
    event_id: '000001d0-1', gnss_status: 'fix', permit: { local: 459, n: 464, status: 'bound', review: null },
    observation: { state: 'waiting', reason: 'RESULT_REFERENCE', sampleCount: 12, hasFinal: true, missing: [] } })
  return f
}

test('station task views project only permit and observation display fields, including pending and replay', async () => {
  const { send, token, control, task, state } = locationFixture()
  const permit = { ...task.permit }, observation = { ...task.observation, sampleCount: 10, reason: 'INCOMPLETE', missing: [3, 11] }
  Object.assign(task, { state: 'unknown', pending: true, gnss_received: 10, terminal_salt: 'private-data', snapshot: 'private-data' })
  Object.assign(task.permit, { fingerprint: 'private-data', salt: 'private-data', request: 'private-data' })
  Object.assign(task.observation, observation, { raw: 'private-data', expected: 'private-data', actual: 'private-data', digest: 'private-data', detail: 'private-data' })
  control.pending = control.issue = () => task
  state.action_ready = state.selection_confirmed = false
  const view = await send(controlPage, 'read')
  assert.match(view.text, /结果未知/); assert.match(view.text, /许可已绑定/); assert.match(view.text, /本地号 459 · 许可号 464/)
  assert.match(view.text, /单条保存 · 样本 10 条 · 定位终态已保存 · 缺槽 3、11/); assert.match(view.text, /整组未收齐/)
  assert.doesNotMatch(view.text, /private-data|已定位|已收齐，待核对|整组内容已核对|name="csrf"/)
  const responses = [await send(api + '/state', 'read'), await send(api + '/commands', 'read'), await send(api + '/commands/demo-1', 'read'),
    await send(api + '/commands', 'op', { op: 'L', request: task.request, csrf: await token() })]
  for (const reply of responses) {
    assert.equal(reply.status, 200); assert.doesNotMatch(reply.text, /private-data|"snapshot"|"digest"|"fingerprint"|"raw"/)
    const body = reply.json(), row = Array.isArray(body) ? body[0] : body.request ? body : body.pending
    assert.deepEqual(row.permit, permit); assert.deepEqual(row.observation, observation)
    assert.equal(row.state, 'unknown'); assert.equal(row.pending, true)
  }
  task.device = other
  for (const path of [controlPage, api + '/state', api + '/commands', api + '/commands/demo-1']) assert.equal((await send(path, 'read')).status, 404)
})

test('invalid review details and nested values stay internal and never imply a verified group', async () => {
  const { send, state, task, control } = locationFixture()
  const internal = { snapshot: 'private-data' }
  Object.assign(state, { permit_review: internal, review_generation: internal, selection_confirmed: internal, gnss_busy: internal })
  Object.assign(task.permit, { status: internal, n: internal, review: 'private-data: review' })
  Object.assign(task.observation, { state: 'verified', missing: [2, internal], sampleCount: 10, hasFinal: internal, reason: internal })
  control.pending = () => task
  const page = await send(controlPage)
  assert.match(page.text, /许可审核暂停/); assert.doesNotMatch(page.text, /private-data|已定位|整组内容已核对|name="csrf"/)
  const response = await send(api + '/state')
  assert.doesNotMatch(response.text, /private-data|"snapshot"/)
  assert.equal(response.json().pending.observation.missing, null)
  assert.equal(response.json().state.permit_review, 'REVIEW')
})

test('a saved final and full samples still wait for an independent result reference, separate from control confirmation', async () => {
  const { send, task, control } = locationFixture()
  task.awaiting_confirmation = task.pending = true
  control.pending = () => task
  const waiting = await send(controlPage)
  assert.match(waiting.text, /控制 · 已完成/); assert.match(waiting.text, /等待终态确认/)
  assert.match(waiting.text, /已收齐，待核对/); assert.match(waiting.text, /缺少独立结果摘要/)
  assert.doesNotMatch(waiting.text, /整组内容已核对|已定位|name="csrf"/)
  Object.assign(task.observation, { state: 'verified', reason: null })
  const verified = await send(controlPage)
  assert.match(verified.text, /整组内容已核对/); assert.match(verified.text, /已定位/)
  assert.match(verified.text, /等待终态确认/); assert.doesNotMatch(verified.text, /name="csrf"|解锁|unlock/i)
  Object.assign(task, { gnss_received: 0, gnss_status: 'no_fix', gnss_reason: 'timeout' })
  Object.assign(task.observation, { state: 'waiting', reason: 'RESULT_REFERENCE', sampleCount: 0 })
  const unopened = await send(controlPage)
  assert.match(unopened.text, /未定位，保留历史位置/); assert.match(unopened.text, /已收齐，待核对/)
  assert.doesNotMatch(unopened.text, /缺槽|整组内容已核对/)
})

test('absent or malformed slot evidence cannot present a verified observation', async () => {
  const { send, task } = locationFixture()
  for (const missing of [null, undefined, {}, [13], [7]]) {
    Object.assign(task.observation, { state: 'verified', reason: null, missing })
    assert.doesNotMatch((await send(controlPage)).text, /已定位|整组内容已核对/)
    assert.equal((await send(api + '/commands/demo-1')).json().observation.state, 'review')
  }
})

test('review, missing final and interrupted observations never present a saved fix as success', async () => {
  const { send, task } = locationFixture()
  for (const reason of ['CONFLICT', 'DIGEST']) {
    Object.assign(task.observation, { state: 'review', reason })
    const page = await send(controlPage)
    assert.match(page.text, /整组待审核/); assert.ok(page.text.includes(reason))
    assert.doesNotMatch(page.text, /已定位|已收齐，待核对|整组内容已核对/)
  }
  Object.assign(task.observation, { state: 'waiting', reason: 'INCOMPLETE', hasFinal: false, missing: [] })
  task.state = 'interrupted'
  const interrupted = await send(controlPage)
  assert.match(interrupted.text, /控制 · 执行中断/); assert.match(interrupted.text, /尚未收到定位终态/)
  assert.match(interrupted.text, /定位中断，无完整结果/); assert.doesNotMatch(interrupted.text, /已定位|定位事件已保存|已收齐，待核对|缺槽/)
  task.state = 'done'
  Object.assign(task.observation, { state: 'verified', reason: null, hasFinal: true })
  task.permit.review = 'NUMBER_MISMATCH'
  const issue = await send(controlPage)
  assert.match(issue.text, /许可待审核 · NUMBER_MISMATCH/); assert.doesNotMatch(issue.text, /已定位/)
})

test('absent, reserved and cancelled permit numbers do not imply acceptance or a completed observation', async () => {
  const { task, send } = locationFixture()
  Object.assign(task, { state: 'sent', task_id: 0, event_id: null, gnss_received: 0, gnss_status: null, observation: null })
  for (const [status, n, label] of [['absent', null, '暂无许可记录 · 等待许可'], ['reserved', 464, '许可已预留'], ['cancelled', 464, '许可已取消']]) {
    Object.assign(task.permit, { status, n, local: n ? 459 : null })
    const page = await send(controlPage)
    assert.ok(page.text.includes(label)); assert.ok(page.text.includes(`本地号 ${n ? 459 : '—'} · 许可号 ${n || '—'}`))
    assert.doesNotMatch(page.text, /控制 · 已受理|已定位|已收齐，待核对|整组内容已核对/)
    assert.deepEqual((await send(api + '/commands/demo-1')).json().permit, task.permit)
  }
})

test('real pending permit, out-of-order final, missing slot, verified group and conflict stay separate in HTML and JSON', async t => {
  const x = new FileStation(); t.after(() => x.close())
  const { broker, send } = fixture()
  x.attach(); x.replay(1, 4); x.issue(); x.replay(5, 21)
  broker.r2.control = x.control
  const event = '000001d0-1'
  const save = (index, site = id, eventId = event, patch = {}) => {
    const body = { v: 1, type: index ? 'location_sample' : 'location', device_id: site, event_id: eventId,
      status: 'no_fix', ...(index ? { index, elapsed_s: 10 * index } : { reason: 'insufficient_samples' }), ...patch }
    return x.store.record({ deviceId: site, clientId: 'fixture', topic: 'demo/up', direction: 'up', receivedAt: start * 1000 + 10800,
      qos: 1, payload: JSON.stringify(body) })
  }
  save(0)
  for (let i = 12; i; --i) if (i !== 7) save(i)
  save(7, other); save(7, id, '000001cb-1')
  const page = await send(controlPage, 'read')
  assert.match(page.text, /结果未知/); assert.match(page.text, /许可关联事件 000001d0-1/)
  assert.match(page.text, /未定位，保留历史位置/); assert.match(page.text, /缺槽 7/)
  assert.doesNotMatch(page.text, /尚无正式结果|事件待回报|整组内容已核对|000001cb-1/)
  for (const path of ['/state', '/commands', '/commands/' + order.request]) {
    const res = await send(api + path, 'read'), body = res.json()
    assert.equal(res.status, 200)
    const row = body.pending === true ? body : body.pending ?? body[0]
    assert.deepEqual([row.task_id, row.event_id, row.permit.n, row.observation.event_id, row.observation.missing], [0, null, 464, event, [7]])
    assert.doesNotMatch(res.text, /"(?:actual|reference|digest|confirmation|salt|fingerprint|original|challenge)"/)
    assert.equal((await send(api.replace(id, other) + path, 'read')).status, 403)
  }
  save(7); x.reopen(); broker.r2.control = x.control
  assert.match((await send(controlPage)).text, /已收齐，待核对/)
  assert.equal(x.control.pending(id).state, 'unknown')
  const digest = 'bd72087ce5b96eb812c991449e77d2a3ba5884d0f4b68c0bf10d28774b3566e2'
  x.control.ledger.recordReference(id, { tip: x.anchor.read(id), generation: 7, confirm: frame(17).plain_hex, expiry: start + 30, digest })
  const verified = await send(controlPage)
  assert.match(verified.text, /整组内容已核对/); assert.match(verified.text, /结果未知/)
  assert.match(verified.text, /name="csrf"/); assert.match(verified.text, /结束超时任务/)
  assert.doesNotMatch(verified.text, /已定位/)
  assert.equal(save(0, id, event, { reason: 'timeout' }), 'location_conflict')
  x.db.exec('DELETE FROM messages'); x.reopen(); broker.r2.control = x.control
  assert.match((await send(controlPage)).text, /整组待审核 · 内容冲突/)
  assert.equal(x.control.pending(id).state, 'unknown')
  x.attach(); x.replay(22, 38)
  assert.equal(x.control.pending(id).awaiting_confirmation, true)
  x.replay(39, 41)
  assert.equal(x.control.pending(id), null)
  const end = (await send(api + '/commands/' + order.request, 'read')).json()
  assert.deepEqual([end.state, end.event_id, end.observation.state, end.observation.reason], ['interrupted', event, 'review', 'CONFLICT'])
  assert.equal(x.counts().confirmed, 1)
})

test('location slots, samples and a formal no-fix event remain distinct from device completion', async () => {
  const { send, task } = fixture()
  Object.assign(task, { op: 'L', state: 'done', gps_progress: 12, gnss_received: 8, event_id: '00000063-1', gnss_status: 'no_fix', gnss_reason: 'timeout' })
  const { text } = await send(controlPage)
  assert.match(text, /已处理 12 \/ 12 时隙 · 已收样本 8 · 事件 00000063-1 · 未定位，保留历史位置 · timeout/)
  assert.equal((await send(api + '/commands/demo-1')).json().gnss_received, 8)
})

test('delivery, receipt, progress and partial photo failure rely on separate task evidence', async () => {
  const { send, task } = fixture()
  for (const [state, expected] of [['queued', /已创建/], ['sent', /投递待确认/], ['unknown', /结果未知，待确认/]]) {
    Object.assign(task, { state, sent_at: 1797341476000 })
    const page = await send(controlPage)
    assert.match(page.text, expected)
    assert.doesNotMatch(page.text, /设备已收到|拍摄成功|已确认释放/)
    if (state !== 'unknown') assert.doesNotMatch(page.text, /已存卡 2/)
  }
  Object.assign(task, { state: 'accepted', code: 1 })
  assert.match((await send(controlPage)).text, /设备已收到并受理/)
  Object.assign(task, { state: 'running', code: 8 })
  assert.match((await send(controlPage)).text, /执行中.*已存卡 2 \/ 4/s)
  Object.assign(task, { state: 'failed', code: 3, reason: 37 })
  assert.match((await send(controlPage)).text, /拍摄失败.*原因码 37.*已存卡 2 \/ 4/s)
  task.reason = 0
  assert.match((await send(controlPage)).text, /设备未提供具体原因/)
  task.state = 'done'
  assert.match((await send(controlPage)).text, /存卡结果不完整，待确认/)
  Object.assign(task, { state: 'done', code: 2, saved_mask: 15, awaiting_confirmation: true,
    terminal_confirmation: { terminal_up_seq: 7, terminal_down_seq: null, released: true, release_up_seq: 9 } })
  const page = await send(controlPage)
  assert.match(page.text, /拍摄成功.*等待终态确认.*已存卡 4 \/ 4.*终态 K 序号待查/s)
  assert.doesNotMatch(page.text, /已确认释放/)
})

test('original request lookup is station-bound and read-only beyond recent history; compare actual report only', async () => {
  const { send, control, state, task, calls, kicked, token } = fixture()
  Object.assign(task, { op: 'C', state: 'done', pending: false, base_version: 6, applied_version: 7, state_epoch: state.state_epoch,
    config: { sample_s: 30, upload_min: 20, minute: [...state.config.minute] } })
  control.list = () => []
  const path = controlPage + '&request=demo-1'
  const page = await send(path, 'read')
  assert.equal(page.status, 200)
  assert.match(page.text, /回读版本及实际配置与提交值一致/)
  assert.doesNotMatch(page.text, /name="csrf"|method="post"|private-data/)
  state.config.sample_s = 45
  assert.match((await send(path)).text, /实际配置与提交值不一致/)
  state.config.version++
  assert.match((await send(path)).text, /最近回读未对应此版本/)
  state.state_epoch = epoch
  assert.match((await send(path)).text, /状态代号不一致/)
  assert.equal((await send(path, 'admin')).status, 403)
  assert.equal((await send(path + '&request=demo-1')).status, 400)
  assert.equal((await send(controlPage + '&request=missing')).status, 404)
  task.device = other
  assert.equal((await send(path)).status, 404)
  const post = { csrf: await token(), request: 'cfg', op: 'C', base_version: 8, sample_s: 30, upload_min: 20, dark_s: 120 }
  assert.equal((await send(api + '/commands', 'op', post)).status, 400)
  assert.deepEqual([calls, kicked], [[], []])
})

test('location start, formal timeout and failure are not inferred from command completion', async () => {
  const { send, task } = fixture()
  Object.assign(task, { op: 'L', state: 'running', gps_progress: 2 })
  assert.match((await send(controlPage)).text, /定位已启动/)
  task.state = 'done'
  assert.doesNotMatch((await send(controlPage)).text, /定位成功|定位超时|定位失败/)
  for (const [gnss_reason, expected] of [['timeout', /定位超时/], ['gnss_error', /定位失败，GNSS 异常/], ['insufficient_samples', /定位失败，有效样本不足/]]) {
    Object.assign(task, { gnss_status: 'no_fix', gnss_reason, event_id: '00000063-1' })
    assert.match((await send(controlPage)).text, expected)
  }
})

test('album filters, Beijing time bounds, progress, station-bound file selection, no inferred mapping', async () => {
  const { send, calls, photo } = fixture()
  const page = await send(album + `&group=99&scope=unset&media_epoch=${epoch}`)
  assert.equal(page.status, 200); assert.match(page.text, /未校时/); assert.match(page.text, /校验中/); assert.match(page.text, /1008 \/ 2000/)
  assert.match(page.text, /下一页/); assert.match(page.text, /page=2/); assert.match(page.text, /src="\/api\/v1\/stations\/ws_dev_demo\/photos\/demo-2\/thumbnail"/)
  assert.doesNotMatch(page.text, /远程命令|共 4 张|private-data|<script/)
  assert.equal(calls[0].params.group, 99); assert.equal(calls[0].params.media_epoch, epoch)
  const query = await send(api + '/photos?scope=timed&from=2026-12-15T00:00&to=2026-12-16T00:00')
  assert.equal(query.json().progress.length, 1); assert.doesNotMatch(query.text, /private-data/)
  assert.equal(calls.at(-1).params.from, Date.UTC(2026, 11, 14, 16) / 1000); assert.equal(calls.at(-1).params.to - calls.at(-1).params.from, 86400)
  for (const q of ['scope=unset&from=1', 'from=2026-02-30', 'group=0', 'page=1&page=2', 'to=2&from=2', 'media_epoch=no']) assert.equal((await send(api + '/photos?' + q)).status, 400)
  assert.match(page.text, /href="\/api\/v1\/stations\/ws_dev_demo\/photos\/demo-2\/view">查看原图/)
  assert.equal((await send(api + '/photos/demo-2/view', 'read')).status, 403)
  assert.equal((await send(api.replace(id, other) + '/photos/demo-2/view')).status, 403)
  for (const file of ['thumbnail', 'view', 'original']) {
    const r = await send(`${api}/photos/demo-2/${file}`)
    assert.equal(r.headers['Content-Type'], 'image/jpeg'); assert.equal(r.text, file === 'thumbnail' ? 'small' : 'full')
    assert.deepEqual(calls.at(-1), { device: id, key: 'demo-2', thumbnail: file === 'thumbnail' })
    assert.match(r.headers['Content-Disposition'], file === 'original' ? /^attachment;/ : /^inline;/)
  }
  assert.equal((await send(api + '/photos/missing/original')).status, 404)
  photo.device_id = other
  assert.equal((await send(api + '/photos')).status, 404)
})

test('album respects media boundaries, treats source as device metadata and separates received bytes from publication', async () => {
  const { send, photos, photo, control } = fixture()
  const second = 'b'.repeat(32)
  control.get = control.list = control.state = () => assert.fail('no task lookup for photo metadata')
  const remote = { ...photo, source: 'remote', command_id: 3, group_count: 4 }
  const local = { ...photo, source: 'local', media_epoch: second, upload_id: 'demo-local' }
  photos.list = async () => ({ rows: [remote, local], page: 1, pages: 2, total: 14 })
  const progress = { ...local, upload_id: 'demo-wait', photo_id: 9, slot: 1, group_count: 4, source: 'scheduled', next_offset: 800, state: 'received' }
  photos.progress = async () => [progress]
  const { text } = await send(album + '&scope=timed&from=2026-12-15&group=99', 'op', null, { cookie: 'ws_theme=dark' })
  assert.match(text, /data-theme="dark"/); assert.match(text, /远程 · 设备声明命令 #3/); assert.match(text, /仅凭编号无法确定对应的控制任务/)
  assert.match(text, /现场/); assert.match(text, /定时/); assert.match(text, /第 2 张 \/ 共 4 张/)
  assert.doesNotMatch(text, /demo-wait\/thumbnail|private-data|href="[^"]*commands|<script/)
  for (const value of [epoch, second]) assert.ok(text.includes(`${album}&amp;group=99&amp;media_epoch=${value}#photos`))
  assert.match(text, /已收齐，待校验/); assert.match(text, /800 \/ 800 B · 100%/); assert.match(text, /<progress [^>]*value="800" max="800"/)
  assert.match(text, /清除筛选/); assert.match(text, /href="[^"&]+&amp;scope=unset&amp;group=99#photos">仅看未校时/)
  assert.match(text, /href="[^"]*scope=timed[^"]*from=2026-12-15T00%3A00%3A00[^"]*group=99[^"]*#uploads">刷新上传状态/)
  const apiProgress = (await send(api + '/photos')).json().progress[0]
  assert.equal(apiProgress.source, 'scheduled'); assert.equal(apiProgress.internal, undefined)
  progress.device_id = other
  assert.equal((await send(api + '/photos')).status, 404)
})

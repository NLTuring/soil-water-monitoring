// Authenticated station pages and form API. The broker owns delivery and idempotency.
import { randomBytes } from 'node:crypto'
import { dashboardUI } from './dashboard.js'
import { localInput } from './history.js'
import { capabilities } from './a3-codec.js'

const { h, href, stationHref, frame, panel, tag, time, empty, table, pageLinks } = dashboardUI
const CONTROL = '/station/control', ALBUM = '/station/photos'
export const r2Page = path => path === CONTROL || path === ALBUM
const api = id => `/api/v1/stations/${encodeURIComponent(id)}`
const identifier = /^[A-Za-z0-9_-]{1,64}$/
const actions = { C: '修改配置', L: '立即定位', 1: '单拍', 4: '四拍' }
const permitStatus = { absent: '暂无许可记录', reserved: '许可已预留', bound: '许可已绑定', cancelled: '许可已取消' }
const status = {
  queued: '已创建，排队等候', sent: '投递待确认，尚无本次设备回执', accepted: '设备已收到并受理', running: '执行中', busy: '设备忙，等待重试',
  done: '已完成', failed: '执行失败', expired: '已过期', version_conflict: '版本冲突，请按实际配置重新编辑',
  bad_argument: '参数无效', interrupted: '执行中断', clock_unset: '时钟未校准', storage_error: '存储异常，待核对',
  unknown: '结果未知，待确认，请勿重复下发', manual_closed_unknown: '已人工结案；设备可能已经执行，结果仍未知',
  released_unknown: '设备已不再执行原任务，但执行结果未知', cancelled: '已取消（原任务未投递）', unsupported: '设备不支持', blocked: '已暂停，等待人工核对',
  device_busy: '已有未决任务，请等候设备确认', clock_or_storage: '请核对设备时钟和存储卡状态',
  idempotency_conflict: '请求编号已被使用，请核对原任务', capability_required: '本站尚未开放此操作',
  counter_exhausted: '命令编号已用尽，控制已暂停', upload_not_found: '本站没有此图片', damaged_file: '图片文件校验失败'
}
const hidden = (name, value) => `<input type="hidden" name="${name}" value="${h(value)}">`
const fail = (statusCode, message, code = 'invalid_request') => { throw Object.assign(new Error(message), { statusCode, code, publicMessage: message }) }
const pick = (obj, fields) => Object.fromEntries(fields.split(' ').filter(k => Object.hasOwn(obj, k)).map(k => [k, obj[k]]))
function permissions (user, id) {
  const rights = user.r2 && Object.hasOwn(user.r2, id) && user.r2[id]
  return new Set(Array.isArray(rights) ? rights : [])
}
// ready is the legacy handshake flag. Only the dispatcher can release a queued action.
const verified = s => Boolean(s?.online && !s.stale && (s.handshake_verified ?? s.ready))
const selectionPending = s => s.permit_enabled === true && (!verified(s) || s.selection_confirmed !== true)
const queueOnly = (s, op) => !verified(s) || s.action_ready !== true ||
  (op === 'L' && s.permit_enabled === true && (selectionPending(s) || s.gnss_busy))
function limits (s) {
  if (s?.protocol !== 1) return '旧站或未收到新版状态，控制已禁用'
  if (s.permit_review) return `许可审核暂停，暂不能提交新任务 · ${s.permit_review}`
  if (s.blocked) return `控制已暂停，需人工核对 · ${s.blocked}`
  if (!verified(s) && s.online && !s.stale) return '当前握手未完成，控制已禁用'
  if (!(s.caps & 15)) return '设备未开放控制能力'
  if (s.clock_ok === false) return '设备时钟未校准，暂不能控制'
  if (s.flags != null && (!(s.flags & 2) || (s.flags & 32))) return '设备存储不可用，暂不能控制'
  return ''
}
function summary (s, photos, pending) {
  const control = limits(s) || (pending ? '本站有未决任务，暂不能提交新任务' : !verified(s) ? '离线或状态过期，提交后排队等候' :
    queueOnly(s) ? '握手已验证，动作未就绪，提交后排队等候' :
    selectionPending(s) ? '握手已验证，Q 已就绪，新定位等待许可选择确认' :
    queueOnly(s, 'L') ? '定位设备忙，新定位提交后排队等候' : '握手已验证，动作通道已就绪')
  const channel = s?.protocol === 1 && (s.caps & 16 ? 'HTTPS' : s.caps & 32 ? 'J/P' : '')
  return `${control} · ${!photos ? '图片服务未启用' : channel ? `设备声明传图能力（${channel}），公网传输未验证` : '未声明传图能力，仍可查阅已入库图片'}`
}
export function r2Links (r2, user, id) {
  const rights = permissions(user, id)
  if (!rights.has('view')) return null
  return { status: summary(stateView(r2.control.state(id)), r2.photos, r2.control.pending(id)), album: rights.has('photo_read') && Boolean(r2.photos) }
}

// Only return display fields. Protocol session material and storage paths stay internal.
const reasonCode = value => value == null ? null : typeof value === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(value) ? value : 'REVIEW'
const count = (value, max = 0xffffffff) => Number.isInteger(value) && value >= 0 && value <= max ? value : null
function stateView (s) {
  if (!s) return null
  const view = { ...pick(s, 'protocol caps clock_source flags utc boot_id state_epoch last_command_id uploaded_id received_at online ready handshake_verified action_ready probe_pending blocked stale clock_ok'),
    config: s.config && pick(s.config, 'version sample_s upload_min dark_s brightness minute') }
  if (typeof s.permit_enabled === 'boolean') view.permit_enabled = s.permit_enabled
  if (typeof s.selection_confirmed === 'boolean') view.selection_confirmed = s.selection_confirmed
  if (s.permit_review !== undefined) view.permit_review = reasonCode(s.permit_review)
  if (s.review_generation !== undefined) view.review_generation = count(s.review_generation, Number.MAX_SAFE_INTEGER)
  if (typeof s.gnss_busy === 'boolean') view.gnss_busy = s.gnss_busy
  else if (Number.isInteger(s.flags)) view.gnss_busy = Boolean(s.flags & 8)
  return view
}
function taskView (id, task) {
  if (!task) return null
  if (task.device !== id) fail(404, '本站没有此任务')
  const view = { ...pick(task, 'device request op command_id state code reason created_at expiry task_id applied_version photo_count saved_mask gps_progress base_version actor event_id gnss_status'),
    config: task.config && pick(task.config, 'sample_s upload_min minute'),
    ...pick(task, 'pending awaiting_confirmation gnss_reason gnss_received state_epoch sent_at closure') }
  if (task.terminal_confirmation) {
    const e = task.terminal_confirmation
    view.terminal_confirmation = { terminal_up_seq: count(e.terminal_up_seq), terminal_down_seq: count(e.terminal_down_seq),
      release_up_seq: count(e.release_up_seq), released: e.released === true }
  }
  const { permit, observation } = task
  if (permit) view.permit = {
    local: count(permit.local), n: count(permit.n), review: reasonCode(permit.review),
    status: typeof permit.status === 'string' && Object.hasOwn(permitStatus, permit.status) ? permit.status : null
  }
  if (observation) {
    const { state, reason, sampleCount, hasFinal, missing } = observation
    view.observation = { state: ['waiting', 'review', 'verified'].includes(state) ? state : 'review', reason: reasonCode(reason),
      sampleCount: count(sampleCount, 12), hasFinal: hasFinal === true,
      missing: Array.isArray(missing) && missing.length <= 12 && missing.every(n => count(n, 12) > 0) ? [...missing] : null }
    if (typeof observation.event_id === 'string' && /^[0-9a-f]{8}-1$/.test(observation.event_id)) {
      view.observation.event_id = observation.event_id
      view.observation.status = ['fix', 'no_fix'].includes(observation.status) ? observation.status : null
      view.observation.final_reason = ['timeout', 'gnss_error', 'insufficient_samples'].includes(observation.final_reason) ? observation.final_reason : null
    }
    if (state === 'verified' && !groupVerified(view.observation)) {
      Object.assign(view.observation, { state: 'review', reason: 'INCOMPLETE' })
    }
  }
  return view
}
function integer (value, min, max, label) {
  if (!/^\d{1,10}$/.test(value) || Number(value) < min || Number(value) > max) fail(400, `${label}应为 ${min}–${max} 的整数`)
  return Number(value)
}
function command (f, rights) {
  const op = f.get('op'), request = f.get('request')
  if (!Object.hasOwn(actions, op) || !request || !identifier.test(request)) fail(400, '操作或请求编号无效')
  if (!rights.has(op === 'C' ? 'configure' : 'control')) fail(403, '无权在本站执行此操作', 'forbidden')
  const allowed = ['csrf', 'request', 'op', 'ttl_s']
  const value = { request, op, ttl_s: integer(f.get('ttl_s') ?? '300', 30, 3600, '有效期（秒）') }
  if (op === 'C') {
    allowed.push('base_version', 'sample_s', 'upload_min', 'clear')
    value.base_version = integer(f.get('base_version'), 1, 0xfffffffe, '原配置版本')
    const minute = []
    for (let i = 1; i <= 4; i++) {
      allowed.push(`time${i}`, `delete${i}`)
      const t = f.get(`time${i}`)
      if (!t || f.has('clear') || f.has(`delete${i}`)) continue
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) fail(400, '拍照时刻应为 HH:mm')
      minute.push(Number(t.slice(0, 2)) * 60 + Number(t.slice(3)))
    }
    minute.sort((a, b) => a - b)
    if (new Set(minute).size !== minute.length) fail(400, '拍照时刻不能重复')
    value.config = { sample_s: integer(f.get('sample_s'), 10, 3600, '采集周期（秒）'),
      upload_min: integer(f.get('upload_min'), 1, 120, '上传周期（分钟）'), minute }
  }
  for (const key of f.keys()) if (!allowed.includes(key)) fail(400, '表单含不支持的字段')
  return value
}
const asTime = n => n == null ? '' : [Math.floor(n / 60), n % 60].map(v => String(v).padStart(2, '0')).join(':')
const plan = cfg => cfg ? cfg.minute.map(asTime).join('、') || '关闭' : '—'
const input = (name, label, min, max, value) => `<label>${label}<input type="number" name="${name}" required min="${min}" max="${max}" value="${h(value)}"></label>`
function comparison (actual, edit) {
  const desired = edit?.config, conflict = edit?.state === 'version_conflict'
  const changed = desired && actual && actual.version !== edit.base_version
  const applied = edit?.state === 'done' && edit.applied_version
  const same = actual && desired && actual.sample_s === desired.sample_s && actual.upload_min === desired.upload_min && plan(actual) === plan(desired)
  const note = conflict ? '版本冲突。此期望值未应用，请核对设备实际值后重新编辑。' :
    applied ? actual?.version !== applied ? `任务生效版本 ${applied}，最近回读未对应此版本。` :
      same ? '设备回读版本及实际配置与提交值一致。' : '设备回读版本相同，但实际配置与提交值不一致，请核对。' :
    changed && edit.pending !== false ? '设备版本与提交基准不同，请等待设备回报，暂勿重提。' : ''
  const title = conflict ? '冲突配置 · 未应用' : !desired ? '暂无未决配置' : edit.pending === false || applied ? '原任务 · 提交值' : '未决配置 · 期望值'
  return (note ? `<p class="notice">${h(note)}</p>` : '') + table(['项目', '设备实际 · 最近上报', title], [
    ['配置版本', h(actual?.version ?? '—'), desired ? `基于 ${h(edit.base_version)}` : '—'],
    ['采集周期（秒）', h(actual?.sample_s ?? '—'), h(desired?.sample_s ?? '—')],
    ['上传周期（分钟）', h(actual?.upload_min ?? '—'), h(desired?.upload_min ?? '—')],
    ['每日拍照（北京）', h(plan(actual)), h(plan(desired))],
    ['亮度（%）', h(actual?.brightness ?? '—'), '现场只读'], ['息屏（秒）', h(actual?.dark_s ?? '—'), '现场只读']
  ])
}
function pendingNote (task) {
  if (task.state === 'unknown') return '结果未知，设备可能已经执行。请核对原请求和现场记录，重复下发可能导致重复执行。核对期间不能提交新任务。'
  if (task.awaiting_confirmation) return '等待终态确认。已收到设备结果，确认完成前不能提交新任务。'
  return '本站有未决任务，等待结果确认后才能再次提交。'
}
function controls (ctx, s, pending, latestConfig) {
  const { id, rights, csrf } = ctx
  const actual = s?.config
  const compare = pending?.op === 'C' ? pending : latestConfig?.state === 'version_conflict' ||
    (latestConfig?.state === 'done' && latestConfig.state_epoch === s?.state_epoch) ? latestConfig : null
  const disabled = limits(s) || (pending ? '请先核对上方未决任务。' : '')
  const can = op => !disabled && rights.has(op === 'C' ? 'configure' : 'control') && (s.caps & capabilities[op])
  const form = (op, fields, label) => `<form method="post" action="${api(id)}/commands" autocomplete="off">${hidden('csrf', csrf(id))}${hidden('request', randomBytes(16).toString('hex'))}${hidden('op', op)}${fields}<button type="submit">${queueOnly(s, op) ? '排队 · ' : ''}${label}</button></form>`
  const times = Array.from({ length: 4 }, (_, i) => `<div><label>时刻 ${i + 1}<input type="time" step="60" name="time${i + 1}" value="${h(asTime(actual?.minute[i]))}"></label><label class="toggle"><input type="checkbox" name="delete${i + 1}">删除时刻 ${i + 1}</label></div>`).join('')
  const edit = can('C') && actual ? form('C', hidden('base_version', actual.version) +
    `<div class="fields">${input('sample_s', '采集周期（秒）', 10, 3600, actual.sample_s)}${input('upload_min', '上传周期（分钟）', 1, 120, actual.upload_min)}${input('ttl_s', '受理有效期（秒）', 30, 3600, 300)}</div>
    <h3>每日拍照 · 北京时间</h3><p class="hint">可填 0–4 个时刻，保存时自动排序。午夜可选 00:00。留空或勾选删除后保存，全部留空即关闭计划。</p>
    <div class="fields r2-times">${times}</div><label class="toggle r2-clear"><input type="checkbox" name="clear">清空全部拍照时刻</label>`, '提交配置') :
    `<p class="hint">${h(disabled || (rights.has('configure') ? '本站未开放配置修改' : '没有本站配置权限'))}</p>`
  const buttons = ['1', '4', 'L'].map(op => can(op) ? form(op, '', actions[op]) : `<button disabled>${actions[op]}</button>`).join('')
  const note = disabled || (!rights.has('control') ? '没有本站动作权限' : '仅启用设备支持的动作。动作须在 300 秒内受理，受理后可继续执行。')
  const locationNote = s?.permit_enabled ? '新定位须同时通过 Q 就绪探测和许可选择确认。单条保存、整组核对与控制终态分别显示，地图位置以站点定位历史为准。' : '定位结果以正式定位事件为准。'
  return `<div id="actions">${panel('远程操作', note, `<div class="actions r2-actions">${buttons}</div><p class="axisnote">拍摄完成只表示设备已存卡。图片上传并通过校验后才在相册可见。${locationNote}</p>`)}</div>` +
    `<div id="config" class="grid r2-config">${panel('配置对照', '设备上报后才更新实际值。亮度和息屏只能在现场调整。', comparison(actual, compare))}` +
    `${panel('设备设置', actual ? `基于设备版本 ${actual.version} 提交完整计划。现场调整亮度或息屏也可能改变版本。` : '等待设备上报配置。', edit)}</div>`
}
function taskProgress (t) {
  if (t.op === '1' || t.op === '4') {
    if (['queued', 'sent'].includes(t.state) || (!t.task_id && !t.saved_mask) || t.saved_mask == null) return '尚无存卡回报'
    const saved = [1, 2, 4, 8].filter(mask => t.saved_mask & mask).length
    return `已存卡 ${saved} / ${t.photo_count || t.op} · 组号 ${t.task_id || '待回报'}`
  }
  if (t.op === 'C') {
    const version = t.applied_version ? `生效版本 ${t.applied_version}` : t.state === 'version_conflict' ? '未应用' : '无生效版本回报'
    return `基于版本 ${t.base_version} · ${version}` + (t.config ? ` · 期望采集 ${t.config.sample_s} 秒、上传 ${t.config.upload_min} 分钟、每日拍照 ${plan(t.config)}` : '')
  }
  const { observation, permit } = t
  const confirmed = t.state === 'done' && (!permit || (permit.status === 'bound' && !permit.review)) &&
    (observation ? groupVerified(observation) && observation.sampleCount === 12 : !permit)
  const final = observation?.status ?? t.gnss_status, reason = observation?.final_reason ?? t.gnss_reason
  const event = t.event_id ? `事件 ${t.event_id}` : observation?.event_id ? `许可关联事件 ${observation.event_id}` : '事件待回报'
  let fix = t.state === 'running' ? '定位已启动，尚无正式结果' : '尚无正式结果'
  if (!observation || observation.hasFinal) {
    if (final === 'fix') fix = confirmed ? '已定位，定位成功' : '单条定位事件已保存，结果待核对'
    if (final === 'no_fix') {
      const failure = reason === 'timeout' ? '定位超时' : reason === 'gnss_error' ? '定位失败，GNSS 异常' :
        reason === 'insufficient_samples' ? '定位失败，有效样本不足' : '定位失败'
      fix = `未定位，保留历史位置${reason ? ` · ${reason}` : ''} · ${failure}`
    }
  }
  return `已处理 ${t.gps_progress ?? '—'} / 12 时隙 · 已收样本 ${observation?.sampleCount ?? t.gnss_received ?? '—'} · ${event} · ${fix}`
}
// An unopened window (timeout or GNSS error) has only a final, with no sample slots.
const completeGroup = o => o.hasFinal && Array.isArray(o.missing) && !o.missing.length && (o.sampleCount === 12 || o.sampleCount === 0)
const groupVerified = o => o.state === 'verified' && !o.reason && completeGroup(o)
function locationDetails (t) {
  const { permit, observation: o } = t
  let details = ''
  if (permit) {
    const wait = permit.status === 'absent' && !permit.review && ['sent', 'unknown'].includes(t.state) ? ' · 等待许可' : ''
    const numbers = `本地号 ${permit.local || '—'} · 许可号 ${permit.n || '—'}`
    const review = permit.review ? tag(`许可待审核 · ${permit.review}`, 'warn') : ''
    details += `<p>${tag((permitStatus[permit.status] || '许可状态待核对') + wait)} ${h(numbers)} ${review}</p>`
  }
  if (!o) return details
  const saved = `单条保存 · 样本 ${o.sampleCount ?? '—'} 条 · ${o.hasFinal ? '定位终态已保存' : '尚未收到定位终态'}`
  const missing = o.missing?.length ? ` · 缺槽 ${o.missing.join('、')}` : ''
  const verified = groupVerified(o)
  let label = '整组未收齐'
  if (o.state === 'review') {
    const problem = o.reason === 'CONFLICT' ? '内容冲突' : o.reason === 'DIGEST' ? '摘要不一致' : '待人工核对'
    label = `整组待审核 · ${problem}${o.reason ? `（${o.reason}）` : ''}`
  } else if (verified) label = '整组内容已核对'
  else if (completeGroup(o) && o.reason === 'RESULT_REFERENCE') label = '已收齐，待核对 · 缺少独立结果摘要'
  else if (t.state === 'interrupted') label = '定位中断，无完整结果'
  return details + `<p>${h(saved + missing)}</p><p>${tag(label, verified ? 'ok' : 'warn')}</p>`
}
function terminalProgress (t) {
  const e = t.terminal_confirmation
  if (!e) return ''
  const committed = e.terminal_up_seq > 0 && e.terminal_down_seq > 0
  const state = committed && e.released && e.release_up_seq > 0 && !t.awaiting_confirmation && !t.pending
    ? `K 已提交，空闲 S#${e.release_up_seq} 已确认释放`
    : committed ? 'K 已提交，等待终态确认与空闲 S' : '终态 K 序号待查，释放待确认'
  return `<p class="hint">终态 S 上行序号 ${h(e.terminal_up_seq ?? '—')} · K 下行序号 ${h(e.terminal_down_seq ?? '—')} · ${h(state)}</p>`
}
function taskActions (ctx, t) {
  if (!ctx.rights.has('configure') || !t.pending) return ''
  const form = (action, label, warning) => `<form method="post" action="${api(ctx.id)}/commands/${encodeURIComponent(t.request)}/${action}" class="r2-task-close">
    ${hidden('csrf', ctx.csrf(ctx.id))}${hidden('command_id', t.command_id)}
    <p class="notice">${warning}</p><label><input type="checkbox" name="confirm" required>我已核对该任务和设备状态，确认${label}</label>
    <label>操作原因（至少 8 个字符）<textarea name="reason" required minlength="8" maxlength="500"></textarea></label>
    <button type="submit">${label}</button></form>`
  if (['queued', 'busy'].includes(t.state) && t.sent_at == null) {
    return form('cancel', '取消未投递任务', '仅适用于尚未投递的任务；提交后该命令号保留在历史记录中。')
  }
  if (t.state === 'unknown' && t.sent_at != null) {
    return form('close', '结束超时任务（结果未知）', '设备可能已经执行。结案不会证明任务未执行；请先核对现场。迟到回执会隔离，新任务会使用更大的命令号。')
  }
  return ''
}
function tasks (items, ctx) {
  if (!items.length) return empty('本站暂无任务。')
  return items.map(t => {
    const location = t.op === 'L'
    const photo = t.op === '1' || t.op === '4'
    const incomplete = photo && t.state === 'done' && t.saved_mask !== 2 ** Number(t.op) - 1
    const style = t.awaiting_confirmation || incomplete ? 'warn' : t.state === 'done' ? 'ok' : ['queued', 'sent', 'accepted', 'running'].includes(t.state) ? '' : 'warn'
    let label = status[t.state] || t.state
    if (location) label = `控制 · ${label}`
    else if (incomplete) label = '存卡结果不完整，待确认'
    else if (t.state === 'done') label = photo ? '拍摄成功，已存卡' : '配置执行成功'
    if (t.state === 'failed') label = photo ? '拍摄失败' : location ? '控制 · 定位失败' : '配置执行失败'
    const failure = ['interrupted', 'failed', 'storage_error'].includes(t.state)
    const detail = t.reason ? ` · 原因${typeof t.reason === 'number' ? '码' : ''} ${h(t.reason)}` : failure ? ' · 设备未提供具体原因' : ''
    const reason = detail + (t.awaiting_confirmation ? ' · 等待终态确认' : '')
    const lookup = href(CONTROL, { id: t.device, request: t.request })
    const closure = t.closure ? `<p class="hint">${t.state === 'manual_closed_unknown' ? '人工结案' : t.state === 'cancelled' ? '已取消' : '设备状态释放'} · ${time(t.closure.at)} · 操作人 ${h(t.closure.actor)}${t.closure.reason ? ` · 原因：${h(t.closure.reason)}` : ''}</p>` : ''
    return `<article class="r2-task"><div><strong>${h(actions[t.op])} #${h(t.command_id)}</strong><p class="hint">${h(t.actor)} · ${time(t.created_at)}</p></div>
      <div>${tag(label, style)}${reason}<p>${h(taskProgress(t))}</p>${closure}${terminalProgress(t)}${location ? locationDetails(t) : ''}${taskActions(ctx, t)}</div>
      <div class="hint">${t.sent_at != null ? `首次投递尝试 ${time(t.sent_at)}<br>` : ''}受理截止 ${time(t.expiry * 1000)}<br>请求 ${h(t.request)}${t.state_epoch ? `<br>状态代号 ${h(t.state_epoch)}` : ''}<br><a href="${lookup}">查询原任务</a></div></article>`
  }).join('')
}
function hero ({ id, station, rights, broker, url }, title, sub, album = false) {
  const request = !album && url.searchParams.get('request')
  const link = (path, label) => `<a href="${href(path, { id })}">${label}</a>`
  const refresh = request ? `<a href="${href(CONTROL, { id, request })}">刷新原任务</a>` : ''
  return `<div class="hero"><div><a href="${stationHref(id)}">← ${h(station.name || id)}</a><h1>${title}</h1><p class="hint">${h(id)} · ${h(sub)}</p></div>
    <div class="actions">${refresh}${link(CONTROL, album || request ? '设备设置与任务' : '刷新状态')}${rights.has('photo_read') && broker.r2.photos ? link(ALBUM, album ? '全部图片' : '彩色相册') : ''}</div></div>`
}
function sectionLinks (links) {
  return `<nav class="r2-nav" aria-label="页内导航">${links.map(([id, label]) => `<a href="#${id}">${label}</a>`).join('')}</nav>`
}
function connection (s, pending) {
  if (!s) return ''
  const probe = s.probe_pending ? tag('只读就绪探测中') : ''
  const ready = !queueOnly(s) && !s.blocked
  const wait = !limits(s) && queueOnly(s, 'L') && !pending ? ' · 排队时有效期照常计算，就绪后才能投递。' : ''
  const action = s.permit_enabled ? (ready ? 'Q 已就绪' : 'Q 未就绪') : (ready ? '动作通道已就绪' : '动作未就绪')
  const selection = s.permit_enabled ? (selectionPending(s) ? tag('新定位等待许可选择确认', 'warn') : tag('定位许可选择已确认')) : ''
  const generation = s.permit_enabled && s.review_generation != null ? ` · 许可审核代次 ${s.review_generation}` : ''
  const busy = s.gnss_busy == null ? '' : tag(s.gnss_busy ? '最近上报 · 定位设备忙' : '最近上报 · 定位设备空闲')
  return `<div class="r2-connection">${tag(s.online ? '在线' : '离线', s.online ? 'ok' : '')}${tag(verified(s) ? '握手已验证' : '当前握手未验证')}${tag(action, ready ? 'ok' : 'warn')}${probe}${selection}${busy}
    <p class="hint">最近上报 ${time(s.received_at)} · ${s.clock_ok ? '时钟已校准' : '时钟未确认'}${s.stale ? ' · 状态已过期' : ''}${generation}${wait}</p></div>`
}
function devicePage (ctx, s, pending, history) {
  const sections = [['actions', '远程操作'], ['config', '配置对照与编辑'], ['tasks', '任务历史']]
  if (pending) sections.unshift(['pending', '未决任务'])
  return hero(ctx, '设备设置与任务', summary(s, ctx.broker.r2.photos, pending)) + sectionLinks(sections) + connection(s, pending) +
    (pending ? `<div id="pending">${panel('未决任务', '', `<p class="notice">${pendingNote(pending)}</p>` + tasks([pending], ctx))}</div>` : '') +
    controls(ctx, s, pending, history.find(t => t.op === 'C')) +
    `<div id="tasks">${panel('任务历史', '最近 40 项，时间为北京时间。受理截止时间不限制已受理任务的执行时长。',
      `<form method="get" action="${CONTROL}">${hidden('id', ctx.id)}<label>原请求编号<input name="request" required maxlength="64" pattern="[A-Za-z0-9_\\-]+"></label><button>查询原任务</button></form>` + tasks(history, ctx))}</div>`
}

function dateSeconds (text) {
  if (!text) return undefined
  if (/^\d+$/.test(text)) return integer(text, 0, 0xffffffff, 'UTC 秒')
  if (!/^\d{4}-\d\d-\d\d(?:T\d\d:\d\d(?::\d\d)?)?$/.test(text)) fail(400, '请输入北京时间或 UTC 秒')
  const full = text.length === 10 ? `${text}T00:00:00` : text.length === 16 ? text + ':00' : text
  const ms = Date.parse(full + '+08:00')
  if (!Number.isFinite(ms) || ms < 0 || ms > 0xffffffff * 1000 || localInput(ms) !== full) fail(400, '拍摄时间无效')
  return ms / 1000
}
function filters (q) {
  const page = integer(q.get('page') ?? '1', 1, 100000000, '页码')
  const from = dateSeconds(q.get('from')), to = dateSeconds(q.get('to'))
  const scope = q.get('scope') || 'all'
  if (!['all', 'timed', 'unset'].includes(scope)) fail(400, '未知时间范围')
  if (scope === 'unset' && (from != null || to != null)) fail(400, '查询未校时照片时请清空时间范围')
  if (from >= to) fail(400, '结束时间必须晚于开始时间')
  const group = q.get('group') ? integer(q.get('group'), 1, 0xffffffff, '组号') : undefined
  const media_epoch = q.get('media_epoch') || undefined
  if (media_epoch && !/^[a-f0-9]{32}$/.test(media_epoch)) fail(400, '媒体代号应为 32 位小写十六进制')
  return { page, scope, from, to, group, media_epoch }
}
const sources = { remote: '远程', scheduled: '定时', local: '现场', unknown: '来源未知' }
const uploads = { uploading: '上传中', receiving: '上传中', received: '已收齐，待校验', verifying: '校验中', committing: '校验中', failed: '上传失败', conflict: '上传冲突', expired: '已过期' }
function origin (row) {
  const label = sources[row.source] || sources.unknown
  const declared = row.source === 'remote' && row.command_id != null ? ` · 设备声明命令 #${row.command_id}` : ''
  return h(label + declared)
}
function albumGroup (id, row) {
  const group = row.group && row.media_epoch ? `<a href="${href(ALBUM, { id, group: row.group, media_epoch: row.media_epoch })}#photos">组 ${h(row.group)}</a>` : `组 ${h(row.group ?? '—')}`
  const shot = row.slot == null ? '' : ` · 第 ${h(row.slot + 1)} 张`
  return group + shot + (row.group_count ? ` / 共 ${h(row.group_count)} 张` : '')
}
function uploadProgress (id, rows) {
  if (!rows.length) return empty('暂无未完成的上传。')
  return rows.map(row => {
    const percent = Math.floor(row.next_offset / row.bytes * 100)
    return `<article class="r2-task"><div><strong>照片 ${h(row.photo_id)}</strong> · ${origin(row)}<p>${albumGroup(id, row)}</p></div>
      <div>${tag(uploads[row.state] || row.state)} · ${h(row.next_offset)} / ${h(row.bytes)} B · ${percent}%
      <progress aria-label="照片 ${h(row.photo_id)} 已接收字节" value="${h(row.next_offset)}" max="${h(row.bytes)}"></progress></div>
      <div class="hint">媒体代号<br>${h(row.media_epoch ?? '—')}</div></article>`
  }).join('')
}
function albumPage (ctx, params, result) {
  const { id } = ctx, { rows, total, pages, page, progress } = result
  const query = { ...params, id, from: params.from == null ? '' : localInput(params.from * 1000), to: params.to == null ? '' : localInput(params.to * 1000) }
  const options = [['all', '全部'], ['timed', '已校时'], ['unset', '未校时']].map(([v, label]) => `<option value="${v}"${v === query.scope ? ' selected' : ''}>${label}</option>`).join('')
  const form = `<div id="filters" class="history-tools"><form class="filters r2-filters" method="get" action="${ALBUM}#photos">${hidden('id', id)}
    <label>时间状态<select name="scope">${options}</select></label><label>拍摄开始<input type="datetime-local" step="1" name="from" value="${query.from}"></label>
    <label>结束（不含）<input type="datetime-local" step="1" name="to" value="${query.to}"></label>
    <label>组号<input type="number" min="1" max="4294967295" name="group" value="${h(query.group)}"></label>
    <label>媒体代号（可选）<input name="media_epoch" maxlength="32" pattern="[a-f0-9]{32}" placeholder="32 位小写十六进制" value="${h(query.media_epoch)}"></label>
    <div class="actions"><button>筛选图片</button><a href="${href(ALBUM, { id })}">清除筛选</a><a href="${href(ALBUM, { id, scope: 'unset', group: query.group, media_epoch: query.media_epoch })}#photos">仅看未校时</a></div>
    <p class="hint">未校时照片请留空起止时间。只填组号可能包含不同媒体中的同号组，点击照片组号可限定媒体。</p></form></div>`
  const cards = rows.map(row => {
    const base = `${api(id)}/photos/${encodeURIComponent(row.upload_id)}`
    const shot = row.time_valid && row.captured_at ? time(row.captured_at * 1000) : '未校时'
    return `<figure><a href="${base}/view" aria-label="查看原图 ${h(row.photo_id)}"><img loading="lazy" src="${base}/thumbnail" alt="照片 ${h(row.photo_id)} · ${shot}"></a>
      <figcaption><strong>${shot}</strong><p>${albumGroup(id, row)}</p><p>${origin(row)}</p>
      <p class="hint">照片 ${h(row.photo_id)} · ${h(row.width)} × ${h(row.height)} · ${h(row.bytes)} B<br>入库 ${time(row.received_at)}<br>媒体 ${h(row.media_epoch)}</p>
      <div class="actions"><a href="${base}/view">查看原图</a><a href="${base}/thumbnail" download>下载缩略图</a><a href="${base}/original" download>下载原图</a></div></figcaption></figure>`
  }).join('')
  const pager = pageLinks(page, pages, p => href(ALBUM, { ...query, page: p }), 'photos')
  const sections = [['filters', '筛选'], ['photos', `已入库 ${total}`], ['uploads', `上传状态 ${progress.length}`]]
  const refresh = `<a href="${href(ALBUM, query)}#uploads">刷新上传状态</a>`
  const tips = '拍摄时间按北京时间筛选，含开始、不含结束。来源和命令号由设备声明，仅凭编号无法确定对应的控制任务。'
  return hero(ctx, '彩色相册', tips, true) + sectionLinks(sections) + form +
    `<div id="uploads">${panel('上传状态', '本站全部未完成上传，不随筛选变化。接收 100% 后仍需校验入库，设备还需另行保存上传进度。', refresh + uploadProgress(id, progress))}</div>` +
    `<div id="photos">${panel('已入库图片', `共 ${total} 张 · 点击组号查看相同媒体下的同组照片。`, pager + (cards ? `<div class="r2-album">${cards}</div>` : empty('本次查询没有图片。')) + pager)}</div>`
}
async function photosFor (photos, id, params) {
  const [result, pending] = await Promise.all([photos.list(id, params), photos.progress(id)])
  const rows = result.rows.map(row => {
    if (row.device_id !== id || !row.upload_id || !identifier.test(row.upload_id)) fail(404, '本站没有此图片')
    return pick(row, 'v device_id media_epoch photo_id group slot group_count captured_at time_valid width height bytes crc32 sha256 source command_id chunk_bytes upload_id received_at')
  })
  const progress = pending.map(row => {
    if ((row.device_id != null && row.device_id !== id) || (row.device != null && row.device !== id)) fail(404, '本站没有此上传')
    return pick(row, 'device_id media_epoch photo_id group slot group_count source command_id upload_id state next_offset bytes chunk_bytes')
  })
  return { ...pick(result, 'page pages total'), rows, progress }
}

export async function handleR2 (ctx) {
  const { req, res, url, broker, user, html, theme, log } = ctx
  const page = r2Page(url.pathname), q = url.searchParams
  const taskAction = /^\/api\/v1\/stations\/([^/]+)\/commands\/([A-Za-z0-9_-]{1,64})\/(cancel|close)$/.exec(url.pathname)
  const route = /^\/api\/v1\/stations\/([^/]+)\/(state|commands|photos)(?:\/([A-Za-z0-9_-]{1,64})(?:\/(thumbnail|view|original))?)?$/.exec(url.pathname)
  const json = (code, value) => res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(value))
  const browser = page || (req.method === 'POST' && /\btext\/html\b/.test(req.headers.accept || ''))
  const render = (title, body, code = 200) => ctx.renderPage
    ? ctx.renderPage({ title, body, code, id })
    : html(code, frame({ title, body, active: 'detail', mode: '按站授权', theme, back: page ? url.pathname + url.search : '/' }))
  let id, submittedConfig
  try {
    if (!page && !route && !taskAction) fail(404, '接口不存在')
    const [, device, kind, key, file] = route || []
    for (const k of q.keys()) if (q.getAll(k).length > 1) fail(400, '查询字段重复')
    id = page ? q.get('id') : taskAction ? taskAction[1] : device
    const station = broker.stations.list().find(s => s.id === id)
    if (!station) fail(404, '找不到站点')
    const rights = permissions(user, id), { control, photos } = broker.r2
    if (taskAction && req.method !== 'POST') fail(405, '该任务操作只接受表单提交')
    const album = url.pathname === ALBUM || kind === 'photos'
    if (!rights.has('view') || (album && !rights.has('photo_read'))) fail(403, '没有本站访问权限', 'forbidden')
    const view = { ...ctx, id, station, rights }
    if (req.method === 'POST') {
      if (taskAction) {
        if (!rights.has('configure')) fail(403, '无权结束本站任务', 'forbidden')
        const f = await ctx.form(id)
        for (const name of f.keys()) if (!['csrf', 'command_id', 'confirm', 'reason'].includes(name)) fail(400, '表单含不支持的字段')
        const commandId = integer(f.get('command_id'), 1, 0xffffffff, '命令编号')
        const current = control.get(id, taskAction[2])
        if (!current || current.command_id !== commandId) fail(409, '任务已变化，请刷新后核对', 'stale_task')
        const reason = f.get('reason') || ''
        if (reason.trim().length < 8 || reason.trim().length > 500) fail(400, '操作原因需为 8–500 个字符')
        const confirm = f.get('confirm') === 'on'
        if (!confirm) fail(400, '请勾选二次确认后提交')
        const task = taskAction[3] === 'cancel'
          ? control.cancelUnsent(id, taskAction[2], user.username, reason, confirm, commandId)
          : control.closeUnknown(id, taskAction[2], user.username, reason, confirm, commandId)
        if (browser) return res.writeHead(303, { Location: `${CONTROL}?${new URLSearchParams({ id })}` }).end()
        return json(200, taskView(id, task))
      }
      if (!route || kind !== 'commands' || key) fail(405, '不支持该请求方法')
      const data = command(await ctx.form(id), rights)
      const pending = taskView(id, control.pending(id))
      // Let Control.issue validate an idempotent replay, including actor and original parameters.
      if (pending && pending.request !== data.request) fail(409, pendingNote(pending), 'DEVICE_BUSY')
      const s = stateView(control.state(id))
      if (s?.permit_review) fail(409, limits(s), 'PERMIT_REVIEW')
      if (limits(s) || !(s.caps & capabilities[data.op])) fail(409, limits(s) || '设备不支持此操作', 'unsupported')
      if (data.op === 'C') submittedConfig = { ...data, state: 'version_conflict' }
      const task = taskView(id, control.issue(id, data, user.username))
      // A dispatch failure cannot undo a committed request; keep its original identity.
      try { await broker.r2.kick?.(id) } catch { log('R2 dispatch deferred') }
      if (browser) return res.writeHead(303, { Location: `${CONTROL}?${new URLSearchParams({ id })}` }).end()
      return json(200, task)
    }
    if (req.method !== 'GET') fail(405, '不支持该请求方法')
    if (album) {
      if (!photos) fail(404, '图片服务未启用')
      if (key) {
        if (!file) fail(404, '找不到此图片路径')
        const thumb = file === 'thumbnail', body = await photos.read(id, key, thumb)
        if (!Buffer.isBuffer(body)) fail(404, '本站没有此图片')
        return res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': body.length,
          'Content-Disposition': `${file === 'original' ? 'attachment' : 'inline'}; filename="${key}${thumb ? '-thumb' : ''}.jpg"` }).end(body)
      }
      const params = filters(q), result = await photosFor(photos, id, params)
      return page ? render('彩色相册', albumPage(view, params, result)) : json(200, result)
    }
    if (file || (key && kind !== 'commands')) fail(404, '接口不存在')
    const request = page ? q.get('request') : key
    if (request != null) {
      if (!identifier.test(request)) fail(400, '请求编号无效')
      const task = taskView(id, control.get(id, request))
      if (!task || task.request !== request) fail(404, '本站没有此任务')
      if (!page) return json(200, task)
      const s = stateView(control.state(id))
      const readback = task.op !== 'C' ? '' : task.state_epoch !== s?.state_epoch ? empty('状态代号不一致，无法核对原配置。') :
        panel('实际配置回读', '以最近设备上报为准，亮度与息屏只读。', comparison(s?.config, task))
      return render('原任务查询', hero(view, '原任务查询', '仅查询本站已保存的结果，不会重新下发。') + connection(s, task.pending) +
        panel('原任务', task.pending ? pendingNote(task) : '', tasks([task], view)) + readback)
    }
    const list = () => control.list(id, 40).map(t => taskView(id, t))
    if (kind === 'commands') return json(200, list())
    const s = stateView(control.state(id)), pending = taskView(id, control.pending(id))
    if (page) return render('设备设置与任务', devicePage(view, s, pending, list()))
    return json(200, { state: s, pending, csrf: rights.has('control') || rights.has('configure') ? ctx.csrf(id) : undefined })
  } catch (err) {
    const code = Number.isInteger(err.statusCode) && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500
    if (code >= 500) log('R2 web request failed')
    const reason = err.statusCode && typeof err.code === 'string' && identifier.test(err.code) ? err.code : 'request_failed'
    const message = err.publicMessage || (err.formError ? err.message :
      status[reason.toLowerCase()] || (code === 409 ? '请求冲突，请刷新后核对设备状态和未决任务' : '请求未完成，请稍后重试'))
    if (!browser) return json(code, { code: reason, message })
    const back = url.pathname === ALBUM ? ALBUM : CONTROL
    const conflict = submittedConfig && reason.toLowerCase() === 'version_conflict'
    const diff = conflict ? comparison(broker.r2.control.state(id)?.config, submittedConfig) : ''
    return render('请求未完成', panel('请求未完成', message, `<p>${h(reason)}</p>${diff}<div class="actions"><a href="${href(back, { id })}${conflict ? '#config' : ''}">${conflict ? '读取最新版本并重新编辑' : '刷新本站页面'}</a><a href="/stations">返回站点名录</a></div>`), code)
  }
}

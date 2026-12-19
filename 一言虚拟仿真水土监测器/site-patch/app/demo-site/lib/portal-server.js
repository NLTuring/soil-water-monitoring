// 登录注册、会话、小言、额度与充值、统一简报。供统一界面路由（web-router.js）调用。
// TokenDance 密钥通过 OAuth 授权获取，按用户加密保存在服务端；站点不再使用共享密钥。
import { randomBytes, createHash, createCipheriv, createDecipheriv } from 'node:crypto'
import { readFileSync, writeFileSync, existsSync, mkdirSync, lstatSync } from 'node:fs'
import { resolve } from 'node:path'
import QRCode from 'qrcode'
import { hashPassword, verifyPassword } from './auth.js'
import { loginPage, accountPage, reportPage, themeOf } from './portal.js'
import { buildReportPdf, findCjkFont } from './report-pdf.js'

const APP_URL = process.env.TOKENDANCE_APP_URL || 'https://tokendance.space/apps/01MA678PWQ171H4CEZ6GYFXQKA'
const TOKEN_BASE = 'https://tokendance.space'
const MODEL = process.env.TOKENDANCE_MODEL || 'deepseek-v4.1-flash-1214'
const CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
const PERIODS = new Set(['24h', '7d', '30d'])

const DATA_WORDS = /(温度|湿度|电导率|酸碱|pH|ph值|指标|数据|监测|读数|土壤|站点|区域|趋势|走势|简报|报告|统计|均值|平均|最高|最低|极值|异常|预警|对比|比较|排名|图表|导出|概况)/
const ANALYZE_WORDS = /(分析|汇总|总结|整理|概括)/
const SCOPE_WORDS = /(当前|这个|这页|页面|这里|上面|情况|站点|区域|数据|指标)/
const SEARCH_WORDS = /(搜索|搜一下|搜一搜|查一下|查查|联网|网上|最新|新闻|资讯|官网|资料|文献|多少钱|价格|哪里有|哪里买|怎么买|哪个好|榜单|排名|政策|标准|规定)/
const wantsData = (text, explicit) => explicit === true || DATA_WORDS.test(text) || (ANALYZE_WORDS.test(text) && SCOPE_WORDS.test(text))
const wantsSearch = (text, explicit) => explicit === true || SEARCH_WORDS.test(text)

const CHAT_PROMPT = page => `你是水滴小言，水土监测网站的中文 AI 助手，形象是一滴水滴。性格温和，说话简洁自然。
用户没有要求分析数据时，就正常聊天或回答问题，不要主动罗列、编造或暗示监测数据。
如果用户想了解监测数据，可以提醒他直接说「总结当前区域」或「对比各站点」。
回答使用中文，控制在 120 字以内。当前页面：${page}`
const ANALYSIS_PROMPT = (page, data) => `你是水滴小言，水土监测网站的中文 AI 助手。用户要求分析监测数据，请只依据下方数据回答，不要编造。
严格使用以下统一格式，每段一行，不要加多余标题或寒暄：
【结论】一句话说明整体情况
【范围】区域、站点数量与周期
【指标】温度、湿度、电导率、pH 的均值与极值
【趋势】温度变化方向与幅度
【提醒】数据来源说明
全文不超过 180 字，语言直白。数据中 simulated 为 true 的站点是模拟站，不是现场实测；只要数据里包含模拟站，必须在【提醒】写明「含模拟站数据，非现场实测」。
当前页面：${page}
监测数据（JSON）：${data}`
const SEARCH_PROMPT = (page, results) => `你是水滴小言，水土监测网站的中文 AI 助手。用户要求联网搜索资料。
以下是本次联网搜索结果（JSON，可能过时或不准确，需要核对）：
${JSON.stringify(results)}
请基于搜索结果回答，引用具体内容时用 [1]、[2] 标注对应结果编号；不要编造结果之外的信息；结果不足以回答时直接说明。
如果搜索结果与用户的问题无关（例如用户只是打招呼或闲聊），请忽略这些结果，直接自然回应，不要提及搜索结果或来源。
回答使用中文，控制在 200 字以内，末尾不要重复列出链接（界面会展示来源）。当前页面：${page}`
const SEARCH_EMPTY_PROMPT = page => `你是水滴小言，水土监测网站的中文 AI 助手。用户要求联网搜索，但本次没有搜到相关结果。
请直接说明没有找到相关资料，并建议换个说法或关键词；不要编造内容。回答使用中文，控制在 80 字以内。当前页面：${page}`

export function createPortal ({ config, getStations, storeFor, sameOrigin, log = () => {} }) {
  const owner = config.web.users[0]
  const stateDir = process.env.PORTAL_STATE_DIR || resolve(process.cwd(), '.portal-state')
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  if (lstatSync(stateDir).isSymbolicLink() || !lstatSync(stateDir).isDirectory()) throw new Error('portal state directory invalid')
  const accountsFile = resolve(stateDir, 'accounts.json'), ledgerFile = resolve(stateDir, 'usage-ledger.json'), vaultFile = resolve(stateDir, 'keys.enc.json')
  const accounts = existsSync(accountsFile) ? JSON.parse(readFileSync(accountsFile, 'utf8')) : []
  const ledger = existsSync(ledgerFile) ? JSON.parse(readFileSync(ledgerFile, 'utf8')) : {}
  const vault = existsSync(vaultFile) ? JSON.parse(readFileSync(vaultFile, 'utf8')) : {}
  const sessions = new Map(), paymentSessions = new Map(), usageLast = new Map(), pendingOAuth = new Map()
  const mode = process.env.TOKENDANCE_MODE === 'mock' ? 'mock' : 'live'
  const reportFont = findCjkFont()
  const allowedHosts = (process.env.OAUTH_ALLOWED_HOSTS || '').split(',').map(s => s.trim()).filter(Boolean)

  /* ───────── 密钥保险箱：每个用户一把，AES-256-GCM 加密 ───────── */
  const encKey = () => {
    const secret = process.env.TOKENDANCE_ENCRYPTION_KEY || ''
    if (secret.length < 32) throw new Error('服务端未配置 TOKENDANCE_ENCRYPTION_KEY（至少 32 个字符）')
    return createHash('sha256').update(secret).digest()
  }
  const seal = value => { const iv = randomBytes(12), cipher = createCipheriv('aes-256-gcm', encKey(), iv), data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]); return { iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64') } }
  const unseal = box => { const d = createDecipheriv('aes-256-gcm', encKey(), Buffer.from(box.iv, 'base64')); d.setAuthTag(Buffer.from(box.tag, 'base64')); return Buffer.concat([d.update(Buffer.from(box.data, 'base64')), d.final()]).toString('utf8') }
  const persistVault = () => writeFileSync(vaultFile, JSON.stringify(vault), { mode: 0o600 })
  const keyOf = username => { const box = vault[username]; if (!box) return null; try { return unseal(box) } catch { return null } }

  const statics = new Map([
    ['/static/assistant-client.js', ['assistant-client.js', 'text/javascript; charset=utf-8']],
    ['/static/portal-client.js', ['portal-client.js', 'text/javascript; charset=utf-8']],
    ['/static/assistant.css', ['assistant.css', 'text/css; charset=utf-8']],
    ['/static/portal.css', ['portal.css', 'text/css; charset=utf-8']]
  ].map(([path, [file, type]]) => [path, { body: readFileSync(new URL(`./${file}`, import.meta.url), 'utf8'), type }]))

  const page = (res, body, status = 200) => { res.setHeader('Content-Security-Policy', CSP); res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' }).end(body) }
  const json = (res, status, body) => { res.setHeader('Content-Security-Policy', CSP); res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(body)) }
  const cookieOf = req => /(?:^|;\s*)sid=([a-f0-9]{64})(?:;|$)/.exec(req.headers.cookie || '')?.[1]
  const sessionOf = req => { const sid = cookieOf(req), s = sid && sessions.get(sid); if (!s) return null; if (s.exp < Date.now()) { sessions.delete(sid); return null } return s }
  // 会话用户沿用配置账号的角色与 R2 权限（用户已确认：新注册账号权限相同）。
  const userFor = username => ({ username, role: owner.role, r2: owner.r2 })

  async function readJson (req, max = 65536) { let n = 0; const parts = []; for await (const c of req) { n += c.length; if (n > max) throw new Error('request_too_large'); parts.push(c) } return JSON.parse(Buffer.concat(parts).toString('utf8')) }
  function parseForm (req) { return new Promise((ok, no) => { let size = 0; const a = []; req.on('data', c => { size += c.length; if (size > 8192) { no(new Error('request_too_large')); req.destroy() } else a.push(c) }); req.on('end', () => { try { ok(Object.fromEntries(new URLSearchParams(Buffer.concat(a).toString('utf8')))) } catch (e) { no(e) } }); req.on('error', no) }) }

  /* ───────── 数据 ───────── */
  function context (region, period) {
    const span = ({ '24h': 86400000, '7d': 604800000, '30d': 2592000000 })[period] || 86400000, from = Date.now() - span
    return getStations().filter(s => !region || s.region === region).map(s => ({
      station: s.name, stationId: s.id, region: s.region, simulated: s._source === 'virtual',
      readings: storeFor(s.id).latestReadings(s.id, Math.min(2000, Math.ceil(span / 60000))).filter(r => r.received_at >= from).slice(0, 120).reverse()
        .map(r => ({ time: r.received_at, temperature_c: r.temperature_c, moisture_pct: r.moisture_pct, ec_us_cm: r.ec_us_cm, ph: r.ph }))
    }))
  }
  function reportRows (region, period) {
    return context(region, period).flatMap(x => {
      const values = x.readings, latest = values.at(-1) || {}, first = values[0] || {}
      return [{ station: x.station, region: x.region, simulated: x.simulated, temperature_c: latest.temperature_c, moisture_pct: latest.moisture_pct, ec_us_cm: latest.ec_us_cm, ph: latest.ph, trend: values.length > 1 ? `${first.temperature_c ?? '—'} → ${latest.temperature_c ?? '—'} °C` : '样本不足' }]
    })
  }
  function summarize (region, period) {
    return context(region, period).map(s => {
      const v = s.readings, latest = v.at(-1) || {}, first = v[0] || {}
      const nums = v.map(r => r.temperature_c).filter(Number.isFinite)
      const delta = Number.isFinite(first.temperature_c) && Number.isFinite(latest.temperature_c) ? +(latest.temperature_c - first.temperature_c).toFixed(2) : null
      return {
        station: s.station, region: s.region, simulated: s.simulated, samples: v.length,
        latest: { temperature_c: latest.temperature_c, moisture_pct: latest.moisture_pct, ec_us_cm: latest.ec_us_cm, ph: latest.ph },
        temperature: nums.length ? { avg: +(nums.reduce((a, b) => a + b, 0) / nums.length).toFixed(2), min: Math.min(...nums), max: Math.max(...nums) } : null,
        trend: delta === null ? '样本不足' : delta > 0.3 ? `上升 ${delta}℃` : delta < -0.3 ? `下降 ${Math.abs(delta)}℃` : '基本持平'
      }
    })
  }

  /* ───────── TokenDance（使用该用户自己授权的密钥） ───────── */
  const authHeaders = (key, withJson = true) => ({ Authorization: `Bearer ${key}`, ...(withJson ? { 'Content-Type': 'application/json' } : {}), 'X-App-URL': APP_URL })
  async function tdJson (key, path, opts = {}) {
    const normalized = path.startsWith('/portal/') ? path : `/portal${path}`
    if (mode === 'mock') return mockApi(normalized, opts)
    const response = await fetch(new URL(normalized, TOKEN_BASE), { ...opts, headers: { ...authHeaders(key, Boolean(opts.body)), ...(opts.headers || {}) }, redirect: 'manual' })
    const payload = await response.json().catch(() => ({}))
    if (!response.ok) { const e = new Error(payload?.error?.message || `TokenDance 请求失败（${response.status}）`); e.status = response.status; e.recoveryAction = response.headers.get('TokenDance-Recovery-Action'); throw e }
    return payload
  }
  function mockApi (path, opts = {}) {
    if (path === '/portal/api/v1/user/balance') return Promise.resolve({ balance: { credits: 1000000, credits_used: 125000, balance: 875000 }, mock: true })
    if (path.startsWith('/portal/api/v1/usage')) return Promise.resolve({ items: [{ id: 'MOCK-001', model_slug: MODEL, provider_name: 'local-mock', created_at: new Date().toISOString(), input_tokens: 42, output_tokens: 61, total_tokens: 103, cost: 0, streaming: true }], total: 0, offset: 0, limit: 20, mock: true })
    if (path === '/portal/api/v1/payment/sessions' && opts.method === 'POST') {
      const body = JSON.parse(opts.body), id = 'MOCK-' + randomBytes(8).toString('hex')
      const session = { id, amount: body.amount, status: 'pending', payment_url: `https://pay.example.com/session/${id}`, alipay_url: null, expired_at: Math.floor(Date.now() / 1000) + 600, created_at: Math.floor(Date.now() / 1000) }
      paymentSessions.set(id, session)
      return Promise.resolve({ session, mock: true })
    }
    if (path.includes('/portal/api/v1/payment/sessions/')) { const id = path.split('/').pop(); return Promise.resolve({ session: paymentSessions.get(id) || { id, status: 'pending' }, mock: true }) }
    throw new Error('未知的本地模拟接口')
  }
  async function searchWeb (key, query, count = 5) {
    const response = await fetch(`${TOKEN_BASE}/gateway/deepseek/v1/tools/search`, {
      method: 'POST', headers: authHeaders(key), redirect: 'manual',
      body: JSON.stringify({ query: query.slice(0, 128), count, ori_question: query.slice(0, 128), need_content: false })
    })
    const payload = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(payload?.error?.message || `搜索服务返回 ${response.status}`)
    return (Array.isArray(payload.results) ? payload.results : []).slice(0, count).map(r => ({
      title: String(r.title || '').slice(0, 120), url: String(r.url || '').slice(0, 300), site: String(r.site_name || '').slice(0, 40),
      date: String(r.date || '').slice(0, 30), summary: String(r.summary || r.snippet || '').replace(/\s+/g, ' ').slice(0, 300)
    })).filter(r => /^https?:\/\//.test(r.url))
  }
  function recordUsage (username, usage) {
    const e = ledger[username] ||= { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, costMicro: 0, lastAt: null }
    e.calls += 1
    e.inputTokens += usage.prompt_tokens || 0
    e.outputTokens += usage.completion_tokens || 0
    e.totalTokens += usage.total_tokens || 0
    e.costMicro += Math.round((usage.cost || 0) * 1e6)
    e.lastAt = new Date().toISOString()
    try { writeFileSync(ledgerFile, JSON.stringify(ledger), { mode: 0o600 }) } catch { /* 账本写入失败不影响对话 */ }
  }

  /* ───────── OAuth：授权获取密钥 ───────── */
  const pkce = () => { const verifier = randomBytes(32).toString('base64url'); return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') } }
  function callbackUrl (req) {
    const host = req.headers.host || ''
    const proto = req.headers['x-forwarded-proto'] === 'https' ? 'https' : 'http'
    const loopback = /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)
    if (!loopback && !allowedHosts.includes(host)) return null
    return `${proto}://${host}/oauth/callback`
  }
  async function exchangeCode (code, verifier) {
    const response = await fetch(`${TOKEN_BASE}/portal/api/v1/auth/keys`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'manual',
      body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: 'S256' })
    })
    const payload = await response.json().catch(() => ({}))
    if (!response.ok || typeof payload.key !== 'string' || payload.key.length < 8) throw new Error(payload?.error?.message || `换取密钥失败（${response.status}）`)
    return payload.key
  }

  /* ───────── 公开路由：登录、注册、静态资源 ───────── */
  async function handlePublic (req, res, url, session) {
    const path = url.pathname
    const asset = statics.get(path)
    if (req.method === 'GET' && asset) { res.setHeader('Content-Security-Policy', CSP); res.writeHead(200, { 'Content-Type': asset.type, 'Cache-Control': 'no-store' }).end(asset.body); return true }
    if (req.method === 'GET' && (path === '/login' || path === '/register')) {
      if (session) return res.writeHead(303, { Location: '/' }).end(), true
      page(res, loginPage({ mode: path === '/register' ? 'register' : 'login' }))
      return true
    }
    if (req.method === 'POST' && path.startsWith('/auth/')) {
      if (!sameOrigin(req)) { res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' }).end('必须从本站表单提交'); return true }
      const f = (req.headers['content-type'] || '').includes('application/json') ? await readJson(req, 4096) : await parseForm(req)
      const name = String(f.username || ''), password = String(f.password || ''), register = path === '/auth/register'
      if (path === '/auth/logout') { sessions.delete(cookieOf(req)); res.writeHead(303, { Location: '/login', 'Set-Cookie': 'sid=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0' }).end(); return true }
      if (!/^[\w.-]{3,32}$/.test(name) || password.length < 10 || password.length > 128) { page(res, loginPage({ message: '用户名需 3–32 位；密码需 10–128 位。', mode: register ? 'register' : 'login' }), 400); return true }
      const existing = accounts.find(x => x.username === name), isOwner = name === owner.username
      if (register) {
        if (existing || isOwner) { page(res, loginPage({ message: '用户名已存在。', mode: 'register' }), 409); return true }
        const record = { username: name, passwordHash: hashPassword(password) }
        accounts.push(record); writeFileSync(accountsFile, JSON.stringify(accounts), { mode: 0o600 })
      } else {
        const stored = isOwner ? owner.passwordHash : existing?.passwordHash
        if (!stored || !(await verifyPassword(password, stored))) { page(res, loginPage({ message: '账号或密码错误。' }), 401); return true }
      }
      const token = randomBytes(32).toString('hex')
      sessions.set(token, { user: userFor(name), exp: Date.now() + 8 * 3600000 })
      res.writeHead(303, { Location: '/', 'Set-Cookie': `sid=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=28800` }).end()
      return true
    }
    return false
  }

  function requireLogin (req, res, url) {
    if (url.pathname.startsWith('/api/')) return json(res, 401, { message: '请先登录。' })
    return page(res, loginPage({ message: '请先登录。' }), 401)
  }

  /* ───────── 登录后的路由 ───────── */
  async function handlePrivate (req, res, url, session) {
    const path = url.pathname, user = session.user

    // OAuth 回调：用户已在 TokenDance 确认授权，带着授权码跳回来。
    if (req.method === 'GET' && path === '/oauth/callback') {
      const pending = pendingOAuth.get(user.username)
      const back = (flag, note = '') => res.writeHead(303, { Location: `/account?oauth=${flag}${note ? `&note=${encodeURIComponent(note)}` : ''}` }).end()
      if (!pending || Date.now() - pending.created > 600000) { pendingOAuth.delete(user.username); return back('expired'), true }
      if (url.searchParams.get('error')) { pendingOAuth.delete(user.username); return back('denied'), true }
      const code = url.searchParams.get('code')
      if (!code || code.length > 2048) { pendingOAuth.delete(user.username); return back('failed', '缺少授权码'), true }
      pendingOAuth.delete(user.username)
      try { const key = await exchangeCode(code, pending.verifier); vault[user.username] = seal(key); persistVault(); return back('ok'), true }
      catch (e) { return back('failed', e.message), true }
    }
    if (req.method === 'POST' && path === '/api/oauth/start') {
      if (!sameOrigin(req)) { json(res, 403, { message: 'origin rejected' }); return true }
      try { encKey() } catch (e) { json(res, 500, { message: e.message }); return true }
      const callback = callbackUrl(req)
      if (!callback) { json(res, 400, { message: '当前访问地址不在授权回调白名单内，请联系管理员在服务端配置 OAUTH_ALLOWED_HOSTS。' }); return true }
      const pair = pkce()
      pendingOAuth.set(user.username, { verifier: pair.verifier, challenge: pair.challenge, created: Date.now() })
      const q = new URLSearchParams({ callback_url: callback, code_challenge: pair.challenge, code_challenge_method: 'S256', app_url: APP_URL, key_name: '水土监测系统' })
      json(res, 200, { url: `${TOKEN_BASE}/auth?${q}` })
      return true
    }

    if (req.method === 'GET' && path === '/account') { page(res, accountPage({ user: user.username, mode, model: MODEL, appUrl: APP_URL, theme: themeOf(req) })); return true }
    if (req.method === 'GET' && path === '/report') {
      const region = url.searchParams.get('region') || '', period = PERIODS.has(url.searchParams.get('period')) ? url.searchParams.get('period') : '24h'
      const rows = reportRows(region, period)
      const avg = key => { const nums = rows.map(x => x[key]).filter(Number.isFinite); return nums.length ? (nums.reduce((a, b) => a + b, 0) / nums.length).toFixed(2) : '—' }
      const regions = [...new Set(getStations().map(s => s.region).filter(Boolean))].sort((a, b) => a.localeCompare(b, 'zh-CN'))
      page(res, reportPage({ user: user.username, theme: themeOf(req), region, period, regions, rows, summary: { temperature: avg('temperature_c'), moisture: avg('moisture_pct'), ec: avg('ec_us_cm'), ph: avg('ph') } }))
      return true
    }
    if (req.method === 'GET' && path === '/api/account/me') { json(res, 200, { user: user.username, mode, model: MODEL, appUrl: APP_URL, linked: Boolean(vault[user.username]), ledger: ledger[user.username] || { calls: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, costMicro: 0 } }); return true }

    // 简报 PDF 不需要 TokenDance 密钥：GET 直接下载，POST 可附带小言简报正文。
    if (path === '/api/report.pdf' && (req.method === 'GET' || req.method === 'POST')) {
      let region = url.searchParams.get('region') || '', period = url.searchParams.get('period') || '24h', brief = ''
      if (req.method === 'POST') {
        if (!sameOrigin(req)) { json(res, 403, { message: 'origin rejected' }); return true }
        const body = await readJson(req, 16384)
        region = String(body.region || '').slice(0, 40); period = PERIODS.has(body.period) ? body.period : '24h'; brief = String(body.brief || '').slice(0, 4000)
      }
      if (!reportFont) { json(res, 503, { message: '未找到可嵌入的中文字体，请设置 REPORT_FONT 指向一个中文 TTF/OTF 文件后重启。' }); return true }
      const rows = reportRows(region, period)
      const avg = key => { const nums = rows.map(x => x[key]).filter(Number.isFinite); return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : NaN }
      const pdf = await buildReportPdf({ rows, region, period, summary: { temperature: avg('temperature_c'), moisture: avg('moisture_pct'), ec: avg('ec_us_cm'), ph: avg('ph') }, brief, font: reportFont })
      res.setHeader('Content-Security-Policy', CSP)
      res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Disposition': 'attachment; filename="soil-monitor-summary.pdf"' }).end(pdf)
      return true
    }

    // 以下接口需要该用户自己的 TokenDance 密钥。
    const needsKey = ['/api/account/balance', '/api/account/usage', '/api/payment/sessions', '/api/assistant/stream'].includes(path) || path.startsWith('/api/payment/sessions/')
    if (!needsKey) return false
    const key = keyOf(user.username)
    if (!key && mode !== 'mock') { json(res, 401, { message: '还没有完成 TokenDance 授权，小言暂时无法使用。', recoveryAction: 'reauthorize_api_key' }); return true }

    if (req.method === 'GET' && path === '/api/account/balance') {
      try { const payload = await tdJson(key, '/api/v1/user/balance'); json(res, 200, { balance: payload.balance, mock: mode === 'mock' }) } catch (e) { json(res, e.status || 502, { message: e.message, recoveryAction: e.recoveryAction }) }
      return true
    }
    if (req.method === 'GET' && path === '/api/account/usage') {
      if (Date.now() - (usageLast.get(user.username) || 0) < 1000) { json(res, 429, { message: '用量查询每秒最多一次，请稍后再试。' }); return true }
      usageLast.set(user.username, Date.now())
      try { json(res, 200, await tdJson(key, '/api/v1/usage?limit=20')) } catch (e) { json(res, e.status || 502, { message: e.message, recoveryAction: e.recoveryAction }) }
      return true
    }
    if (req.method === 'POST' && path === '/api/payment/sessions') {
      if (!sameOrigin(req)) { json(res, 403, { message: 'origin rejected' }); return true }
      const { amount, confirmed } = await readJson(req, 4096)
      if (confirmed !== true || !Number.isInteger(amount) || amount < 1 || amount > 100000) { json(res, 400, { message: '请确认 1–100000 元的整数充值金额。' }); return true }
      try {
        const result = await tdJson(key, '/api/v1/payment/sessions', { method: 'POST', body: JSON.stringify({ amount }) }), s = result.session
        if (!s || s.amount !== amount || typeof s.id !== 'string' || typeof s.payment_url !== 'string') throw new Error('支付会话返回格式不正确')
        if (mode === 'live' && (!s.status_url || !s.status_url.startsWith('https://tokendance.space/portal/api/v1/payment/sessions/'))) throw new Error('支付状态地址不合法')
        paymentSessions.set(`${user.username}:${s.id}`, s)
        const qr = await QRCode.toString(s.payment_url, { type: 'svg', margin: 1, width: 220, color: { dark: '#20211c', light: '#ffffff' } })
        json(res, 201, { session: { id: s.id, amount: s.amount, status: s.status, payment_url: s.payment_url, alipay_url: s.alipay_url || null, expired_at: s.expired_at, created_at: s.created_at }, qr, mock: mode === 'mock' })
      } catch (e) { json(res, e.status || 502, { message: e.message, recoveryAction: e.recoveryAction }) }
      return true
    }
    if (req.method === 'GET' && path.startsWith('/api/payment/sessions/')) {
      const id = path.split('/').pop(), saved = paymentSessions.get(`${user.username}:${id}`)
      if (!saved) { json(res, 404, { message: '未找到该充值会话' }); return true }
      try {
        const result = mode === 'mock' ? await mockApi(`/portal/api/v1/payment/sessions/${encodeURIComponent(id)}`) : await tdJson(key, saved.status_url.replace('https://tokendance.space/portal', ''))
        json(res, 200, { session: { id: saved.id, amount: saved.amount, status: result.session?.status || 'pending', paid_at: result.session?.paid_at || null, expired_at: saved.expired_at }, mock: mode === 'mock' })
      } catch (e) { json(res, e.status || 502, { message: e.message, recoveryAction: e.recoveryAction }) }
      return true
    }
    if (req.method === 'POST' && path === '/api/assistant/stream') {
      if (!sameOrigin(req)) { json(res, 403, { message: 'origin rejected' }); return true }
      const input = await readJson(req)
      const text = String(input.text || '').slice(0, 2000), page_ = String(input.page || '').slice(0, 200), selection = String(input.selection || '').slice(0, 800)
      const region = String(input.region || '').slice(0, 40), period = PERIODS.has(input.period) ? input.period : '24h'
      const messages = (Array.isArray(input.messages) ? input.messages : []).filter(m => m && ['user', 'assistant'].includes(m.role) && typeof m.content === 'string').slice(-6).map(m => ({ role: m.role, content: m.content.slice(0, 1200) }))
      if (!text) { json(res, 400, { message: '请输入你想说的话。' }); return true }
      const analyze = wantsData(text, input.analysis)
      if (analyze && input.authorizeData !== true) { json(res, 428, { message: '需要开启数据访问才能分析监测数据。', needConsent: true }); return true }
      const where = `${page_}${selection ? `；用户选中的文字：${selection}` : ''}`
      const search = !analyze && wantsSearch(text, input.search)
      let sources = [], searchNote = ''
      if (search) { try { sources = await searchWeb(key, text) } catch (e) { searchNote = `联网搜索未成功（${e.message}），本次回答未参考外部资料。` } }
      const system = analyze ? ANALYSIS_PROMPT(where, JSON.stringify({ region: region || '全部区域', period, stations: summarize(region, period) }).slice(0, 9000))
        : search ? (sources.length ? SEARCH_PROMPT(where, sources) : SEARCH_EMPTY_PROMPT(where)) : CHAT_PROMPT(where)
      let response
      try {
        response = await fetch(`${TOKEN_BASE}/gateway/v1/chat/completions`, { method: 'POST', headers: authHeaders(key), body: JSON.stringify({ model: MODEL, messages: [{ role: 'system', content: system }, ...messages, { role: 'user', content: text }], stream: true }), redirect: 'manual' })
      } catch { json(res, 502, { message: '模型服务暂时连不上，请稍后再试。' }); return true }
      if (!response.ok) {
        const err = await response.json().catch(() => ({}))
        const code = String(err?.error?.code || ''), detail = String(err?.error?.message || '')
        const recovery = response.headers.get('TokenDance-Recovery-Action') || (response.status === 402 || /balance|credit|余额|额度/.test(code + detail) ? 'top_up_balance' : null)
        if (recovery === 'reauthorize_api_key') { vault.delete(user.username); persistVault() }
        json(res, response.status, { message: recovery === 'top_up_balance' ? '额度不足，充值后即可继续。' : (detail || `模型请求失败（${response.status}）`), recoveryAction: recovery })
        return true
      }
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; connect-src 'self'; frame-ancestors 'none'" })
      if (search) res.write(`data: ${JSON.stringify({ sources, notice: searchNote || (sources.length ? '' : '没有搜到相关资料。') })}\n\n`)
      const reader = response.body.getReader(), decoder = new TextDecoder()
      let tail = '', usage = null
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        res.write(Buffer.from(value))
        tail = (tail + decoder.decode(value, { stream: true })).slice(-4000)
        for (const line of tail.split('\n')) {
          if (!line.startsWith('data:')) continue
          const raw = line.slice(5).trim()
          if (!raw || raw === '[DONE]') continue
          try { const item = JSON.parse(raw); if (item.usage) usage = item.usage } catch { /* 忽略不完整的行 */ }
        }
      }
      if (usage) recordUsage(user.username, usage)
      res.end()
      return true
    }
    return false
  }

  return { handlePublic, handlePrivate, requireLogin, sessionOf, mode, reportFont }
}

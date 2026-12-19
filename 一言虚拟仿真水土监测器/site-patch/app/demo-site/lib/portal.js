// 登录注册、个人中心、统一简报页面。复用主站外壳与配色，样式见 portal.css。
import { readFileSync } from 'node:fs'
import { dashboardUI } from './dashboard.js'

const { frame } = dashboardUI
const siteCss = readFileSync(new URL('./dashboard.css', import.meta.url), 'utf8')
const portalCss = readFileSync(new URL('./portal.css', import.meta.url), 'utf8')
const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => entities[c])
const yuan = micro => Number.isFinite(micro) ? (micro / 1e6).toFixed(2) : '--'
const periods = { '24h': '近 24 小时', '7d': '近 7 天', '30d': '近 30 天' }

export const drop = (cls = '') => `<svg class="drop ${cls}" viewBox="0 0 64 80" aria-hidden="true"><path class="drop-body" d="M32 3C21 21 9 33 9 49a23 23 0 0 0 46 0C55 33 43 21 32 3z"/><path class="drop-shine" d="M19 41c2-9 7-16 12-23"/><circle class="drop-eye" cx="25" cy="48" r="3.1"/><circle class="drop-eye" cx="39" cy="48" r="3.1"/><path class="drop-smile" d="M26 57c3.6 3 8.4 3 12 0"/></svg>`

export function themeOf (req) {
  const m = /(?:^|;\s*)ws_theme=(light|dark|auto)(?:;|$)/.exec(req.headers.cookie || '')
  return m ? m[1] : 'light'
}

function shell ({ active, title, body, theme }) {
  let html = frame({ active: '', title, body, unified: true, portal: true, theme, view: '' })
  html = html.replace('</head>', '<link rel="stylesheet" href="/static/portal.css?v=oauth-2"></head>')
  const current = active === 'report' ? '<a href="/report">统一简报</a>' : '<a href="/account">个人中心</a>'
  const label = active === 'report' ? '统一简报' : '个人中心'
  html = html.replace(current, `<a href="/${active}" aria-current="page">${label}</a>`)
  return html.replace('</body>', '<script src="/static/portal-client.js?v=oauth-2" defer></script></body>')
}

export function loginPage ({ message = '', mode = 'login' } = {}) {
  const register = mode === 'register'
  return `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${register ? '注册' : '登录'} · 水土监测</title><style>${siteCss}${portalCss}</style></head>
<body class="auth-page"><div class="auth">
<section class="auth-brand">
  <div>
    ${drop('auth-drop')}
    <h1>读懂脚下的<em>土地</em>，<br>从一句提问开始。</h1>
    <p class="lead">水土监测平台 · 水滴小言 AI 助手。平时陪你聊，需要时把多地指标整理成一份简报。</p>
    <ul class="auth-points">
      <li><b>1</b>总览、地图、趋势，一处登录全站通行</li>
      <li><b>2</b>小言按需分析，不主动堆砌数据</li>
      <li><b>3</b>统一简报一键导出中文 PDF</li>
    </ul>
  </div>
  <span class="auth-stamp">真实设备 + 模拟站</span>
</section>
<main class="auth-main"><div class="auth-card">
  <div class="auth-tabs" role="tablist">
    <button type="button" role="tab" id="tab-login" aria-controls="form-login" aria-selected="${!register}">登录</button>
    <button type="button" role="tab" id="tab-register" aria-controls="form-register" aria-selected="${register}">注册</button>
  </div>
  <p class="auth-msg" role="status">${esc(message)}</p>
  <form class="auth-form" id="form-login" action="/auth/login" method="post" role="tabpanel" aria-labelledby="tab-login"${register ? ' hidden' : ''}>
    <h2>欢迎回来</h2>
    <p class="hint">登录后查看监测数据，并与小言对话。</p>
    <label class="field"><span>用户名</span><input name="username" autocomplete="username" required minlength="3" maxlength="32" pattern="[\\w.\\-]{3,32}" placeholder="3–32 位字母、数字或 . _ -"></label>
    <label class="field"><span>密码</span><input name="password" type="password" autocomplete="current-password" required minlength="10" maxlength="128" placeholder="至少 10 位"></label>
    <button class="auth-submit" type="submit">登录</button>
  </form>
  <form class="auth-form" id="form-register" action="/auth/register" method="post" role="tabpanel" aria-labelledby="tab-register"${register ? '' : ' hidden'}>
    <h2>创建账号</h2>
    <p class="hint">注册后即可使用小言，额度按需自行充值。</p>
    <label class="field"><span>用户名</span><input name="username" autocomplete="username" required minlength="3" maxlength="32" pattern="[\\w.\\-]{3,32}" placeholder="3–32 位字母、数字或 . _ -"></label>
    <label class="field"><span>密码</span><input id="reg-password" name="password" type="password" autocomplete="new-password" required minlength="10" maxlength="128" placeholder="至少 10 位"></label>
    <div class="auth-meter"><div class="track"><i id="reg-meter-bar"></i></div><small id="reg-meter-text">密码强度</small></div>
    <button class="auth-submit" type="submit">注册并登录</button>
  </form>
  <p class="auth-foot">本机演示环境，账号仅保存在本机副本内。模型调用与支付由 TokenDance 提供。</p>
</div></main>
</div><script src="/static/portal-client.js?v=oauth-2" defer></script></body></html>`
}

export function accountPage ({ user, mode, model, appUrl, theme }) {
  const live = mode === 'live'
  const body = `
<div class="portal-hero">
  <div><p class="eyebrow">账号</p><h1>个人中心</h1></div>
  <div class="who">当前账号 <b>${esc(user)}</b>
    <form action="/auth/logout" method="post"><button class="refresh" type="submit">退出登录</button></form>
  </div>
</div>
<section class="panel" id="auth">
  <div class="head"><div><h2>TokenDance 授权</h2><p class="hint">小言使用你自己 TokenDance 账户的额度，需要先授权一把 API Key。</p></div></div>
  <p>当前状态：<span class="tag" id="key-status">读取中</span></p>
  <div class="actions"><button type="button" id="oauth-start">授权 / 重新授权</button></div>
  <p class="hint" id="oauth-note">授权后密钥只保存在服务端（AES-256-GCM 加密），不会下发浏览器；你可以在 TokenDance 控制台随时禁用或删除它。</p>
</section>
<div class="portal-grid">
  <section class="panel wallet" aria-labelledby="wallet-title">
    <p class="eyebrow" id="wallet-title">TokenDance 账户额度</p>
    <div class="wallet-amount"><span>¥</span><b id="balance-amount">--</b></div>
    <div class="wallet-bar" aria-hidden="true"><i id="balance-bar"></i></div>
    <div class="wallet-split">
      <span>总额 <b id="balance-credits">--</b></span>
      <span>已用 <b id="balance-used">--</b></span>
      <span class="tag" id="balance-mode">${live ? '正式接口' : '离线模拟'}</span>
    </div>
    <div class="wallet-actions">
      <button type="button" id="refresh-balance">刷新额度</button>
      <a class="button" href="#recharge">去充值</a>
    </div>
  </section>
  <section class="panel">
    <div class="head"><div><h2>我的小言用量</h2><p class="hint">按本机账号统计的 Token 消耗与估算费用。</p></div></div>
    <div class="ledger">
      <div><span>对话次数</span><b id="ledger-calls">--</b></div>
      <div><span>输入 Token</span><b id="ledger-in">--</b></div>
      <div><span>输出 Token</span><b id="ledger-out">--</b></div>
      <div><span>累计费用</span><b id="ledger-cost">--</b></div>
    </div>
    <p class="hint" id="ledger-note">对话完成后自动累计。</p>
  </section>
</div>
<section class="panel" id="recharge">
  <div class="head"><div><h2>充值</h2><p class="hint">额度不足时在这里充值，支付完成后自动到账。</p></div></div>
  <div class="recharge-amounts" role="group" aria-label="常用金额">
    <button type="button" data-amount="10" aria-pressed="true">¥10</button>
    <button type="button" data-amount="30" aria-pressed="false">¥30</button>
    <button type="button" data-amount="50" aria-pressed="false">¥50</button>
    <button type="button" data-amount="100" aria-pressed="false">¥100</button>
  </div>
  <div class="recharge-row">
    <label>金额（元）<input id="recharge-amount" type="number" min="1" max="100000" step="1" value="10" inputmode="numeric"></label>
    <button type="button" id="create-payment">创建充值会话</button>
    <span class="hint" id="payment-hint">单笔 1–100000 元整数，不会自动扣费。</span>
  </div>
  <div class="pay" id="pay-box" hidden>
    <div class="pay-qr" id="pay-qr" aria-label="支付二维码"></div>
    <div>
      <h3 id="pay-title">扫码支付</h3>
      <p class="hint" id="pay-sub">请使用微信或支付宝扫码；移动端请点击「打开支付宝」。</p>
      <p class="pay-status" id="pay-status" role="status" data-state="pending">等待支付…</p>
      <div class="pay-actions">
        <a class="button" id="pay-alipay" hidden>打开支付宝</a>
        <button type="button" id="pay-check">查询支付状态</button>
        <button type="button" id="pay-cancel">收起</button>
      </div>
      <textarea class="pay-url" id="pay-url" readonly aria-label="支付二维码内容"></textarea>
      <ol><li>扫码或唤起支付宝后完成支付</li><li>页面每 3 秒自动查询一次状态</li><li>状态变为「已支付」后额度自动刷新</li></ol>
    </div>
  </div>
</section>
<section class="panel">
  <div class="head"><div><h2>最近用量</h2><p class="hint">TokenDance 账户最近 20 条调用记录。</p></div>
    <button type="button" class="refresh" id="refresh-usage">刷新用量</button></div>
  <div id="usage-result"><p class="hint">点击「刷新用量」读取记录。</p></div>
</section>
<section class="panel">
  <div class="head"><div><h2>模型与接入</h2><p class="hint">模型密钥由你授权后加密保存在服务端，不下发浏览器。</p></div></div>
  <dl>
    <dt>模型</dt><dd>${esc(model)}</dd>
    <dt>应用归因</dt><dd>${esc(appUrl)}</dd>
    <dt>密钥来源</dt><dd>OAuth 授权获取（每个账号一把，费用从你自己的账户余额扣除）</dd>
    <dt>运行模式</dt><dd>${live ? '正式接口（TokenDance 实时）' : '离线模拟'}</dd>
    <dt>充值到账</dt><dd>支付状态为 paid 才确认到账，随后自动刷新额度</dd>
  </dl>
</section>`
  return shell({ active: 'account', title: '个人中心', body, theme })
}

export function reportPage ({ user, theme, region, period, regions, rows, summary }) {
  const q = new URLSearchParams({ region, period }).toString()
  const option = (v, text, selected) => `<option value="${esc(v)}"${selected ? ' selected' : ''}>${esc(text)}</option>`
  const metric = (label, value, caption) => `<div class="metric"><span>${esc(label)}</span><b>${esc(value)}</b><small>${esc(caption)}</small></div>`
  const body = `
<div class="portal-hero">
  <div><p class="eyebrow">多地指标 · 统一格式</p><h1>统一简报</h1></div>
  <div class="who"><b>${rows.length}</b> 座站点 · ${esc(region || '全部区域')} · ${esc(periods[period] || period)}</div>
</div>
<div class="note-strip">本页同时包含真实站与模拟站：模拟站在名称旁标注「模拟站 · 非现场」，其数值不是现场实测。</div>
<form class="filters report-filters" method="get" action="/report" id="report-filters">
  <label>所属区域<select name="region">${option('', '全部区域', !region)}${regions.map(r => option(r, r, r === region)).join('')}</select></label>
  <label>观测周期<select name="period">${Object.entries(periods).map(([v, text]) => option(v, text, v === period)).join('')}</select></label>
  <button type="submit">应用筛选</button>
</form>
<div class="metrics">
  ${metric('站点数', rows.length, region || '全部区域')}
  ${metric('温度均值', summary.temperature, '℃')}
  ${metric('湿度均值', summary.moisture, '%')}
  ${metric('电导率均值', summary.ec, 'µS/cm')}
  ${metric('pH 均值', summary.ph, '酸碱度')}
</div>
<section class="panel brief">
  <div class="brief-head">${drop('mini-drop')}
    <div><h2>小言简报</h2><p class="hint">按「结论 / 范围 / 指标 / 趋势 / 提醒」统一格式生成，可直接导出 PDF。</p></div>
  </div>
  <div class="brief-out" id="brief-out" aria-live="polite"></div>
  <div class="brief-tools">
    <button type="button" id="brief-generate">让小言生成简报</button>
    <a class="button" id="brief-pdf" href="/api/report.pdf?${q}">下载中文 PDF</a>
  </div>
</section>
<section class="panel">
  <div class="head"><div><h2>站点明细</h2><p class="hint">温度首末取所选周期内首条与末条有效读数，缺测不补零。</p></div></div>
  <div class="scroller"><table>
    <thead><tr><th scope="col">站点</th><th scope="col">区域</th><th scope="col">温度 ℃</th><th scope="col">湿度 %</th><th scope="col">电导率 µS/cm</th><th scope="col">pH</th><th scope="col">温度首末</th><th scope="col">来源</th></tr></thead>
    <tbody>${rows.map(x => `<tr><td>${esc(x.station)}</td><td>${esc(x.region)}</td><td>${esc(x.temperature_c ?? '—')}</td><td>${esc(x.moisture_pct ?? '—')}</td><td>${esc(x.ec_us_cm ?? '—')}</td><td>${esc(x.ph ?? '—')}</td><td>${esc(x.trend)}</td><td>${x.simulated ? '模拟' : '实测'}</td></tr>`).join('')}</tbody>
  </table></div>
</section>`
  return shell({ active: 'report', title: '统一简报', body, theme })
}

export { yuan }

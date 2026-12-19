// 登录注册切换、个人中心、统一简报页面的交互。
(() => {
  const d = document, $ = id => d.getElementById(id)
  const yuan = micro => Number.isFinite(micro) ? '¥' + (micro / 1e6).toFixed(2) : '--'
  const num = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 0 })
  async function api (url, opts) {
    const r = await fetch(url, opts)
    const body = await r.json().catch(() => ({}))
    if (!r.ok) throw Object.assign(new Error(body.message || '请求未完成'), { recoveryAction: body.recoveryAction })
    return body
  }
  function paint (el, text) {
    el.textContent = ''
    for (const part of String(text).split(/(【[^】\n]{1,14}】)/)) {
      if (!part) continue
      if (part.startsWith('【')) { const s = d.createElement('strong'); s.textContent = part; el.append(s) } else el.append(d.createTextNode(part))
    }
  }

  /* ───────── 登录 / 注册 ───────── */
  const tabLogin = $('tab-login'), tabRegister = $('tab-register'), formLogin = $('form-login'), formRegister = $('form-register')
  if (tabLogin && formLogin) {
    const show = register => {
      tabLogin.setAttribute('aria-selected', String(!register))
      tabRegister.setAttribute('aria-selected', String(register))
      formLogin.hidden = register
      formRegister.hidden = !register
      const first = (register ? formRegister : formLogin).querySelector('input')
      if (first) first.focus()
    }
    tabLogin.onclick = () => show(false)
    tabRegister.onclick = () => show(true)
    const pw = $('reg-password'), bar = $('reg-meter-bar'), text = $('reg-meter-text')
    if (pw) pw.addEventListener('input', () => {
      const v = pw.value
      let score = 0
      if (v.length >= 10) score++
      if (v.length >= 14) score++
      if (/[A-Z]/.test(v) && /[a-z]/.test(v)) score++
      if (/\d/.test(v)) score++
      if (/[^\w]/.test(v)) score++
      if (bar) bar.style.width = (v ? Math.max(12, Math.round(score / 5 * 100)) : 0) + '%'
      if (text) text.textContent = !v ? '密码强度' : score <= 2 ? '偏弱' : score <= 3 ? '适中' : '很强'
    })
  }

  /* ───────── 个人中心 ───────── */
  const walletAmount = $('balance-amount')
  if (walletAmount) {
    const bar = $('balance-bar'), credits = $('balance-credits'), used = $('balance-used'), modeTag = $('balance-mode')
    const payBox = $('pay-box'), payQr = $('pay-qr'), payTitle = $('pay-title'), payStatus = $('pay-status')
    const payAlipay = $('pay-alipay'), payUrl = $('pay-url'), amountInput = $('recharge-amount'), hint = $('payment-hint')
    let timer = null, session = null

    const setBalance = b => {
      walletAmount.textContent = Number.isFinite(b.balance) ? (b.balance / 1e6).toFixed(2) : '--'
      credits.textContent = yuan(b.credits)
      used.textContent = yuan(b.credits_used)
      if (bar) bar.style.width = b.credits > 0 ? Math.max(2, Math.round(b.balance / b.credits * 100)) + '%' : '0%'
    }
    const refreshBalance = async () => {
      walletAmount.textContent = '…'
      try {
        const x = await api('/api/account/balance')
        setBalance(x.balance || {})
        if (modeTag) modeTag.textContent = x.mock ? '离线模拟' : '正式接口'
        if (hint && hint.textContent.startsWith('额度读取失败')) hint.textContent = ''
      } catch (e) {
        walletAmount.textContent = '--'
        if (hint) hint.textContent = e.recoveryAction === 'reauthorize_api_key' ? '还没有完成 TokenDance 授权，授权后才能查看额度。' : '额度读取失败：' + e.message
      }
    }
    $('refresh-balance').onclick = refreshBalance

    // 授权状态与授权入口
    const keyStatus = $('key-status'), oauthNote = $('oauth-note'), oauthStart = $('oauth-start')
    const oauthFlag = new URLSearchParams(location.search).get('oauth')
    const oauthMessages = { ok: '授权成功，小言现在使用你的 TokenDance 账户额度。', denied: '你取消了授权。', expired: '授权请求已过期，请重新发起。', failed: '授权失败，请重试。' }
    if (oauthNote && oauthFlag) {
      const note = new URLSearchParams(location.search).get('note')
      oauthNote.textContent = (oauthMessages[oauthFlag] || '授权未完成。') + (note ? `（${note}）` : '')
      history.replaceState(null, '', location.pathname + location.hash)
    }
    if (oauthStart) oauthStart.onclick = async () => {
      try {
        const x = await api('/api/oauth/start', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
        location.assign(x.url)
      } catch (e) { if (oauthNote) oauthNote.textContent = '无法发起授权：' + e.message }
    }

    const loadMe = async () => {
      try {
        const me = await api('/api/account/me')
        const l = me.ledger || {}
        $('ledger-calls').textContent = num.format(l.calls || 0)
        $('ledger-in').textContent = num.format(l.inputTokens || 0)
        $('ledger-out').textContent = num.format(l.outputTokens || 0)
        $('ledger-cost').textContent = yuan(l.costMicro || 0)
        $('ledger-note').textContent = me.mode === 'live' ? '费用按模型返回的每次调用成本累计。' : '当前为离线模拟，费用为模拟值。'
        if (keyStatus) { keyStatus.textContent = me.linked ? '已授权' : '未授权'; keyStatus.className = me.linked ? 'tag ok' : 'tag warn' }
        if (!me.linked && oauthNote && !oauthFlag) oauthNote.textContent = '还没有授权。点「授权 / 重新授权」后，在 TokenDance 页面确认即可。'
      } catch { $('ledger-note').textContent = '用量读取失败。' }
    }

    const renderUsage = items => {
      const box = $('usage-result')
      box.textContent = ''
      if (!items || !items.length) { const p = d.createElement('p'); p.className = 'hint'; p.textContent = '没有用量记录。'; box.append(p); return }
      const wrap = d.createElement('div'); wrap.className = 'scroller'
      const table = d.createElement('table')
      const head = d.createElement('tr')
      for (const h of ['时间', '模型', '输入 Token', '输出 Token', '费用', '状态']) { const th = d.createElement('th'); th.scope = 'col'; th.textContent = h; head.append(th) }
      const thead = d.createElement('thead'); thead.append(head); table.append(thead)
      const tbody = d.createElement('tbody')
      for (const row of items) {
        const tr = d.createElement('tr')
        const cells = [
          row.created_at ? new Date(row.created_at).toLocaleString('zh-CN') : '—',
          row.model_slug || row.model_id || '—',
          num.format(row.input_tokens ?? 0), num.format(row.output_tokens ?? 0),
          yuan(row.cost), row.error ? '失败' : '完成'
        ]
        for (const v of cells) { const td = d.createElement('td'); td.textContent = String(v); tr.append(td) }
        tbody.append(tr)
      }
      table.append(tbody); wrap.append(table); box.append(wrap)
    }
    $('refresh-usage').onclick = async () => {
      const box = $('usage-result')
      box.textContent = '正在读取…'
      try { const x = await api('/api/account/usage'); renderUsage(x.items) } catch (e) { box.textContent = '用量读取失败：' + e.message }
    }

    const stopPolling = () => { if (timer) { clearTimeout(timer); timer = null } }
    const setStatus = (text, state) => { payStatus.textContent = text; payStatus.dataset.state = state || 'pending' }
    const check = async () => {
      const r = await api('/api/payment/sessions/' + encodeURIComponent(session.id))
      const st = r.session?.status
      if (st === 'paid') {
        stopPolling(); setStatus('支付已到账，额度已刷新。', 'paid'); refreshBalance()
        // 小言那边有因余额不足而挂起的提问：到账后回到原页面自动重发。
        try {
          const pending = sessionStorage.getItem('xiaoyan.retry')
          if (pending) {
            const info = JSON.parse(pending)
            sessionStorage.setItem('xiaoyan.retry.go', '1')
            setStatus('支付已到账，正在返回小言并重试刚才的提问…', 'paid')
            setTimeout(() => location.assign(info.page || '/'), 1200)
          }
        } catch { /* 没有挂起的提问 */ }
        return 'paid'
      }
      if (st === 'pending') { setStatus('等待支付…（每 3 秒自动查询）', 'pending'); return 'pending' }
      stopPolling(); setStatus('本次支付未完成：' + (st || '未知') + '。如需继续，请重新创建会话。', 'fail')
      return st
    }
    const poll = async () => {
      if (!session) return
      if (Date.now() >= session.expired_at * 1000) { stopPolling(); setStatus('充值会话已过期，请重新创建。', 'fail'); return }
      try { if (await check() === 'pending') timer = setTimeout(poll, 3000) } catch { timer = setTimeout(poll, 5000) }
    }

    d.querySelectorAll('.recharge-amounts button').forEach(b => {
      b.onclick = () => {
        d.querySelectorAll('.recharge-amounts button').forEach(x => x.setAttribute('aria-pressed', String(x === b)))
        amountInput.value = b.dataset.amount
      }
    })
    amountInput.oninput = () => d.querySelectorAll('.recharge-amounts button').forEach(x => x.setAttribute('aria-pressed', String(x.dataset.amount === amountInput.value)))

    $('create-payment').onclick = async () => {
      const amount = Number(amountInput.value)
      if (!Number.isInteger(amount) || amount < 1 || amount > 100000) { hint.textContent = '金额需为 1–100000 元的整数。'; return }
      if (!confirm(`确认创建 ${amount} 元充值会话？支付需要你本人完成，页面不会自动扣费。`)) return
      stopPolling()
      hint.textContent = '正在创建充值会话…'
      try {
        const result = await api('/api/payment/sessions', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ amount, confirmed: true }) })
        session = result.session
        hint.textContent = result.mock ? '当前为离线模拟，不会真实扣费。' : '会话已创建，请在下方完成支付。'
        payTitle.textContent = `扫码支付 ¥${session.amount}`
        payUrl.value = session.payment_url || ''
        payQr.textContent = ''
        if (result.qr) {
          const doc = new DOMParser().parseFromString(result.qr, 'image/svg+xml')
          const svg = doc.documentElement
          if (svg && svg.nodeName.toLowerCase() === 'svg') payQr.append(d.importNode(svg, true))
        }
        if (session.alipay_url) { payAlipay.href = session.alipay_url; payAlipay.hidden = false } else payAlipay.hidden = true
        payBox.hidden = false
        setStatus('等待支付…', 'pending')
        timer = setTimeout(poll, 3000)
      } catch (e) {
        hint.textContent = '创建失败：' + e.message
        if (e.recoveryAction === 'top_up_balance') hint.textContent = '账户余额不足，请先完成充值。'
      }
    }
    $('pay-check').onclick = () => { if (session) check().catch(e => setStatus('查询失败：' + e.message, 'fail')) }
    $('pay-cancel').onclick = () => { stopPolling(); payBox.hidden = true; session = null }

    refreshBalance()
    loadMe()
  }

  /* ───────── 统一简报 ───────── */
  const briefOut = $('brief-out')
  if (briefOut) {
    const q = new URLSearchParams(location.search)
    const region = q.get('region') || '', period = q.get('period') || '24h'
    const btn = $('brief-generate')
    const form = $('report-filters')
    if (form) form.querySelectorAll('select').forEach(s => { s.onchange = () => form.submit() })
    // 有小言简报时，把正文一起送进 PDF；没有则直接下载基础简报。
    const pdfLink = $('brief-pdf')
    if (pdfLink) pdfLink.onclick = async e => {
      const brief = briefOut.textContent.trim()
      if (!brief || brief.startsWith('小言正在汇总')) return
      e.preventDefault()
      try {
        const r = await fetch('/api/report.pdf', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ region, period, brief }) })
        if (!r.ok) { const err = await r.json().catch(() => ({})); briefOut.textContent = err.message || 'PDF 生成失败。'; return }
        const url = URL.createObjectURL(await r.blob()), a = d.createElement('a')
        a.href = url; a.download = 'soil-monitor-summary.pdf'; d.body.append(a); a.click(); a.remove()
        setTimeout(() => URL.revokeObjectURL(url), 4000)
      } catch { briefOut.textContent = 'PDF 下载失败，请稍后再试。' }
    }
    btn.onclick = async () => {
      btn.disabled = true
      briefOut.textContent = '小言正在汇总…'
      try {
        const res = await fetch('/api/assistant/stream', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: '请生成当前筛选范围的统一简报', analysis: true, authorizeData: true, region, period, page: location.pathname + location.search, messages: [] })
        })
        const type = res.headers.get('content-type') || ''
        if (!res.ok || type.includes('application/json')) {
          const err = await res.json().catch(() => ({}))
          briefOut.textContent = err.recoveryAction === 'top_up_balance' ? '额度不足，请先到个人中心充值。' : (err.message || '简报生成失败。')
          return
        }
        const reader = res.body.getReader(), decoder = new TextDecoder()
        let buffer = '', answer = ''
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          const rows = buffer.split('\n')
          buffer = rows.pop()
          for (const row of rows) {
            if (!row.startsWith('data:')) continue
            const raw = row.slice(5).trim()
            if (!raw || raw === '[DONE]') continue
            try { const piece = JSON.parse(raw).choices?.[0]?.delta?.content; if (piece) { answer += piece; paint(briefOut, answer) } } catch {}
          }
        }
        if (!answer) briefOut.textContent = '小言这次没有返回内容。'
      } catch { briefOut.textContent = '网络中断，请稍后再试。' } finally { btn.disabled = false }
    }
  }
})()

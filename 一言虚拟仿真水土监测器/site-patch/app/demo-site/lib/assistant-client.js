// 水滴小言悬浮助手：日常对话为主，用户要求时才分析监测数据。
(() => {
  const d = document, $ = id => d.getElementById(id)
  const DROP = '<svg class="drop" viewBox="0 0 64 80" aria-hidden="true"><path class="drop-body" d="M32 3C21 21 9 33 9 49a23 23 0 0 0 46 0C55 33 43 21 32 3z"/><path class="drop-shine" d="M19 41c2-9 7-16 12-23"/><circle class="drop-eye" cx="25" cy="48" r="3.1"/><circle class="drop-eye" cx="39" cy="48" r="3.1"/><path class="drop-smile" d="M26 57c3.6 3 8.4 3 12 0"/></svg>'
  const store = {
    get (k, fallback) { try { const v = localStorage.getItem('xiaoyan.' + k); return v === null ? fallback : v === 'true' } catch { return fallback } },
    set (k, v) { try { localStorage.setItem('xiaoyan.' + k, String(v)) } catch {} }
  }

  const root = d.createElement('aside')
  root.id = 'droplet'
  root.innerHTML = `<button id="droplet-fab" type="button" aria-expanded="false" aria-controls="droplet-panel">${DROP}<span>小言</span><i class="dot" aria-hidden="true"></i></button>
<section id="droplet-panel" role="dialog" aria-label="水滴小言助手">
  <header id="droplet-head">${DROP}
    <div class="who"><strong>水滴小言</strong><small id="droplet-model">DeepSeek V4.1 Flash</small></div>
    <div id="droplet-wallet"><span id="droplet-balance">额度 --</span><a href="/account#recharge">充值</a></div>
    <button id="droplet-close" type="button" aria-label="关闭小言">×</button>
  </header>
  <div id="droplet-log" aria-live="polite"></div>
  <div id="droplet-chips">
    <button type="button" data-chat="你好呀，简单介绍一下你自己">打个招呼</button>
    <button type="button" data-analysis="请总结当前页面的监测数据">总结当前页面</button>
    <button type="button" data-analysis="对比各区域的指标差异，指出需要注意的站点">多地对比</button>
    <button type="button" data-search="帮我联网搜索一下水土保持的最新政策">联网搜一下</button>
    <button type="button" data-pdf>导出 PDF</button>
  </div>
  <div id="droplet-compose">
    <textarea id="droplet-input" rows="2" maxlength="2000" placeholder="和小言聊聊，或让我分析数据、联网搜索…"></textarea>
    <div id="droplet-toggles">
      <label id="droplet-consent" title="开启后，小言在你要求分析数据时才能读取监测指标"><input type="checkbox" id="droplet-consent-box">数据访问</label>
      <label id="droplet-search" title="开启后每次提问都会联网搜索；关闭时只有你明确要求搜索才会联网"><input type="checkbox" id="droplet-search-box">联网搜索</label>
    </div>
    <div id="droplet-row">
      <button type="button" id="droplet-voice" title="语音输入">语音</button>
      <button type="button" id="droplet-speak" aria-pressed="false" title="朗读回复">朗读</button>
      <button type="button" id="droplet-send">发送</button>
    </div>
    <div id="droplet-status" role="status"></div>
  </div>
</section>`
  d.body.append(root)

  const panel = $('droplet-panel'), fab = $('droplet-fab'), log = $('droplet-log'), input = $('droplet-input')
  const statusEl = $('droplet-status'), sendBtn = $('droplet-send'), consentBox = $('droplet-consent-box'), searchBox = $('droplet-search-box')
  const voiceBtn = $('droplet-voice'), speakBtn = $('droplet-speak'), balanceEl = $('droplet-balance')
  const query = new URLSearchParams(location.search)
  const region = query.get('region') || '', period = query.get('period') || '24h'
  let history = [], busy = false, greeted = false, last = null

  consentBox.checked = store.get('consent', true)
  searchBox.checked = store.get('search', false)
  speakBtn.setAttribute('aria-pressed', String(store.get('speak', false)))
  consentBox.onchange = () => store.set('consent', consentBox.checked)
  searchBox.onchange = () => store.set('search', searchBox.checked)

  function open (on) {
    panel.classList.toggle('open', on)
    fab.setAttribute('aria-expanded', String(on))
    if (on) {
      if (!greeted) { greeted = true; bubble('你好，我是小言。平时可以陪你聊；想让我看数据时，直接说「总结当前区域」「对比各站点」；想查外部资料时，说「搜索一下…」或打开「联网搜索」。', 'bot') }
      loadBalance()
      input.focus()
    }
  }
  fab.onclick = () => open(!panel.classList.contains('open'))
  $('droplet-close').onclick = () => open(false)
  d.addEventListener('keydown', e => { if (e.key === 'Escape' && panel.classList.contains('open')) open(false) })

  function bubble (text, who) {
    const p = d.createElement('p')
    p.className = 'msg ' + who
    paint(p, text)
    log.append(p)
    log.scrollTop = log.scrollHeight
    return p
  }
  // 只用文本节点渲染：【小标题】与 **加粗** 用 <strong>，避免把模型输出当 HTML 执行。
  function paint (el, text) {
    el.textContent = ''
    for (const part of String(text).split(/(【[^】\n]{1,14}】|\*\*[^*\n]{1,80}\*\*)/)) {
      if (!part) continue
      const bold = part.startsWith('【') || part.startsWith('**')
      if (bold) { const s = d.createElement('strong'); s.textContent = part.startsWith('**') ? part.slice(2, -2) : part; el.append(s) } else el.append(d.createTextNode(part))
    }
  }
  const status = text => { statusEl.textContent = text || '' }

  async function loadBalance () {
    try {
      const r = await fetch('/api/account/balance', { headers: { accept: 'application/json' } })
      const b = await r.json().catch(() => ({}))
      balanceEl.textContent = r.ok && b.balance && Number.isFinite(b.balance.balance) ? '额度 ¥' + (b.balance.balance / 1e6).toFixed(2) : '额度 --'
    } catch { balanceEl.textContent = '额度 --' }
  }

  // 联网搜索的来源：只渲染服务端给定的 http(s) 链接，标题与链接都用文本节点写入。
  function showSources (after, list) {
    const box = d.createElement('div')
    box.className = 'sources'
    const label = d.createElement('span')
    label.textContent = `来源（${list.length}）`
    box.append(label)
    list.forEach((s, i) => {
      const a = d.createElement('a')
      a.href = s.url
      a.target = '_blank'
      a.rel = 'noopener noreferrer'
      a.textContent = `[${i + 1}] ${s.title || s.site || s.url}`
      a.title = s.url
      box.append(a)
    })
    after.after(box)
    log.scrollTop = log.scrollHeight
  }

  function sysBubble (text, ...actions) {
    const p = bubble(text, 'sys')
    actions.filter(Boolean).forEach((action, i) => {
      const b = action.href ? d.createElement('a') : d.createElement('button')
      if (action.href) b.href = action.href; else b.type = 'button'
      b.textContent = action.label
      if (action.onClick) b.onclick = action.onClick
      p.append(i === 0 ? d.createElement('br') : d.createTextNode(' '), b)
    })
    return p
  }

  // 记住因余额不足而挂起的提问：充值到账后回到本页自动重发。
  function saveRetry (text, opts) {
    try { sessionStorage.setItem('xiaoyan.retry', JSON.stringify({ text, opts: opts || {}, page: location.pathname + location.search, ts: Date.now() })) } catch {}
  }
  function clearRetry () { try { sessionStorage.removeItem('xiaoyan.retry'); sessionStorage.removeItem('xiaoyan.retry.go') } catch {} }

  function fail (err) {
    if (err && err.needConsent) {
      sysBubble('这需要读取监测数据。开启「数据访问」后我就能分析。', { label: '开启数据访问', onClick: () => { consentBox.checked = true; store.set('consent', true); if (last) send(last.text, last.opts) } })
      return
    }
    const action = err && err.recoveryAction
    if (action === 'top_up_balance') {
      if (last) saveRetry(last.text, last.opts)
      sysBubble('额度不足，充值后就能继续和我对话。充值到账后我会自动重试刚才的提问。',
        { label: '去充值', href: '/account#recharge' },
        last ? { label: '重试', onClick: () => send(last.text, last.opts) } : null)
      return
    }
    if (action === 'api_key_quota') { sysBubble('这把密钥的周期额度用完了，可以等额度重置，或重新授权一把。', { label: '重新授权', href: '/account#auth' }); return }
    if (action === 'reauthorize_api_key') { sysBubble('还没有完成 TokenDance 授权，或密钥已失效。授权后小言才能使用。', { label: '去授权', href: '/account#auth' }); return }
    sysBubble((err && err.message) || '请求未完成，请稍后再试。')
  }

  async function send (text, opts = {}) {
    if (busy || !text) return
    busy = true; sendBtn.disabled = true
    last = { text, opts }
    bubble(text, 'user')
    input.value = ''
    const bot = bubble('', 'bot')
    bot.classList.add('thinking')
    status('小言正在思考…')
    try {
      const res = await fetch('/api/assistant/stream', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          text,
          messages: history.slice(-8),
          page: location.pathname + location.search,
          region, period,
          selection: (getSelection()?.toString() || '').slice(0, 800),
          authorizeData: consentBox.checked,
          analysis: opts.analysis === true,
          search: opts.search === true || searchBox.checked
        })
      })
      const type = res.headers.get('content-type') || ''
      if (!res.ok || type.includes('application/json')) {
        const err = await res.json().catch(() => ({}))
        bot.remove()
        status('')
        fail(err)
        return
      }
      const reader = res.body.getReader(), decoder = new TextDecoder()
      let buffer = '', answer = '', usage = null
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
          try {
            const item = JSON.parse(raw)
            if (Array.isArray(item.sources)) {
              if (item.notice) sysBubble(item.notice)
              if (item.sources.length) { showSources(bot, item.sources); status(`已联网搜索，找到 ${item.sources.length} 条来源`) } else status('')
              continue
            }
            const piece = item.choices?.[0]?.delta?.content
            if (piece) { answer += piece; paint(bot, answer); log.scrollTop = log.scrollHeight }
            if (item.usage) usage = item.usage
          } catch {}
        }
      }
      bot.classList.remove('thinking')
      if (!answer) paint(bot, '（小言这次没有返回内容）')
      clearRetry()
      history.push({ role: 'user', content: text }, { role: 'assistant', content: answer })
      if (usage) {
        const total = usage.total_tokens ?? ((usage.prompt_tokens || 0) + (usage.completion_tokens || 0))
        const cost = Number.isFinite(usage.cost) ? ' · 约 ¥' + usage.cost.toFixed(6) : ''
        status(`本次 ${total} tokens${cost}`)
      } else status('')
      if (store.get('speak', false) && window.speechSynthesis) {
        window.speechSynthesis.cancel()
        const u = new SpeechSynthesisUtterance(answer.replace(/【|】/g, ''))
        u.lang = 'zh-CN'
        window.speechSynthesis.speak(u)
      }
      loadBalance()
    } catch {
      bot.classList.remove('thinking')
      paint(bot, '网络中断，请稍后再试。')
      status('')
    } finally {
      busy = false; sendBtn.disabled = false
    }
  }

  sendBtn.onclick = () => send(input.value.trim())
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(input.value.trim()) }
  })
  $('droplet-chips').onclick = e => {
    const b = e.target.closest('button')
    if (!b) return
    if (b.dataset.chat) send(b.dataset.chat)
    else if (b.dataset.analysis) send(b.dataset.analysis, { analysis: true })
    else if (b.dataset.search) send(b.dataset.search, { search: true })
    else if (b.dataset.pdf !== undefined) location.assign('/api/report.pdf?' + new URLSearchParams({ region, period }).toString())
  }

  let recognition = null
  voiceBtn.onclick = () => {
    const R = window.SpeechRecognition || window.webkitSpeechRecognition
    if (!R) { status('当前浏览器不支持语音输入'); return }
    if (recognition) { recognition.stop(); return }
    recognition = new R()
    recognition.lang = 'zh-CN'
    recognition.interimResults = false
    voiceBtn.dataset.on = 'true'
    status('正在聆听…')
    recognition.onresult = e => { input.value = e.results[0][0].transcript; input.focus() }
    recognition.onerror = () => status('语音输入未完成')
    recognition.onend = () => { voiceBtn.dataset.on = 'false'; recognition = null; if (statusEl.textContent === '正在聆听…') status('') }
    recognition.start()
  }
  speakBtn.onclick = () => {
    const on = speakBtn.getAttribute('aria-pressed') !== 'true'
    speakBtn.setAttribute('aria-pressed', String(on))
    store.set('speak', on)
    if (!on && window.speechSynthesis) window.speechSynthesis.cancel()
    status(on ? '已开启朗读' : '已关闭朗读')
  }

  // 充值到账后从个人中心跳回来：自动打开面板并重发挂起的提问。
  try {
    const raw = sessionStorage.getItem('xiaoyan.retry'), go = sessionStorage.getItem('xiaoyan.retry.go')
    if (raw && go === '1') {
      sessionStorage.removeItem('xiaoyan.retry.go')
      const info = JSON.parse(raw)
      if (info && info.text && Date.now() - (info.ts || 0) < 1800000) {
        open(true)
        setTimeout(() => send(info.text, info.opts || {}), 600)
      }
    }
  } catch { /* 没有挂起的提问 */ }
})()

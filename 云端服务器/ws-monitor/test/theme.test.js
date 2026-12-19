import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Store } from '../lib/store.js'
import { startWeb } from '../lib/web.js'
import { startBroker } from '../lib/broker.js'
import { hashPassword } from '../lib/auth.js'

test('theme switch: cookie only, login required, return path stays on dashboard pages', async () => {
  const config = { mqtt: { host: '127.0.0.1', port: 0 }, devices: [], observers: [], web: { host: '127.0.0.1', port: 0, users: [{ username: 'admin', passwordHash: hashPassword('pw') }] } }
  const store = new Store(':memory:')
  const broker = await startBroker({ config, store, log: () => {} })
  const web = await startWeb({ config, store, broker, log: () => {} })
  const base = 'http://127.0.0.1:' + web.port
  const auth = { Authorization: 'Basic ' + Buffer.from('admin:pw').toString('base64') }
  const go = (path, headers = {}) => fetch(base + path, { headers: { ...auth, ...headers }, redirect: 'manual' })
  try {
    assert.equal((await fetch(base + '/theme?set=dark', { redirect: 'manual' })).status, 401)
    const r = await go('/theme?set=dark&back=' + encodeURIComponent('/region?period=7d'))
    assert.equal(r.status, 303)
    assert.equal(r.headers.get('location'), '/region?period=7d')
    assert.match(r.headers.get('set-cookie'), /^ws_theme=dark; Path=\/; .*SameSite=Lax; HttpOnly$/)
    for (const back of ['https://evil.example/', '//evil.example/', '/theme?set=light', '/static/leaflet.js', 'javascript:alert(1)']) {
      assert.equal((await go('/theme?set=light&back=' + encodeURIComponent(back))).headers.get('location'), '/', back)
    }
    assert.equal((await go('/theme?set=purple')).status, 400)

    assert.match(await (await go('/')).text(), /<html lang="zh-CN" data-theme="auto">/)
    const dark = await (await go('/map', { Cookie: 'x=1; ws_theme=dark' })).text()
    assert.match(dark, /data-theme="dark"/)
    assert.match(dark, /href="\/theme\?set=light&amp;back=%2Fmap"/)
    assert.match(dark, /<a href="\/theme\?set=dark&amp;back=%2Fmap" aria-current="true">深色<\/a>/)
    assert.match(await (await go('/', { Cookie: 'ws_theme="><script>' })).text(), /data-theme="auto"/)
  } finally { await web.close(); await broker.close(); store.close() }
})

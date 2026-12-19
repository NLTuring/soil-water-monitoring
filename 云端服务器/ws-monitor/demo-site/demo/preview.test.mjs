import test from 'node:test'
import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../lib/store.js'
import { regionTrend } from '../lib/analytics.js'
import { renderDashboard } from '../lib/dashboard.js'
import { dashboardHandler } from '../lib/web-router.js'
import { createDemo, stations } from './preview.mjs'

const password = 'offline-fixture-only'
const slot = 30000, minute = 60000, hour = 60 * minute, day = 24 * hour
const initialCount = 1537
const metricKeys = ['temperature_c', 'moisture_pct', 'ec_us_cm', 'ph']
const regionCounts = { 上海: 2, 杭州: 1, 青岛: 2, 日照: 2, 连云港: 2, 南京: 2, 苏州: 2, 无锡: 2, 淮安: 2 }

async function request (demo, url, authorized = true, headers = {}) {
  const req = Object.assign(Readable.from([]), { url, method: 'GET', headers: authorized
    ? { ...headers, authorization: 'Basic ' + Buffer.from(`demo:${password}`).toString('base64') } : headers })
  const res = { headers: {}, setHeader (key, value) { this.headers[key] = value },
    writeHead (status, extra) { this.status = status; Object.assign(this.headers, extra); return this },
    end (value) { this.body = String(value ?? ''); this.bytes = Buffer.byteLength(value ?? '') } }
  await demo.handle(req, res)
  return res
}

function seedLegacyStation (store, station, anchor) {
  const boot = 'd3a00001'
  const put = (t, object) => store.record({ receivedAt: t, deviceId: station.id, clientId: station.clientId,
    topic: station.up, direction: 'up', qos: 1, payload: JSON.stringify({ v: 1, device_id: station.id, ...object }) })
  for (let t = anchor - 30 * day; t <= anchor; t += hour) {
    const seq = t / slot
    assert.equal(put(t, { boot_id: boot, seq, batch: boot + seq.toString(16).padStart(8, '0'), slot: 0, total: 1,
      sampled_at: t / 1000, valid: true, temperature_c: 17.25, moisture_pct: 37.5, ec_us_cm: 371, ph: 6.75 }), 'reading')
  }
  assert.equal(put(anchor, { type: 'location', event_id: `${boot}-1`, status: 'fix', hdop_x100: 100, sats_used: 8,
    utc: new Date(anchor).toISOString().slice(0, 19).replace(/\D/g, ''),
    lat_e6: Math.round(station.lat * 1e6), lon_e6: Math.round(station.lon * 1e6) }).kind, 'location')
}

test('an old demo database gains denser history without changing rows or filling a downtime gap', t => {
  const dir = mkdtempSync(join(tmpdir(), 'soil-demo-'))
  const file = join(dir, 'demo.sqlite'), anchor = Date.UTC(2026, 6, 8, 9, 27, 30)
  const resume = anchor + 2 * hour + slot
  const legacy = new Map()
  let store = new Store(file)
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }) })
  for (const station of stations.filter(s => s.region === '上海' || s.region === '杭州')) {
    seedLegacyStation(store, station, anchor)
    legacy.set(station.id, store.latestReadings(station.id, 721))
  }
  assert.equal(legacy.size, 3)
  store.close(); store = new Store(file)
  const demo = createDemo(store, password, resume)
  const counts = () => stations.map(s => store.counts(s.id))
  const expected = stations.map(s => {
    const readings = initialCount + Number(legacy.has(s.id))
    return { readings, messages: readings + 1 }
  })
  assert.deepEqual(counts(), expected)
  for (const [id, original] of legacy) {
    const rows = store.latestReadings(id, initialCount + 1)
    const ids = new Set(original.map(row => row.id))
    assert.deepEqual(rows.filter(row => ids.has(row.id)), original)
    assert.equal(rows[0].received_at, resume)
    assert.equal(rows[1].received_at, anchor)
    assert.equal(store.latestLocation(id).lastFix.received_at, anchor)
  }
  demo.tick(resume + 4999)
  assert.deepEqual(counts(), expected)
  demo.tick(resume + 5000)
  const advanced = expected.map(({ readings, messages }) => ({ readings: readings + 1, messages: messages + 1 }))
  assert.deepEqual(counts(), advanced)
  store.close(); store = new Store(file)
  createDemo(store, password, resume + 5000)
  assert.deepEqual(counts(), advanced)
})

test('all 17 demo stations seed 30 days of distinct readings and render without any network', async t => {
  const store = new Store(':memory:'); t.after(() => store.close())
  const now = Math.floor(Date.now() / slot) * slot
  const demo = createDemo(store, password, now)
  assert.equal(stations.length, 17)
  assert.equal(new Set(stations.map(s => s.id)).size, 17)
  assert.deepEqual(new Set(stations.map(s => s.region)), new Set(Object.keys(regionCounts)))
  const latest = []
  for (const station of stations) {
    const rows = store.latestReadings(station.id, initialCount + 1).reverse()
    assert.equal(rows.length, initialCount, station.id)
    assert.equal(rows[0].received_at, now - 30 * day, station.id)
    assert.equal(rows.at(-1).received_at, now, station.id)
    assert.ok(rows.slice(1).every((row, i) => row.received_at - rows[i].received_at ===
      (rows[i].received_at < now - day ? 30 : 10) * minute), station.id)
    assert.ok(rows.every(row => row.valid && Number.isFinite(row.temperature_c) && row.moisture_pct >= 0 && row.moisture_pct <= 100 &&
      Number.isInteger(row.ec_us_cm) && row.ec_us_cm >= 0 && row.ec_us_cm <= 65535 && row.ph >= 0 && row.ph <= 14), station.id)
    for (const key of metricKeys) assert.ok(new Set(rows.map(row => row[key])).size > 1, `${station.id}: ${key}`)
    latest.push(rows.at(-1))
    const fix = store.latestLocation(station.id).lastFix
    assert.equal(fix.lat_e6, Math.round(station.lat * 1e6))
    assert.equal(fix.lon_e6, Math.round(station.lon * 1e6))
    assert.equal(fix.received_at, now)
  }
  for (const key of metricKeys) assert.ok(new Set(latest.map(row => row[key])).size > 1, key)

  for (const [region, count] of [['', 17], ...Object.entries(regionCounts), ['无站点', 0]]) {
    const ids = stations.filter(s => !region || s.region === region).map(s => s.id)
    for (const period of ['24h', '7d', '30d']) {
      const trend = regionTrend(store, ids, period, now)
      assert.equal(trend.stationCount, count)
      assert.equal(trend.stationCounts.length, count)
      assert.equal(trend.stationCounts.reduce((n, s) => n + s.count, 0), trend.buckets.reduce((n, b) => n + b.count, 0))
      for (const b of trend.buckets) {
        assert.equal(b.coverage, count)
        for (const key of metricKeys) {
          assert.equal(b.metricCoverage[key], count)
          assert.equal(Number.isFinite(b[key]), count > 0)
        }
      }
    }
    const periods = !region ? ['24h', '7d'] : region === '杭州' ? ['7d', '30d'] : ['7d']
    for (const period of periods) {
      const res = await request(demo, `/region?${new URLSearchParams({ region, period })}`)
      assert.equal(res.status, 200, region)
      assert.match(res.body, /非现场实测/)
      assert.ok(res.body.includes(`<dd>${count} / ${count}</dd>`), region)
      assert.ok(res.body.includes(`<option value="${period}" selected>`), period)
      assert.ok(res.body.includes(`<option value="${region}" selected>`), region)
      assert.equal((res.body.match(/<path class="trendline"/g) || []).length, count > 0 ? 1 : 0, region)
      assert.match(res.body, /<details class="fold"><summary>统计口径<\/summary>/)
      const barCounts = [...res.body.matchAll(/<rect class="volume-bar" data-count="(\d+)"/g)].map(match => Number(match[1]))
      const sourceCounts = [...res.body.matchAll(/<tr data-source-count="(\d+)"/g)].map(match => Number(match[1]))
      if (count) {
        assert.match(res.body, /<div class="atlas-board">/)
        assert.match(res.body, /<nav class="metric-switch" aria-label="土壤指标">/)
        assert.match(res.body, /aria-current="true">土壤温度<\/a>/)
        assert.match(res.body, /最近有值时段均值/)
        assert.match(res.body, /查看土壤温度分时明细/)
        assert.match(res.body, /有效读数按时段分布柱状图，纵轴从零开始/)
        assert.ok(res.body.includes(`${region ? '按站点' : '按城市'}统计的读数来源环形图`), region)
        assert.equal(sourceCounts.length, region ? count : 9)
        assert.equal(barCounts.length, { '24h': 24, '7d': 7, '30d': 30 }[period])
        assert.equal(barCounts.reduce((n, value) => n + value, 0), sourceCounts.reduce((n, value) => n + value, 0))
        if (count === 1) {
          assert.equal((res.body.match(/<circle class="source-arc"/g) || []).length, 1)
          assert.match(res.body, /<td>100%<\/td>/)
        }
      } else {
        assert.equal(barCounts.length, 0)
        assert.equal(sourceCounts.length, 0)
        assert.match(res.body, /所选区域没有站点/)
        assert.match(res.body, /重置筛选/)
      }
    }
  }
  const chartLabels = ['土壤温度', '土壤湿度', '电导率', 'pH']
  const regionQuery = new URLSearchParams({ region: '青岛', period: '30d' })
  for (let i = 0; i < metricKeys.length; i++) {
    const metric = metricKeys[i], label = chartLabels[i]
    const response = await request(demo, `/region?${regionQuery}&metric=${metric}`)
    assert.equal(response.status, 200)
    assert.ok(response.body.includes(`href="/region?${regionQuery.toString().replaceAll('&', '&amp;')}&amp;metric=${metric}#trend-heading" aria-current="true">${label}</a>`), metric)
    assert.ok(response.body.includes(`aria-label="${label}趋势：`), metric)
    if (i) assert.ok(response.body.includes(`type="hidden" name="metric" value="${metric}"`), metric)
  }
  const unknownMetric = await request(demo, '/region?metric=unknown')
  assert.equal(unknownMetric.status, 200)
  assert.match(unknownMetric.body, /aria-current="true">土壤温度<\/a>/)
  assert.equal((await request(demo, '/', false)).status, 401)
  const pages = await Promise.all(['/', `/?${new URLSearchParams({ region: '青岛' })}`, '/map', '/station?id=sim_qd_laoshan', '/history?device=sim_ha_hongze'].map(path => request(demo, path)))
  for (const page of pages) {
    assert.equal(page.status, 200)
    assert.match(page.body, /非现场实测/)
  }
  const [home, filtered, map, detail, history] = pages
  assert.equal((home.body.match(/<section class="station-group">/g) || []).length, 9)
  assert.equal((filtered.body.match(/<li class="station-row">/g) || []).length, 2)
  assert.match(filtered.body, /<h3>青岛<small>2 站<\/small><\/h3>/)
  assert.match(home.body, /MQTT 未接入/)
  assert.match(home.body, /data-theme="light"/)
  assert.match(home.body, /id="observations"/)
  assert.match(home.body, /river-current\.webm/)
  assert.match(home.headers['Content-Security-Policy'], /connect-src 'self'; media-src 'self'/)
  assert.doesNotMatch(home.headers['Content-Security-Policy'], /tianditu|https:/)
  assert.match(map.headers['Content-Security-Policy'], /connect-src 'self'/)
  const productionPolicy = dashboardHandler({ config: { web: { users: [{ username: 'demo', passwordHash: demo.config.web.users[0].passwordHash }] }, map: { tiandituKey: 'test' } }, store,
    broker: demo.broker, locationSummary: () => '', sampleSummary: () => '', log: () => {} })
  const prodMapReq = Object.assign(Readable.from([]), { url: '/map', method: 'GET', headers: { authorization: 'Basic ' + Buffer.from(`demo:${password}`).toString('base64') } })
  const prodMapRes = { headers: {}, setHeader (key, value) { this.headers[key] = value }, writeHead (status, extra) { this.status = status; Object.assign(this.headers, extra); return this }, end (value) { this.body = String(value ?? ''); return this } }
  await productionPolicy(prodMapReq, prodMapRes)
  assert.doesNotMatch(prodMapRes.headers['Content-Security-Policy'], /connect-src/)
  const prodApiReq = Object.assign(Readable.from([]), { url: '/api/demo-map', method: 'GET', headers: { authorization: 'Basic ' + Buffer.from(`demo:${password}`).toString('base64') } })
  const prodApiRes = { headers: {}, setHeader (key, value) { this.headers[key] = value }, writeHead (status, extra) { this.status = status; Object.assign(this.headers, extra); return this }, end (value) { this.body = String(value ?? ''); return this } }
  await productionPolicy(prodApiReq, prodApiRes)
  assert.equal(prodApiRes.status, 404)
  assert.match(history.body, /src="\/static\/field-client\.js/)
  const after = home.headers['X-Observation-Time']
  const noChange = await request(demo, '/', true, { 'x-demo-after': after })
  assert.equal(noChange.status, 204)
  assert.equal(noChange.body, '')
  for (const file of ['river-bank.webp', 'river-bank-mobile.webp', 'river-mask.png', 'soil-profile.webp', 'instrument.webp']) {
    assert.equal((await request(demo, '/static/art/' + file)).status, 200)
  }
  const clip = await request(demo, '/static/art/river-current.webm', true, { range: 'bytes=0-31' })
  assert.equal(clip.status, 206)
  assert.equal(clip.bytes, 32)
  assert.equal(clip.headers['Content-Type'], 'video/webm')
  assert.equal((await request(demo, '/static/field-client.js')).status, 200)
  assert.equal((await request(demo, '/static/field-client.js', false)).status, 401)
  assert.match(map.body, /已定位 17 站 \/ 未绘制 0 站/)
  for (const { id } of stations) {
    assert.ok(home.body.includes(`/station?id=${id}`), id)
    assert.ok(map.body.includes(`/station?id=${id}`), id)
    assert.deepEqual(store.counts(id), { readings: initialCount, messages: initialCount + 1 })
  }
  assert.match(detail.body, /青岛崂山（模拟）/)
  assert.match(detail.body, /<h2>最新观测<\/h2>/)
  assert.match(detail.body, /观测时间：\d{4}/)
  assert.match(detail.body, /MQTT 未接入/)
  assert.match(detail.body, /href="\/history\?device=sim_qd_laoshan">查看历史与批次/)
  assert.match(detail.body, /<details class="fold"><summary>站点档案与 MQTT 接入/)
  assert.ok(detail.body.indexOf('站点档案与 MQTT 接入') < detail.body.indexOf('最近读数明细'), '档案折叠应在读数明细之前')
  assert.match(detail.body, /id="locations"/)
  assert.match(history.body, /淮安洪泽（模拟）/)
  assert.equal((await request(demo, '/api/v1/stations/sim_qd_laoshan/commands')).status, 404)
  const mapApi = await request(demo, '/api/demo-map')
  assert.equal(mapApi.status, 200)
  const mapData = JSON.parse(mapApi.body)
  assert.equal(mapData.sampleIntervalMs, 5000)
  assert.ok(Number.isFinite(mapData.generatedAt))
  assert.equal(mapData.stations.length, 17)
  assert.ok(mapData.stations.every(p => p.elevation_m === null && p.elevationSource === 'unavailable' &&
    Number.isFinite(p.lat) && Number.isFinite(p.lon) && Number.isFinite(p.observedAt) && p.valid))
  assert.equal(JSON.parse((await request(demo, '/api/demo-map?region=青岛')).body).stations.length, 2)
  assert.equal((await request(demo, '/api/demo-map', false)).status, 401)
  const before = store.latestReadings(stations[0].id, 1)[0]
  demo.tick(now + 5000)
  const afterTick = store.latestReadings(stations[0].id, 1)[0]
  assert.equal(afterTick.received_at, now + 5000)
  assert.notDeepEqual(metricKeys.map(k => afterTick[k]), metricKeys.map(k => before[k]))
  for (const row of stations.flatMap(s => store.latestReadings(s.id, 2))) {
    assert.ok(row.temperature_c >= -40 && row.temperature_c <= 85)
    assert.ok(row.moisture_pct >= 0 && row.moisture_pct <= 100)
    assert.ok(row.ec_us_cm >= 0 && row.ec_us_cm <= 65535)
    assert.ok(row.ph >= 0 && row.ph <= 14)
  }
})

test('virtual configuration persists independently and simulated device actions return staged responses', t => {
  const store=new Store(':memory:');t.after(()=>store.close());const now=Math.floor(Date.now()/slot)*slot,demo=createDemo(store,password,now),id=stations[0].id
  demo.setNow(now+10000)
  const task=demo.controls.submitConfig(id,{base_version:1,sample_s:45,upload_min:3,photo_plan:'120,600'})
  demo.controls.advance(task.created_at+250);assert.equal(demo.controls.tasks(id)[0].state,'accepted')
  demo.controls.advance(task.created_at+600);assert.equal(demo.controls.tasks(id)[0].state,'running')
  demo.controls.advance(task.created_at+1200);assert.equal(demo.controls.config(id).version,2);assert.deepEqual(demo.controls.config(id).photo_plan,[120,600])
  const photo=demo.controls.submitAction(id,'4');demo.controls.advance(photo.created_at+250);demo.controls.advance(photo.created_at+600);demo.controls.advance(photo.created_at+1200)
  assert.equal(demo.controls.tasks(id)[0].result.saved,4);assert.equal(demo.controls.tasks(id)[0].result.simulation,true)
})

test('trend charts preserve zero, break at missing buckets, and show an empty window', t => {
  const store = new Store(':memory:'); t.after(() => store.close())
  const [station] = stations, now = Date.UTC(2026, 6, 8, 9)
  for (const [seq, temperature] of [[1, 0], [2, 5]]) {
    const receivedAt = now - (25 - 2 * seq) * hour
    assert.equal(store.record({ receivedAt, deviceId: station.id, clientId: station.clientId, topic: station.up,
      direction: 'up', qos: 1, payload: JSON.stringify({ v: 1, device_id: station.id, boot_id: 'fixture', seq,
        valid: true, temperature_c: temperature }) }), 'reading')
  }
  const page = (at, metricKey) => renderDashboard({ store, active: 'region', metricKey, stations: [station], broker: { aedes: { clients: {} } },
    trend: regionTrend(store, [station.id], '24h', at) })
  const html = page(now)
  const paths = [...html.matchAll(/<path class="trendline" d="([^"]+)"/g)]
  assert.equal(paths.length, 1)
  assert.equal((paths[0][1].match(/M/g) || []).length, 2)
  assert.doesNotMatch(paths[0][1], /L|NaN|Infinity/)
  assert.match(html, /土壤温度 0 ℃/)
  assert.match(html, /<strong>5<small class="readout-unit">℃<\/small><\/strong>/)
  assert.match(html, /stroke-dasharray="2 0"/)
  assert.match(html, /<rect class="volume-bar" data-count="0"[^>]+height="0">/)
  const missingMetric = page(now, 'moisture_pct')
  assert.match(missingMetric, /本时段没有该指标的有效读数/)
  assert.match(missingMetric, /class="source-ring"/)
  assert.doesNotMatch(missingMetric, /<path class="trendline"/)
  const vacant = page(now + 2 * day)
  assert.doesNotMatch(vacant, /class="(?:trendline|source-ring|volume-plot)"/)
  assert.match(vacant, /所选时段没有有效读数/)
})

test('all chart totals count each valid row once and station means keep equal weights', t => {
  const store = new Store(':memory:'); t.after(() => store.close())
  const cities = [stations[0], stations[1], stations[2]]
  const now = Date.UTC(2026, 6, 8, 9), at = now - hour
  const add = (station, seq, temperature, receivedAt = at, valid = true) => {
    assert.equal(store.record({ receivedAt, deviceId: station.id, clientId: station.clientId, topic: station.up,
      direction: 'up', qos: 1, payload: JSON.stringify({ v: 1, device_id: station.id, boot_id: 'fixture', seq,
        valid, temperature_c: temperature, moisture_pct: 40, ph: 7, ec_us_cm: 200 }) }), 'reading')
  }
  add(cities[0], 1, 0); add(cities[0], 2, 10); add(cities[1], 1, 20)
  add(cities[0], 3, 12, at - 1); add(cities[2], 1, 30, at - 1)
  add(cities[1], 2, 29, now + 1); add(cities[2], 2, 19, now, false)
  const ids = cities.map(s => s.id)
  const query = regionTrend(store, [...ids, ids[0]], '24h', now)
  assert.equal(query.buckets.at(-1).temperature_c, 12.5)
  assert.deepEqual(query.buckets.slice(-2).map(b => b.count), [2, 3])
  assert.deepEqual(query.stationCounts.map(x => x.count), [3, 1, 1])
  const render = (region, trend) => renderDashboard({ store, active: 'region', region, stations: cities,
    broker: { aedes: { clients: {} } }, trend })
  const groupCounts = html => [...html.matchAll(/<tr data-source-count="(\d+)"/g)].map(match => Number(match[1]))
  assert.deepEqual(groupCounts(render('', query)), [4, 1])
  assert.deepEqual(groupCounts(render('上海', regionTrend(store, ids.slice(0, 2), '24h', now))), [3, 1])
})

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { runInNewContext } from 'node:vm'
import { fieldData } from '../lib/field.js'
import { renderDashboard } from '../lib/dashboard.js'

// The demo loads a classic script. Without the refresh button it skips DOM setup.
const client = readFileSync(new URL('../lib/field-client.js', import.meta.url), 'utf8')
const geometry = runInNewContext(`${client}\ncomparisonGeometry`, {
  document: { querySelector: () => null, body: { dataset: {} } }, matchMedia: () => ({})
})

function memoryStore (t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('CREATE TABLE soil_history(id INTEGER PRIMARY KEY, device_id TEXT, observed_at INTEGER, valid INTEGER, temperature_c REAL, moisture_pct REAL, ec_us_cm REAL, ph REAL)')
  return { db }
}

test('station series preserve the 24 rolling hourly means, partial readings and gaps', t => {
  const store = memoryStore(t)
  const start = Date.UTC(2026, 11, 17, 15, 42, 26), hour = 3600000, now = start + 24 * hour
  const add = store.db.prepare('INSERT INTO soil_history VALUES (NULL, ?, ?, ?, ?, ?, ?, ?)')
  add.run('a', start, 1, -8, 0, 100, null)
  add.run('a', start + 1, 1, 2, null, 200, 6.7126)
  add.run('a', start + hour, 1, 0, 50, null, 7)
  add.run('a', start + 2 * hour, 0, 9, 9, 9, 9)
  add.run('b', now, 1, 22, 38, 1e9, 6)
  const [a, b] = fieldData(store, ['a', 'b'].map(id => ({ s: { id } })), now)
  assert.deepEqual(a.timestamps, Array.from({ length: 24 }, (_, i) => start + i * hour))
  assert.deepEqual(a.timestamps, b.timestamps)
  assert.deepEqual(a.series.map(row => row.slice(0, 3)), [[-3, 0, null], [0, 50, null], [150, null, null], [6.713, 7, null]])
  assert.ok(a.series.every(row => row.length === 24 && row[23] === null))
  assert.equal(b.series[2][23], 1e9)
})

test('SVG paths share axes, break at missing slots and keep isolated zeroes visible', () => {
  const { lines, ticks, xs } = geometry([[-5, 0, null, 5, null, 0], [0, null, NaN, 0, 5, null]], 320, 232)
  assert.equal(lines[0].d.replace(/[^ML]/g, ''), 'MLMM')
  assert.equal(lines[1].d.replace(/[^ML]/g, ''), 'MML')
  assert.equal(lines[0].points[1].y, lines[1].points[0].y)
  assert.equal(lines[0].points[2].x, xs[3].toFixed(2))
  assert.ok(lines[0].points[3].edge)
  assert.deepEqual(Array.from(ticks, t => t.label), ['-5', '-2.5', '0', '2.5', '5'])
  assert.equal(geometry([[null], [NaN, Infinity]], 320, 232), null)
})

test('17 traces, flat domains and extreme values have finite mobile coordinates', () => {
  for (const row of [[0, 0], [-4], [-Number.MAX_VALUE, 0, Number.MAX_VALUE], [1e10, 4e10, 1e11]]) {
    const plot = geometry(Array(17).fill(row), 260, 232)
    assert.equal(plot.lines.length, 17)
    assert.doesNotMatch(JSON.stringify(plot), /NaN|Infinity|null/)
    for (const point of plot.lines[0].points) {
      assert.ok(+point.x >= plot.left && +point.x <= plot.right)
      assert.ok(+point.y >= 0 && +point.y <= plot.bottom)
    }
  }
})

test('demo overview renders a separate escaped station picker and four metric controls only in scope', t => {
  const store = memoryStore(t)
  const stations = Array.from({ length: 17 }, (_, i) => ({ id: `s${i}`, name: `站点${i}`, region: i < 2 ? '甲' : i === 2 ? '乙' : '丙' }))
  stations[0].name = 'A</script><img src=x onerror=alert(1)>"&'
  stations[0].id = 'a" autofocus="x'
  const render = (region, demo = true) => renderDashboard({ store, stations, region, config: { web: { demo } }, broker: { aedes: { clients: {} } } })
  const page = render('')
  assert.equal((page.match(/type="checkbox" data-compare-station/g) || []).length, 17)
  assert.equal((page.match(/data-station="\d+"/g) || []).length, 17)
  assert.match(page, /data-compare-station value="a&quot; autofocus=&quot;x"/)
  assert.match(page, /A&lt;\/script&gt;&lt;img/)
  assert.doesNotMatch(page, /<img src=x/)
  const snapshot = JSON.parse(page.match(/id="observations">([^<]+)<\/script>/)[1])
  assert.equal(snapshot[0].name, stations[0].name)
  assert.equal(snapshot[0].timestamps.length, 24)
  assert.match(page, /<dialog id="comparison-dialog"/)
  assert.match(page, /data-action="compare-open"[^>]*disabled/)
  for (const name of ['pick', 'all', 'clear', 'close']) assert.ok(page.includes(`data-action="compare-${name}"`))
  assert.deepEqual([...page.matchAll(/data-compare-metric="\d"[^>]*>([^<]+)/g)].map(m => m[1]), ['土壤温度', '土壤湿度', '电导率', 'pH'])
  assert.equal((render('甲').match(/data-compare-station/g) || []).length, 2)
  assert.match(render('乙'), /当前范围只有 1 站/)
  assert.match(render('无'), /筛选范围内没有站点/)
  assert.doesNotMatch(render('', false), /<dialog id="comparison-dialog"|data-compare-station/)
})

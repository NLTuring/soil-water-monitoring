import { readFileSync, writeFileSync, chmodSync } from 'node:fs'
import { resolve, dirname, sep } from 'node:path'

const [input, output] = process.argv.slice(2)
if (!input || !output) throw new Error('usage: node tools/prepare-unified-config.mjs <source-config> <new-config>')
const source = resolve(input)
const target = resolve(output)
if (source === target) throw new Error('source and output must be different files')
const config = JSON.parse(readFileSync(source, 'utf8'))
if (config.web?.unifiedUi === true && config.web?.simulationDb) throw new Error('unified mode already configured; refusing to overwrite')
const realDb = resolve(config.db)
const simDb = '/opt/ws-monitor/data/simulation.sqlite'
if (resolve(simDb) === realDb || resolve(simDb).startsWith(realDb + sep) || realDb.startsWith(resolve(simDb) + sep)) {
  throw new Error('default simulation database overlaps configured real database')
}
config.web = { ...config.web, unifiedUi: true, simulationDb: simDb }
config.map = { ...config.map, venueFallback: config.map?.venueFallback ?? {
  name: '青岛人工智能国际客厅', lat: 36.16, lon: 120.49, source: '项目默认近似坐标，未权威核实'
} }
writeFileSync(target, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
if (process.platform !== 'win32') chmodSync(target, 0o600)
process.stdout.write(`prepared new config: ${target}\nreal DB preserved; independent simulation DB: ${simDb}\n`)

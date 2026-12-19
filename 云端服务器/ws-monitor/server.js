// Entry point: node server.js <config.json>
import { loadConfig } from './lib/config.js'
import { Store } from './lib/store.js'
import { startBroker } from './lib/broker.js'
import { startWeb } from './lib/web.js'
import { createDemo, stations as virtualStations } from './demo-site/demo/preview.mjs'
import { randomBytes } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync } from 'node:fs'
import { dirname, isAbsolute, resolve, sep } from 'node:path'

const DAY = 24 * 60 * 60 * 1000

function log (line) {
  process.stdout.write(`${line}\n`)
}

const configPath = process.argv[2]
if (!configPath) {
  log('usage: node server.js <config.json>')
  process.exit(2)
}

const config = loadConfig(configPath)
let simulationDb = null
if (config.web?.unifiedUi === true) {
  simulationDb = config.web.simulationDb
  if (!isAbsolute(simulationDb) || resolve(simulationDb) === resolve(config.db) ||
      resolve(simulationDb).startsWith(resolve(config.db) + sep) || resolve(config.db).startsWith(resolve(simulationDb) + sep)) {
    throw new Error('web.simulationDb must be an absolute path separate from the real database')
  }
  const directory = dirname(resolve(simulationDb))
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const info = lstatSync(directory)
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('invalid simulation database directory')
  if (process.platform !== 'win32') chmodSync(directory, 0o700)
  try {
    const dbInfo = lstatSync(simulationDb)
    if (!dbInfo.isFile() || dbInfo.isSymbolicLink() || dbInfo.nlink !== 1) throw new Error('invalid simulation database file')
  } catch (error) { if (error.code !== 'ENOENT') throw error }
}
const store = new Store(config.db)
const broker = await startBroker({ config, store, log })
let simulationStore, simulation, simulationDemo, simulationTimer
if (simulationDb) {
  simulationStore = new Store(simulationDb)
  simulationDemo = createDemo(simulationStore, randomBytes(24).toString('hex'))
  simulation = simulationDemo.simulation
  const ids = new Set(broker.stations.list().map(s => s.id.toLowerCase()))
  if (virtualStations.some(s => ids.has(s.id.toLowerCase()))) throw new Error('simulated station ID collides with a real station')
  simulationTimer = setInterval(() => {
    try { simulationDemo.tick(Date.now()) } catch (error) { clearInterval(simulationTimer); log(`virtual station simulator stopped: ${error.message}`) }
  }, 1000)
  simulationTimer.unref()
}
const web = await startWeb({ config, store, broker, simulation, log })

// Raw messages are kept rawRetentionDays; parsed readings are kept forever
// until the tiered retention rules are agreed.
const rawDays = config.rawRetentionDays ?? 30
function prune () {
  const res = store.db.prepare('DELETE FROM messages WHERE received_at < ?').run(Date.now() - rawDays * DAY)
  if (res.changes > 0) log(`pruned ${res.changes} raw messages older than ${rawDays} d`)
}
prune()
const pruneTimer = setInterval(prune, 6 * 60 * 60 * 1000)

let stopping = false
async function stop (signal) {
  if (stopping) return
  stopping = true
  log(`${signal}: stopping`)
  clearInterval(pruneTimer)
  clearInterval(simulationTimer)
  await web.close()
  await broker.close()
  simulationStore?.close()
  store.close()
  process.exit(0)
}
process.on('SIGTERM', () => stop('SIGTERM'))
process.on('SIGINT', () => stop('SIGINT'))

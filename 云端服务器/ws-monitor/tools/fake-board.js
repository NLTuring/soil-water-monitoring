// Stands in for the real board: logs in with the device account, publishes
// probe-like JSON once per second and answers "ping..." downlinks with a pong.
// Development only; mqtt is a devDependency and is not deployed.
//
//   node tools/fake-board.js <mqtt://host:port> <device password> [seconds]
import mqtt from 'mqtt'

const [url, password, seconds = '10'] = process.argv.slice(2)
if (!url || !password) {
  console.log('usage: node tools/fake-board.js <mqtt://host:port> <device password> [seconds]')
  process.exit(2)
}

const UP = 'ws/test/n9ood8/up'
const DOWN = 'ws/test/n9ood8/down'
const bootId = Math.floor(Math.random() * 0xffffffff).toString(16).padStart(8, '0')
const c = mqtt.connect(url, { clientId: 'ws_air_n9ood8', username: 'ws_dev_n9ood8', password, reconnectPeriod: 0, protocolVersion: 4 })
c.on('error', (err) => { console.log(`error ${err.message}`); process.exit(1) })
c.on('connect', async () => {
  await c.subscribeAsync(DOWN, { qos: 1 })
  console.log(`connected, boot_id=${bootId}`)
  let seq = 1
  const started = Date.now()
  c.on('message', (topic, payload) => {
    const re = payload.toString()
    console.log(`down ${re}`)
    if (re.startsWith('ping')) {
      c.publish(UP, JSON.stringify({ v: 1, type: 'pong', device_id: 'ws_dev_n9ood8', boot_id: bootId, re, uptime_ms: Date.now() - started }), { qos: 1 })
    }
  })
  const timer = setInterval(async () => {
    const n = seq++
    await c.publishAsync(UP, JSON.stringify({
      v: 1, device_id: 'ws_dev_n9ood8', boot_id: bootId, seq: n, uptime_ms: Date.now() - started, reset: 'POR',
      valid: true, sample: n, sample_age_ms: 500, temperature_c: 20.5, moisture_pct: 31.2, ec_us_cm: 420, ph: 6.9
    }), { qos: 1 })
    console.log(`up seq=${n} PUBACK`)
  }, 1000)
  setTimeout(() => { clearInterval(timer); c.end() }, Number(seconds) * 1000)
})

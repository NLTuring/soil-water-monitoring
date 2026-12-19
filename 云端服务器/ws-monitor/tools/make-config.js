// Builds the server config (password hashes only) from a local secrets file
// that holds the plaintext passwords. Missing passwords are generated and
// written back to the secrets file. The secrets file never leaves this PC.
//
//   node tools/make-config.js <secrets.json> <config.json>
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { hashPassword, randomPassword } from '../lib/auth.js'
import { validateConfig } from '../lib/config.js'

const [secretsPath, configPath] = process.argv.slice(2)
if (!secretsPath || !configPath) {
  console.log('usage: node tools/make-config.js <secrets.json> <config.json>')
  process.exit(2)
}

const secrets = existsSync(secretsPath)
  ? JSON.parse(readFileSync(secretsPath, 'utf8'))
  : {
      devices: [{
        id: 'ws_dev_n9ood8',
        username: 'ws_dev_n9ood8',
        clientId: 'ws_air_n9ood8',
        up: 'ws/test/n9ood8/up',
        down: 'ws/test/n9ood8/down'
      }],
      observers: [{ username: 'ws_pc', clientIdPrefix: 'ws_pc_', devices: ['ws_dev_n9ood8'] }],
      webUsers: [{ username: 'admin' }]
    }

let generated = 0
for (const a of [...secrets.devices, ...secrets.observers, ...secrets.webUsers]) {
  if (!a.password) {
    a.password = randomPassword()
    generated++
  }
}

const config = validateConfig({
  mqtt: { host: '0.0.0.0', port: 1883 },
  web: {
    host: '127.0.0.1',
    port: 3300,
    users: secrets.webUsers.map((u) => ({ username: u.username, passwordHash: hashPassword(u.password) }))
  },
  db: '/opt/ws-monitor/data/ws-monitor.db',
  rawRetentionDays: 30,
  // Browser key for the Tianditu base map; omitted when not yet applied for.
  ...(secrets.tiandituKey ? { map: { tiandituKey: secrets.tiandituKey } } : {}),
  devices: secrets.devices.map(({ password, ...d }) => ({ ...d, passwordHash: hashPassword(password) })),
  observers: secrets.observers.map(({ password, ...o }) => ({ ...o, passwordHash: hashPassword(password) }))
})

writeFileSync(secretsPath, JSON.stringify(secrets, null, 2) + '\n')
writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n')
console.log(`config written to ${configPath}; ${generated} new password(s) stored in ${secretsPath}`)

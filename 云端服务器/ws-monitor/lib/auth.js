// Password hashing and per-account topic rules. Config holds only scrypt
// hashes; plaintext passwords live on the developer PC and in firmware.
import { ackTopic, checkAccounts } from './config.js'
import { randomBytes, scrypt, scryptSync, timingSafeEqual } from 'node:crypto'

const N = 16384, R = 8, P = 1, KEYLEN = 32

export function hashPassword (password) {
  const salt = randomBytes(16)
  const key = scryptSync(password, salt, KEYLEN, { N, r: R, p: P })
  return `scrypt$${N}$${R}$${P}$${salt.toString('base64')}$${key.toString('base64')}`
}

// Async so a burst of logins does not stall the event loop.
export function verifyPassword (password, stored) {
  return new Promise((resolve) => {
    const parts = String(stored).split('$')
    if (parts.length !== 6 || parts[0] !== 'scrypt') return resolve(false)
    const [n, r, p] = parts.slice(1, 4).map(Number)
    const salt = Buffer.from(parts[4], 'base64')
    const expected = Buffer.from(parts[5], 'base64')
    scrypt(password, salt, expected.length, { N: n, r, p }, (err, key) => {
      resolve(!err && timingSafeEqual(key, expected))
    })
  })
}

// Firmware puts the password inside AT+MCONFIG="...", so only letters and
// digits are used.
export function randomPassword (length = 24) {
  const alphabet = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  let out = ''
  while (out.length < length) {
    for (const b of randomBytes(length - out.length)) {
      if (b < 256 - (256 % alphabet.length)) out += alphabet[b % alphabet.length]
    }
  }
  return out
}

// A device reads its own down and (when enabled) server-only receipt topic.
// An observer (PC tools) may read the up topics and write the down
// topics of the devices it lists. Topics are exact strings, no wildcards.
export function buildAccounts (config) {
  checkAccounts(config)
  const devices = new Map()
  for (const d of config.devices) devices.set(d.id, d)
  const accounts = new Map()
  for (const d of config.devices) {
    const ack = d.g2 !== false ? ackTopic(d.up) : null
    accounts.set(d.username, {
      ack,
      kind: 'device',
      username: d.username,
      passwordHash: d.passwordHash,
      clientId: (id) => id === d.clientId,
      publish: new Map([[d.up, d.id]]),
      subscribe: new Set(ack ? [d.down, ack] : [d.down])
    })
  }
  for (const o of config.observers || []) {
    const publish = new Map()
    const subscribe = new Set()
    for (const id of o.devices) {
      const d = devices.get(id)
      if (!d) throw new Error(`observer ${o.username} lists unknown device ${id}`)
      publish.set(d.down, d.id)
      subscribe.add(d.up)
    }
    accounts.set(o.username, {
      kind: 'observer',
      username: o.username,
      passwordHash: o.passwordHash,
      clientId: (id) => id.startsWith(o.clientIdPrefix),
      publish,
      subscribe
    })
  }
  return accounts
}

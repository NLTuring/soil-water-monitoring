import { readFileSync } from 'node:fs'

const TOPIC = /^[A-Za-z0-9_/-]{1,64}$/
const NAME = /^[A-Za-z0-9_-]{1,23}$/

function fail (msg) {
  throw new Error(`config: ${msg}`)
}

function unique (seen, value, label) {
  const key = value.toLowerCase()
  if (seen.has(key)) fail(`${label} ${value} used twice`)
  seen.add(key)
}

function checkName (value, label) {
  if (typeof value !== 'string' || !NAME.test(value)) fail(`bad ${label}`)
}

export function ackTopic (up) {
  if (typeof up !== 'string' || !up.endsWith('/up')) fail('uplink topic must end in /up')
  return up.slice(0, -3) + '/ack'
}

export function checkStationTopics (devices) {
  const ids = new Set(), topics = new Set()
  for (const d of devices) {
    checkName(d.id, 'device id')
    unique(ids, d.id, 'device id')
    if (d.g2 !== undefined && typeof d.g2 !== 'boolean') fail(`device ${d.id}: g2 must be boolean`)
    const routes = [d.up, d.down]
    if (d.g2 !== false) routes.push(ackTopic(d.up))
    for (const topic of routes) {
      if (typeof topic !== 'string' || !TOPIC.test(topic)) fail(`device ${d.id}: bad topic`)
      unique(topics, topic, 'topic')
    }
  }
}

// Validate the combined static and provisioned MQTT namespace before any
// account becomes active. An observer owns a prefix, not just one client ID.
export function checkAccounts ({ devices, observers = [] }) {
  checkStationTopics(devices)
  const usernames = new Set(), clients = new Set(), prefixes = []
  for (const d of devices) {
    checkName(d.username, 'device username')
    checkName(d.clientId, 'device clientId')
    if (typeof d.passwordHash !== 'string') fail(`device ${d.id}: passwordHash missing`)
    unique(usernames, d.username, 'username')
    unique(clients, d.clientId, 'clientId')
  }
  for (const o of observers) {
    checkName(o.username, 'observer username')
    checkName(o.clientIdPrefix, 'observer clientIdPrefix')
    if (typeof o.passwordHash !== 'string') fail(`observer ${o.username}: passwordHash missing`)
    unique(usernames, o.username, 'username')
    const prefix = o.clientIdPrefix.toLowerCase()
    if ([...clients].some(id => id.startsWith(prefix)) || prefixes.some(p => prefix.startsWith(p) || p.startsWith(prefix))) {
      fail(`overlapping clientIdPrefix ${o.clientIdPrefix}`)
    }
    prefixes.push(prefix)
  }
}

// Authentication is separate: call only with the matched web user. An
// explicit viewer cannot inherit admin rights, including the legacy admin.
export function webRole (user) {
  return user?.role === 'admin' || (user?.role === undefined && user?.username === 'admin') ? 'admin' : 'viewer'
}

export function validateConfig (c) {
  if (!c || typeof c !== 'object') fail('not an object')
  if (!Number.isInteger(c.mqtt?.port)) fail('mqtt.port missing')
  if (!Number.isInteger(c.web?.port)) fail('web.port missing')
  if ([3000, 3100, 3200].includes(c.mqtt.port) || [3000, 3100, 3200].includes(c.web.port)) {
    fail('ports 3000/3100/3200 belong to the server owner')
  }
  if (typeof c.db !== 'string') fail('db path missing')
  if (!Array.isArray(c.devices) || c.devices.length === 0) fail('no devices')
  checkAccounts(c)
  const webUsers = new Set()
  for (const u of c.web.users || []) {
    checkName(u.username, 'web username')
    unique(webUsers, u.username, 'web username')
    if (typeof u.passwordHash !== 'string') fail('web user incomplete')
    if (u.role !== undefined && u.role !== 'admin' && u.role !== 'viewer') fail('bad web role')
  }
  // Tianditu browser key: optional; the map page falls back to the offline plot.
  if (c.map !== undefined) {
    if (!c.map || typeof c.map !== 'object' || Array.isArray(c.map) || Object.keys(c.map).some(k => k !== 'tiandituKey')) fail('bad map section')
    if (c.map.tiandituKey !== undefined && !/^[0-9a-f]{32}$/.test(c.map.tiandituKey)) fail('map.tiandituKey must be 32 lowercase hex digits')
  }
  return c
}

export function loadConfig (path) {
  return validateConfig(JSON.parse(readFileSync(path, 'utf8')))
}

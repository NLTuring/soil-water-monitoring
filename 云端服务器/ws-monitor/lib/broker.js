// MQTT broker for the field devices. Every client logs in with its own
// account and may touch only the exact topics of that account. A message is
// written to SQLite inside authorizePublish, before aedes sends PUBACK, so a
// PUBACK seen by the device means the message is on disk.
import net from 'node:net'
import { Aedes } from 'aedes'
import { verifyPassword } from './auth.js'
import { StationRegistry } from './stations.js'
import { FrameGuard } from './frame-guard.js'
import { controlDispatch } from './control-dispatch.js'
import { createTlsServer, publicPolicy, tlsOptions } from './r2-tls.js'

export const DEFAULT_LIMITS = {
  maxConnections: 30,
  maxConnectionsPerIp: 4,
  maxPacket: 4096,
  connectTimeoutMs: 10000,
  keepaliveLimitS: 300,
  authFailuresPerIp: 5,
  authBanMs: 10 * 60 * 1000,
  publishesPerMinute: 120
}

function ipv4 (value) {
  const text = value.startsWith('::ffff:') ? value.slice(7) : value
  if (!net.isIPv4(text)) return null
  return text.split('.').map(Number)
}
function privateIPv4 (value) {
  const a = ipv4(value)
  return a && (a[0] === 10 || (a[0] === 172 && a[1] >= 16 && a[1] <= 31) || (a[0] === 192 && a[1] === 168))
}
function loopbackIPv4 (value) {
  const a = ipv4(value)
  return a && a[0] === 127
}
function peerIp (value) {
  const a = ipv4(value)
  return a ? a.join('.') : null
}

export async function startBroker ({ config, store, log = console.log, now = Date.now, lab = null, publicTls = null }) {
  if (config.publicR2 && !publicTls) throw new Error('R2 public configuration requires TLS')
  if (publicTls !== null && lab !== null) throw new Error('R2 lab and publicTls are mutually exclusive')
  const policy = publicTls !== null ? publicPolicy(config, publicTls.control) : null
  const tlsConfig = policy ? tlsOptions(publicTls) : null
  const control = policy ? publicTls.control : lab
  if (lab && (config.mqtt.host !== lab.mqttBind || !(privateIPv4(config.mqtt.host) || loopbackIPv4(config.mqtt.host)) ||
      config.web?.host !== '127.0.0.1' || typeof lab.keyFor !== 'function' ||
      !Array.isArray(lab.allowedPeers) || !lab.allowedPeers.length ||
      lab.allowedPeers.some(ip => !(privateIPv4(ip) || loopbackIPv4(ip))) ||
      lab.allowedPeers.some(ip => ip !== config.mqtt.host))) {
    throw new Error('R2 candidate needs a private fixed bind, loopback web and explicitly allowed private device peers')
  }
  const limits = { ...DEFAULT_LIMITS, ...(config.limits || {}) }
  if (policy) {
    for (const [name, cap] of Object.entries(DEFAULT_LIMITS)) {
      if (!Number.isSafeInteger(limits[name]) || limits[name] < 1) throw new Error(`invalid R2 limit: ${name}`)
      if (name !== 'authBanMs') limits[name] = Math.min(limits[name], cap)
    }
  }
  const stations = new StationRegistry(config, store)
  const perIp = new Map() // ip -> open sockets
  const failures = new Map() // ip -> { count, until, lastLog }
  let open = 0

  const aedes = await Aedes.createBroker({
    connectTimeout: limits.connectTimeoutMs,
    keepaliveLimit: limits.keepaliveLimitS,
    maxClientsIdLength: 23,
    maxTopicLevels: 8,
    maxInflightInbound: 10,
    queueLimit: 10,
    drainTimeout: 20000,
    heartbeatInterval: 60000
  })

  function ipOf (client) {
    return client?.conn?.remoteAddress || 'unknown'
  }

  function banned (ip) {
    const f = failures.get(ip)
    return f && f.until > now()
  }

  function noteFailure (ip, why) {
    const t = now()
    const f = failures.get(ip) || { count: 0, until: 0, lastLog: 0 }
    f.count++
    let justBanned = false
    if (f.count >= limits.authFailuresPerIp) {
      f.until = t + limits.authBanMs
      f.count = 0
      justBanned = true
    }
    if (policy && failures.size >= 4096 && !failures.has(ip)) failures.delete(failures.keys().next().value)
    failures.set(ip, f)
    // Scanners retry quickly; one line per IP per minute, plus every ban.
    if (justBanned || t - f.lastLog > 60000) {
      f.lastLog = t
      log(`auth fail ip=${ip} reason=${why}${justBanned ? ` banned ${limits.authBanMs / 1000} s` : ''}`)
    }
  }

  // Sessions are always clean: SQLite already keeps every message, and an
  // offline persistent session would grow in memory without bound.
  aedes.preConnect = (client, packet, callback) => {
    const ip = ipOf(client)
    if (banned(ip) || (policy && !policy.connect(packet))) return callback(null, false)
    packet.clean = true
    callback(null, true)
  }

  aedes.authenticate = (client, username, password, callback) => {
    const ip = ipOf(client)
    const fail = (why) => {
      noteFailure(ip, why)
      const err = new Error('bad credentials')
      err.returnCode = 4
      callback(err, false)
    }
    const account = stations.mqttAccount(username)
    if (!account || !password || (policy && !policy.account(account))) return fail('unknown user')
    if (!account.clientId(client.id)) return fail(policy ? 'invalid client id' : `client id ${JSON.stringify(client.id)} not allowed for ${username}`)
    verifyPassword(password.toString('utf8'), account.passwordHash).then((ok) => {
      if (!ok) return fail(`wrong password for ${username}`)
      failures.delete(ip)
      client.wsAccount = account
      client.wsWindow = { start: now(), count: 0 }
      callback(null, true)
    })
  }

  let r2
  try {
    r2 = control ? controlDispatch(aedes, stations, store, control, now, log) : null
  } catch (err) {
    await new Promise(resolve => aedes.close(resolve))
    throw err
  }
  aedes.authorizePublish = (client, packet, callback) => {
    const account = client?.wsAccount
    if (policy && !policy.publish(account, packet)) return callback(new Error('R2 publish denied'))
    const deviceId = account?.publish.get(packet.topic)
    if (!deviceId) return callback(new Error(`publish to ${packet.topic} not allowed`))
    const w = client.wsWindow
    const t = now()
    if (t - w.start >= 60000) {
      w.start = t
      w.count = 0
    }
    if (++w.count > limits.publishesPerMinute) return callback(new Error('publish rate limit'))
    if (r2 && packet.payload.subarray(0, 3).toString('latin1') === 'A3.') {
      if (account.kind !== 'device') return callback(new Error('reserved control channel'))
      try { r2.receive(client, deviceId, packet) } catch (err) {
        // A malformed extension must never disconnect S1/G2.1 on the same modem.
        if (!err.statusCode) log('R2 state not confirmed')
      }
      packet.retain = false
      return callback(null)
    }
    packet.retain = false
    let result
    try {
      result = store.record({
        g2: Boolean(account.ack),
        receivedAt: t,
        direction: account.kind === 'device' ? 'up' : 'down',
        deviceId,
        clientId: client.id,
        topic: packet.topic,
        qos: packet.qos,
        dup: packet.dup,
        payload: packet.payload.toString('utf8')
      })
      if (result === 'duplicate') log(`dup ${deviceId} ${packet.payload.length}B`)
      if (['location_conflict', 'location_sample_conflict', 'soil_conflict'].includes(result)) log(`${result} ${deviceId}`)
    } catch (err) {
      log(`store error ${err.message}`)
      return callback(new Error('store failed'))
    }
    // A lost S1 receipt is recovered by repeating the query, not the batch.
    // Both kinds of application receipt are emitted only after COMMIT.
    if (account.ack && (result?.eventId || result?.receipt)) {
      const receipt = result.receipt ?? (result.index === undefined ? `saved:${deviceId}:${result.eventId}` :
        `sample_saved:${deviceId}:${result.eventId}:${result.index}`)
      aedes.publish({ topic: account.ack, qos: 1, retain: false,
        payload: Buffer.from(receipt) }, (err) => {
        if (err) log(`receipt delivery error ${deviceId}: ${err.message}`)
      })
    }
    callback(null)
  }

  aedes.authorizeSubscribe = (client, sub, callback) => {
    if (policy && !policy.subscribe(client.wsAccount, sub)) return callback(null, null)
    if (!client.wsAccount?.subscribe.has(sub.topic)) return callback(null, null)
    callback(null, sub)
  }

  aedes.on('clientReady', (c) => log(`online ${c.id} user=${c.wsAccount?.username} ip=${ipOf(c)}`))
  aedes.on('clientDisconnect', (c) => log(`offline ${c.id}`))
  aedes.on('keepaliveTimeout', (c) => log(`keepalive timeout ${c.id}`))
  aedes.on('clientError', (c, err) => log(policy ? `mqtt client error ip=${ipOf(c)}` : `client error ${c.id} ${err.message}`))

  function admit (socket) {
    const ip = socket.remoteAddress || 'unknown'
    if (lab && !lab.allowedPeers.includes(peerIp(ip))) return false
    const mine = perIp.get(ip) || 0
    if (open >= limits.maxConnections || mine >= limits.maxConnectionsPerIp || banned(ip)) return false
    open++
    perIp.set(ip, mine + 1)
    socket.once('close', () => {
      open--
      const left = (perIp.get(ip) || 1) - 1
      if (left > 0) perIp.set(ip, left)
      else perIp.delete(ip)
    })
    return true
  }

  function handle (socket) {
    const ip = socket.remoteAddress || 'unknown'
    socket.setNoDelay(true)
    const guard = new FrameGuard(socket, limits.maxPacket)
    guard.on('oversize', (err) => log(`drop ip=${ip} ${err.message}`))
    guard.on('error', () => {})
    aedes.handle(guard)
  }

  let server
  try {
    server = policy
      ? createTlsServer(tlsConfig, limits, admit, handle, noteFailure)
      : net.createServer(socket => admit(socket) ? handle(socket) : socket.destroy())
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(config.mqtt.port, config.mqtt.host, () => {
        server.off('error', reject)
        server.on('error', () => log('mqtt listener error'))
        resolve()
      })
    })
  } catch (err) {
    r2?.close()
    await new Promise(resolve => aedes.close(resolve))
    throw err
  }
  log(`${policy ? 'mqtt+tls' : 'mqtt'} listening ${config.mqtt.host}:${server.address().port}`)

  return {
    aedes,
    r2,
    stations,
    server,
    port: server.address().port,
    connections: () => open,
    // aedes first: it disconnects the clients, which lets server.close finish.
    async close () {
      r2?.close()
      const closed = new Promise((resolve) => server.close(() => resolve()))
      await new Promise((resolve) => aedes.close(() => resolve()))
      await closed
    }
  }
}

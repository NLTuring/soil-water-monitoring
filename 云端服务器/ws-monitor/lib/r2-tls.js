import { createPrivateKey, X509Certificate } from 'node:crypto'
import { isIP } from 'node:net'
import tls from 'node:tls'

// Offline preflight. Trust roots and chain verification belong to the device;
// never accept a CN-only certificate as a substitute for a DNS SAN.
export function tlsOptions ({ hostName, cert, key }, now = Date.now) {
  if (typeof hostName !== 'string' || hostName.length > 253 || isIP(hostName) ||
      !hostName.includes('.') || !hostName.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) {
    throw new Error('R2 TLS requires a DNS host name')
  }
  if (!Buffer.isBuffer(cert) || !Buffer.isBuffer(key) || !cert.includes('-----BEGIN CERTIFICATE-----') ||
      !key.includes('PRIVATE KEY-----')) throw new Error('R2 TLS requires PEM buffers')
  const leaf = new X509Certificate(cert)
  if (!leaf.checkHost(hostName, { subject: 'never', partialWildcards: false })) throw new Error('R2 TLS DNS SAN mismatch')
  const t = now()
  if (!(Date.parse(leaf.validFrom) <= t && t < Date.parse(leaf.validTo))) throw new Error('R2 TLS certificate outside validity period')
  if (!leaf.checkPrivateKey(createPrivateKey(key))) throw new Error('R2 TLS private key mismatch')
  const options = { cert, key, minVersion: 'TLSv1.2', handshakeTimeout: 10000 }
  tls.createSecureContext(options) // also parse the supplied chain before opening any socket
  return options
}

export function publicPolicy (config, control) {
  if (config.mqtt?.port !== 8883 || !isIP(config.mqtt.host) || config.web?.host !== '127.0.0.1' || config.web.port !== 13381) {
    throw new Error('R2 requires MQTT TLS on port 8883 and web on 127.0.0.1:13381')
  }
  const sites = control?.permits?.sites
  if (typeof control?.keyFor !== 'function' || !Array.isArray(sites) || !sites.length ||
      !Array.isArray(config.devices) || sites.length !== config.devices.length || config.observers?.length) {
    throw new Error('R2 requires independent control permits and device-only accounts')
  }
  const ids = new Set()
  for (const d of config.devices) {
    const suffix = /^ws_dev_([a-z0-9]{3,10})$/.exec(d.id)?.[1]
    if (!suffix || suffix === 'demo' || ids.has(d.id) || !sites.includes(d.id) || d.g2 === false ||
        d.username !== d.id || d.clientId !== `r2lab_${suffix}` || d.up !== `r2lab/${suffix}/up` || d.down !== `r2lab/${suffix}/down`) {
      throw new Error('R2 station ACL mismatch')
    }
    ids.add(d.id)
  }
  // The registry may also contain accounts provisioned by older web versions.
  return {
    connect: p => p.protocolId === 'MQTT' && p.protocolVersion === 4 && !p.bridgeMode && p.clean === true && !p.will,
    account: a => a?.kind === 'device' && ids.has(a.username),
    publish: (a, p) => p.qos === 1 && p.retain === false && ids.has(a?.username) && a.publish.get(p.topic) === a.username,
    subscribe: (a, s) => s.qos === 1 && ids.has(a?.username) && a.subscribe.has(s.topic)
  }
}

export function createTlsServer (options, limits, admit, handle, fail) {
  const server = tls.createServer({ ...options, handshakeTimeout: Math.min(options.handshakeTimeout, limits.connectTimeoutMs) }, socket => {
    socket.disableRenegotiation()
    handle(socket)
  })
  // Count TCP sockets before TLS completes, not just authenticated MQTT peers.
  server.maxConnections = limits.maxConnections
  server.prependListener('connection', socket => {
    socket.on('error', () => socket.destroy())
    if (!admit(socket)) socket.destroy()
  })
  server.on('tlsClientError', (_err, socket) => {
    const ip = socket.remoteAddress
    socket.destroy()
    if (ip) fail(ip, 'TLS handshake')
  })
  return server
}

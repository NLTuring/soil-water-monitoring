import https from 'node:https'
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { photoError, photoSuccess } from './photo-response.js'

const PREFIX = '/v1/photos'
const EPOCH = /^[a-f0-9]{32}$/
const DEVICE = /^[A-Za-z0-9_-]{1,64}$/
const UPLOAD = /^[a-f0-9]{32}$/
const SIGNATURE = /^A3Photo-v1 ts=(\d{10}),sig=([a-f0-9]{64})$/
const MAX_INIT = 2048
const BLOCK = 1008
const AUTH_SKEW_S = 300
const IP_WINDOW_MS = 60000
const IP_LIMIT = 120

function fail (statusCode, code) {
  throw Object.assign(new Error(code), { statusCode, code })
}

function hash (data) {
  return createHash('sha256').update(data).digest('hex')
}

function derivedKey (rawKey, device, stateEpoch, mediaEpoch) {
  if (!Buffer.isBuffer(rawKey) || rawKey.length !== 32 || !EPOCH.test(stateEpoch) || !EPOCH.test(mediaEpoch)) fail(403, 'forbidden')
  return createHmac('sha256', rawKey).update(`A3PhotoHTTPSv1\0${device}\0${stateEpoch}\0${mediaEpoch}`, 'utf8').digest()
}

export function photoRequestSignature ({ key, device, stateEpoch, mediaEpoch, timestamp, method, path, body, offset, chunkSha256 }) {
  const data = Buffer.isBuffer(body) ? body : Buffer.from(body || '')
  const canonical = ['A3PHOTO-HTTPS-V1', device, stateEpoch, mediaEpoch, String(timestamp), method, path,
    offset === undefined ? '-' : String(offset), chunkSha256 ?? '-', String(data.length), hash(data)].join('\n')
  return createHmac('sha256', derivedKey(key, device, stateEpoch, mediaEpoch)).update(canonical, 'utf8').digest('hex')
}

async function readBody (req, limit, exact) {
  if (req.headers['transfer-encoding'] !== undefined) fail(400, 'invalid_request')
  const raw = req.headers['content-length']
  if (exact === 0) {
    if (raw !== undefined && !/^0+$/.test(raw)) fail(400, 'invalid_request')
    return Buffer.alloc(0)
  }
  if (typeof raw !== 'string' || !/^(0|[1-9][0-9]*)$/.test(raw)) fail(400, 'invalid_request')
  const declared = Number(raw)
  if (exact === 1 && (declared < 1 || declared > limit)) fail(413, 'body_size')
  if (!Number.isSafeInteger(declared) || declared > limit) fail(413, 'body_size')
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit || size > declared) fail(413, 'body_size')
    chunks.push(chunk)
  }
  if (size !== declared) fail(400, 'invalid_request')
  return Buffer.concat(chunks, size)
}

function uniqueHeaders (req) {
  const counts = new Map()
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i].toLowerCase()
    if (['authorization', 'x-device-id', 'x-state-epoch', 'x-media-epoch', 'x-offset', 'x-chunk-sha256', 'content-type', 'content-length'].includes(name)) {
      counts.set(name, (counts.get(name) || 0) + 1)
    }
  }
  if ([...counts.values()].some(n => n !== 1)) fail(400, 'invalid_request')
}

function authenticate (req, body, keyFor, stateEpoch, mediaEpochFor, now) {
  const device = req.headers['x-device-id']
  const mediaEpochHeader = req.headers['x-media-epoch']
  const authorization = req.headers.authorization
  const match = typeof authorization === 'string' && SIGNATURE.exec(authorization)
  if (!DEVICE.test(device || '') || !match || !EPOCH.test(stateEpoch) || !EPOCH.test(mediaEpochHeader || '')) fail(403, 'forbidden')
  const timestamp = Number(match[1])
  if (Math.abs(Math.floor(now() / 1000) - timestamp) > AUTH_SKEW_S) fail(403, 'forbidden')
  const key = keyFor(device)
  if (!key) fail(403, 'forbidden')
  const currentMediaEpoch = mediaEpochFor(device)
  if (!EPOCH.test(currentMediaEpoch || '') || currentMediaEpoch !== mediaEpochHeader || req.headers['x-state-epoch'] !== stateEpoch) fail(403, 'forbidden')
  const offset = req.headers['x-offset']
  const chunkSha256 = req.headers['x-chunk-sha256']
  const expected = Buffer.from(photoRequestSignature({ key, device, stateEpoch, mediaEpoch: currentMediaEpoch, timestamp,
    method: req.method, path: req.url, body, offset, chunkSha256 }), 'hex')
  const actual = Buffer.from(match[2], 'hex')
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) fail(403, 'forbidden')
  return { device, mediaEpoch: currentMediaEpoch }
}

function send (res, response) {
  res.writeHead(response.status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store, no-transform',
    'Content-Length': response.bytes,
    'Connection': 'close'
  })
  res.end(response.body, 'utf8')
}

function bodyLimit (operation) {
  if (operation === 'init') return [MAX_INIT, 1]
  if (operation === 'chunk') return [BLOCK, 1]
  return [0, 0]
}

function route (url) {
  if (url.search || url.hash || url.pathname !== url.pathname.toLowerCase()) fail(404, 'route_not_found')
  if (url.pathname === `${PREFIX}/init`) return { operation: 'init', id: null }
  const match = new RegExp(`^${PREFIX}/([a-f0-9]{32})/(chunk|status|complete)$`).exec(url.pathname)
  if (!match) fail(404, 'route_not_found')
  return { id: match[1], operation: match[2] }
}

export function createPhotoHandler ({ photos, keyFor, stateEpoch, mediaEpoch, now = Date.now }) {
  if (!photos || typeof keyFor !== 'function' || !EPOCH.test(stateEpoch || '') || typeof mediaEpoch !== 'function') {
    throw new TypeError('photo HTTPS configuration')
  }
  return async (req, res) => {
    try {
      uniqueHeaders(req)
      if (req.headers.origin !== undefined || req.headers['content-encoding'] !== undefined) fail(415, 'content_type')
      const request = route(new URL(req.url, 'https://photo.invalid'))
      if (req.method !== (request.operation === 'status' ? 'GET' : 'POST')) fail(405, 'method')
      const [limit, exact] = bodyLimit(request.operation)
      if (request.operation === 'init' && req.headers['content-type']?.split(';')[0] !== 'application/json') fail(415, 'content_type')
      if (request.operation === 'chunk' && req.headers['content-type']?.split(';')[0] !== 'application/octet-stream') fail(415, 'content_type')
      const body = await readBody(req, limit, exact)
      const authenticated = authenticate(req, body, keyFor, stateEpoch, mediaEpoch, now)
      const { device, mediaEpoch: currentMediaEpoch } = authenticated
      let result
      if (request.operation === 'init') {
        let metadata
        try { metadata = JSON.parse(body.toString('utf8')) } catch { fail(400, 'invalid_request') }
        if (metadata.media_epoch !== currentMediaEpoch) fail(403, 'forbidden')
        result = await photos.init(device, metadata)
      } else if (request.operation === 'chunk') {
        const offset = req.headers['x-offset']
        const digest = req.headers['x-chunk-sha256']
        if (typeof offset !== 'string' || !/^(0|[1-9][0-9]{0,5})$/.test(offset) ||
            typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) fail(400, 'invalid_request')
        result = await photos.chunk(device, request.id, Number(offset), body, digest)
      } else if (request.operation === 'status') result = await photos.status(device, request.id)
      else result = await photos.complete(device, request.id)
      send(res, photoSuccess(request.operation, result, device, request.id))
    } catch (error) {
      send(res, photoError(error))
    }
  }
}

export function createPhotoHttpsServer ({ tls, photos, keyFor, stateEpoch, mediaEpoch, host = '0.0.0.0', port = 18443, now = Date.now }) {
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new TypeError('photo HTTPS port')
  const handler = createPhotoHandler({ photos, keyFor, stateEpoch, mediaEpoch, now })
  const server = https.createServer({ ...tls, maxHeaderSize: 4096, requestCert: false, rejectUnauthorized: true }, handler)
  server.maxConnections = 24
  server.headersTimeout = 10000
  server.requestTimeout = 20000
  server.keepAliveTimeout = 1000
  const peers = new Map()
  server.on('connection', socket => {
    const ip = socket.remoteAddress || 'unknown'
    const time = now()
    let window = peers.get(ip)
    if (!window || time - window.start >= IP_WINDOW_MS) window = { start: time, count: 0 }
    if (++window.count > IP_LIMIT) {
      socket.destroy()
      return
    }
    peers.set(ip, window)
    if (peers.size > 4096) {
      for (const [address, item] of peers) if (time - item.start >= IP_WINDOW_MS) peers.delete(address)
    }
  })
  return {
    server,
    listen: () => new Promise((resolve, reject) => {
      const error = err => { server.off('listening', ready); reject(err) }
      const ready = () => { server.off('error', error); resolve(server.address()) }
      server.once('error', error)
      server.once('listening', ready)
      server.listen(port, host)
    }),
    close: () => new Promise(resolve => { server.closeAllConnections(); server.close(() => resolve()) })
  }
}

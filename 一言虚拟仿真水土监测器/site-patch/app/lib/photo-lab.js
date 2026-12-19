// Disposable loopback adapter only. HTTP methods and headers are not an Air contract.
import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomBytes } from 'node:crypto'
import { photoError, photoSuccess } from './photo-response.js'

function requireInput (ok, statusCode = 400, code = 'invalid_request') {
  if (!ok) throw Object.assign(new Error(code), { statusCode, code })
}
async function body (req, max, type) {
  requireInput(req.headers['content-type']?.split(';')[0] === type, 415, 'content_type')
  const declared = req.headers['content-length']
  const length = Number(declared)
  requireInput(req.headers['transfer-encoding'] === undefined && typeof declared === 'string' && /^[0-9]+$/.test(declared) &&
    length > 0 && length <= max, 413, 'body_size')
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    requireInput(size <= max, 413, 'body_size')
    chunks.push(chunk)
  }
  requireInput(size === length)
  return Buffer.concat(chunks)
}

// The same request handler can be exercised with streams in memory, without a server.
export function photoHandler (photos, identities) {
  return async (req, res) => {
    let response
    try {
      for (const name of ['authorization', 'content-type', 'content-length', 'x-offset', 'x-chunk-sha256']) {
        requireInput(!req.headersDistinct?.[name] || req.headersDistinct[name].length === 1)
      }
      const device = identities.get(req.headers.authorization)
      requireInput(device && req.headers.origin === undefined, 403, 'forbidden')
      requireInput(req.headers['content-encoding'] === undefined, 415, 'content_type')
      const match = /^\/lab\/photos\/(init|([a-f0-9]{32})\/(chunk|status|complete))$/.exec(req.url)
      requireInput(match, 404, 'route_not_found')
      const [, , id, op = 'init'] = match
      requireInput(req.method === (op === 'status' ? 'GET' : 'POST'), 405, 'method')
      let result
      if (op === 'init') {
        const bytes = await body(req, 2048, 'application/json')
        let meta
        try { meta = JSON.parse(bytes.toString('utf8')) } catch { requireInput(false) }
        result = await photos.init(device, meta)
      } else if (op === 'chunk') {
        const offset = req.headers['x-offset']
        requireInput(/^(0|[1-9][0-9]{0,5})$/.test(offset))
        const data = await body(req, 1008, 'application/octet-stream')
        result = await photos.chunk(device, id, Number(offset), data, req.headers['x-chunk-sha256'])
      } else {
        const length = req.headers['content-length']
        requireInput(req.headers['transfer-encoding'] === undefined && (length === undefined || (typeof length === 'string' && /^0+$/.test(length))))
        result = await photos[op](device, id)
      }
      response = photoSuccess(op, result, device, id)
    } catch (err) {
      response = photoError(err)
    }
    // Send uncompressed UTF-8 once. Never append another reply after a write error.
    res.writeHead(response.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store, no-transform',
      'Content-Length': response.bytes })
    res.end(response.body, 'utf8')
  }
}

export async function startPhotoLab (photos, devices) {
  const tokens = new Map(devices.map(id => [id, randomBytes(24).toString('hex')]))
  const identities = new Map([...tokens].map(([id, token]) => ['Bearer ' + token, id]))
  const server = createServer(photoHandler(photos, identities))
  server.requestTimeout = 15000
  server.headersTimeout = 10000
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { url: `http://127.0.0.1:${server.address().port}/lab/photos`, tokens,
    close: () => new Promise(resolve => server.close(resolve)) }
}

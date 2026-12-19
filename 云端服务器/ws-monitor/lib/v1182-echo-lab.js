// Disposable loopback HTTP measurements only. No photo store, forwarding or TLS.
import { createHash, randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'

const path = '/lab/v1182/echo'
const methods = ['GET', 'POST', 'PUT']
const lengths = new Set([1008, 2016, 4032])
const maxTotal = 0xffffffff

function reply (res, status, value) {
  const json = JSON.stringify(value)
  const size = Buffer.byteLength(json)
  // All fields are bounded ASCII. Fail closed if the response schema changes.
  if (size > 256) return res.destroy()
  res.writeHead(status, {
    'Content-Type': 'application/json', 'Content-Length': size,
    'Cache-Control': 'no-store', Connection: 'close',
    ...(status === 405 && { Allow: methods.join(', ') })
  })
  res.end(json)
}

function validRange (range, offset, length) {
  const match = /^bytes (0|[1-9]\d{0,9})-(0|[1-9]\d{0,9})\/([1-9]\d{0,9})$/.exec(range)
  if (!match) return false
  const [start, end, total] = match.slice(1).map(Number)
  return start === offset && end === offset + length - 1 && end < total && total <= maxTotal
}

export async function startV1182EchoLab () {
  const token = randomBytes(24).toString('hex')
  const server = createServer({ maxHeaderSize: 4096, headersTimeout: 5000, requestTimeout: 10000 }, async (req, res) => {
    const reject = (status, code) => reply(res, status, { code })
    const h = req.headers
    const { method } = req
    // headersDistinct retains duplicates that Node would discard for e.g. Authorization.
    if (Object.values(req.headersDistinct).some(values => values.length !== 1)) return reject(400, 'duplicate_header')
    if (h.host !== host || h.origin !== undefined || h.authorization !== 'Bearer ' + token) return reject(403, 'forbidden')
    if (req.url !== path) return reject(404, 'route_not_found')
    if (!methods.includes(method)) return reject(405, 'method')
    if (h['transfer-encoding'] !== undefined || h['content-encoding'] !== undefined || h.trailer !== undefined) {
      return reject(400, 'encoding')
    }
    const size = h['content-length']
    const range = h['content-range']
    const start = h['x-offset']
    const expected = h['x-chunk-sha256']
    if (method === 'GET') {
      if ((size !== undefined && size !== '0') || range !== undefined || start !== undefined || expected !== undefined) {
        return reject(400, 'probe_only')
      }
      return reply(res, 200, { method, length: 0 })
    }
    if (h['content-type'] !== 'application/octet-stream') return reject(415, 'content_type')
    if (size === undefined) return reject(411, 'length_required')
    const length = Number(size)
    if (length > 4032) return reject(413, 'too_large')
    if (!lengths.has(length) || String(length) !== size) return reject(400, 'block_length')
    const offset = Number(start)
    if (!/^(0|[1-9]\d{0,9})$/.test(start) || offset + length > maxTotal) return reject(400, 'offset')
    if (!/^[a-f0-9]{64}$/.test(expected)) return reject(400, 'sha256')
    if (range !== undefined && !validRange(range, offset, length)) return reject(400, 'content_range')

    const hash = createHash('sha256')
    let received = 0
    try {
      for await (const chunk of req) {
        received += chunk.length
        if (received > length) return reject(400, 'length_mismatch')
        hash.update(chunk)
      }
    } catch {
      // A truncated HTTP message may already have lost its response socket.
      if (!res.destroyed) reject(400, 'incomplete')
      return
    }
    if (!req.complete || received !== length) return reject(400, 'length_mismatch')
    const sha256 = hash.digest('hex')
    const measured = { method, length: received, sha256, offset, content_range: range }
    if (sha256 !== expected) return reply(res, 422, { code: 'sha256_mismatch', ...measured })
    reply(res, 200, measured)
  })
  server.setTimeout(10000)
  server.on('checkContinue', (_, res) => reply(res, 417, { code: 'expectation' }))
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const host = `127.0.0.1:${server.address().port}`
  const lab = {
    url: `http://${host}${path}`,
    close: () => new Promise(resolve => {
      server.close(resolve)
      server.closeAllConnections()
    })
  }
  // Keep the per-run credential out of ordinary inspection and JSON serialization.
  return Object.defineProperty(lab, 'token', { value: token })
}

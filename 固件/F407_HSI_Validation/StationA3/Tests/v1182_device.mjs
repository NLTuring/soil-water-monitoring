// Device-side host test only. No target overrides, modem, station or photo store.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { Agent, request } from 'node:http'
import { isDeepStrictEqual } from 'node:util'
import { startV1182EchoLab } from '../../../../云端服务器/ws-monitor/lib/v1182-echo-lab.js'

assert(process.argv.length === 2, 'Run without arguments')
const host = '127.0.0.1'
const path = '/lab/v1182/echo'
const sha = b => createHash('sha256').update(b).digest('hex')
const sample = n => Buffer.from(Array.from({ length: n }, (_, i) => i % 256))
// Computed separately with the preparation sheet's PowerShell pattern and .NET SHA256.
const reference = {
  1008: 'aec993095efd18faa34964b685e80c552d5a7fd8c36df187814d44f810ebc5b4',
  2016: 'ad31b5da754fef21e060d93bd5a63c4be55a656dffb9acf8b2c832a59ceae7c9',
  4032: 'e8ed6e08a7efcf1613db401e43cad0526bd08179fb1efd2bfc1fe00671a719c2'
}
for (const n of [1008, 2016, 4032]) assert.equal(sha(sample(n)), reference[n])

const rows = execFileSync('cmd.exe', ['/d', '/c', '.\\v1182_device.cmd'], {
  cwd: import.meta.dirname, encoding: 'ascii', stdio: ['ignore', 'pipe', 'inherit'], timeout: 60000
}).trim().split(/\r?\n/)
assert.equal(rows.length, 10)
const chunks = rows.map((line, i) => {
  const [start, length, digest, hex] = line.split(' ')
  assert.equal(start, String(i * 1008))
  assert.equal(length, '1008')
  assert.equal(digest, reference[1008])
  assert.equal(hex, sample(1008).toString('hex'))
  return { offset: Number(start), body: Buffer.from(hex, 'hex'), digest }
})
console.log('PASS C rc1: 10 x 1008 B, offsets 0..9072, exact bytes and SHA-256')

// Exact response shape, including absence of optional fields. Don't print raw replies.
function verify (reply, status, expected) {
  assert.equal(reply.status, status, 'HTTP status')
  assert.equal(reply.headers['content-type'], 'application/json', 'response type')
  assert.equal(reply.headers['cache-control'], 'no-store', 'cache policy')
  assert(reply.bytes.length <= 256 && reply.headers['content-length'] === String(reply.bytes.length), 'response size')
  let value
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(reply.bytes)) }
  catch { throw new Error('invalid JSON') }
  assert(isDeepStrictEqual(value, expected), 'response fields')
}

const lab = await startV1182EchoLab()
const agent = new Agent({ keepAlive: false }) // no global proxy agent, DNS or redirect following
let peak = 0, count = 0
try {
  const port = Number(new URL(lab.url).port)
  assert(port > 0 && lab.url === `http://${host}:${port}${path}`, 'unexpected echo endpoint')
  async function send (method, body, headers, status, expected, auth = true) {
    const res = await new Promise((resolve, reject) => {
      const req = request({
        hostname: host, localAddress: host, family: 4, port, agent, method, path,
        headers: { ...(auth ? { Authorization: `Bearer ${lab.token}` } : {}), ...headers },
        signal: AbortSignal.timeout(5000)
      }, resolve)
      req.on('error', reject)
      req.end(body)
    })
    const parts = []
    let size = 0
    for await (const b of res) {
      size += b.length
      assert(size <= 256, 'oversized response')
      parts.push(b)
    }
    assert(res.complete, 'incomplete response')
    const reply = { status: res.statusCode, headers: res.headers, bytes: Buffer.concat(parts) }
    assert(!reply.bytes.includes(lab.token) && !JSON.stringify(res.rawHeaders).includes(lab.token), 'credential echoed')
    verify(reply, status, expected)
    peak = Math.max(peak, size)
    count++
    return reply
  }
  const headers = ({ offset, body, digest }, range) => ({
    'Content-Type': 'application/octet-stream', 'Content-Length': String(body.length),
    'X-Offset': String(offset), 'X-Chunk-SHA256': digest,
    ...(range ? { 'Content-Range': range } : {})
  })
  await send('GET', undefined, {}, 200, { method: 'GET', length: 0 })
  let first
  for (const chunk of chunks) {
    const { offset, body } = chunk
    const range = `bytes ${offset}-${offset + 1007}/10080`
    const reply = await send('POST', body, headers(chunk, range), 200, {
      method: 'POST', length: 1008, sha256: reference[1008], offset, content_range: range
    })
    first ??= reply
  }
  for (const length of [1008, 2016, 4032]) {
    const body = sample(length)
    await send('PUT', body, headers({ body, offset: 0, digest: sha(body) }), 200,
      { method: 'PUT', length, offset: 0, sha256: reference[length] })
  }
  console.log('PASS GET empty; POST 1008 B x 10 with range; PUT 1008/2016/4032 B without range')

  const chunk = chunks[0]
  const base = headers(chunk)
  await send('GET', undefined, {}, 403, { code: 'forbidden' }, false)
  await send('GET', undefined, { 'X-Offset': '0' }, 400, { code: 'probe_only' })
  await send('POST', chunk.body, { ...base, 'X-Offset': '01' }, 400, { code: 'offset' })
  await send('POST', chunk.body, { ...base, 'X-Chunk-SHA256': chunk.digest.toUpperCase() }, 400, { code: 'sha256' })
  await send('POST', chunk.body, headers(chunk, 'bytes 1-1008/10080'), 400, { code: 'content_range' })
  await send('POST', chunk.body, { ...base, 'Content-Type': 'text/plain' }, 415, { code: 'content_type' })
  for (const [n, status, code] of [[332, 400, 'block_length'], [4033, 413, 'too_large']]) {
    const body = sample(n)
    await send('POST', body, headers({ body, offset: 0, digest: sha(body) }), status, { code })
  }
  const changed = Buffer.from(chunk.body)
  changed[0] ^= 1
  await send('POST', changed, base, 422, {
    code: 'sha256_mismatch', method: 'POST', length: 1008, sha256: sha(changed), offset: 0
  })
  console.log('PASS 9 HTTP negatives incl. 332 B rejected and bit flip 422 with measured digest')

  // Local corruptions of the first authentic echo must never pass as a good measurement.
  const expected = JSON.parse(first.bytes)
  for (const patch of [{ method: 'PUT' }, { length: 1007 }, { offset: 1008 },
    { sha256: sha(changed) }, { content_range: undefined }, { extra: true }]) {
    const bytes = Buffer.from(JSON.stringify({ ...expected, ...patch }))
    const head = { ...first.headers, 'content-length': String(bytes.length) }
    assert.throws(() => verify({ ...first, bytes, headers: head }, 200, expected), /response fields/)
  }
  assert.throws(() => verify({ ...first, bytes: first.bytes.subarray(1) }, 200, expected), /response size/)
  const oversized = { ...first, bytes: Buffer.alloc(257), headers: { ...first.headers, 'content-length': '257' } }
  assert.throws(() => verify(oversized, 200, expected), /response size/)
  console.log('PASS 8 local response negatives: fields, truncation and 257 B')
} finally {
  agent.destroy()
  await lab.close()
}
console.log(`PASS loopback closed: ${count} HTTP responses, largest JSON ${peak}/256 B; no TLS/modem`)

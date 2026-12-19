import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { request } from 'node:http'
import { startV1182EchoLab } from '../lib/v1182-echo-lab.js'

const hashes = {
  1008: 'aec993095efd18faa34964b685e80c552d5a7fd8c36df187814d44f810ebc5b4',
  2016: 'ad31b5da754fef21e060d93bd5a63c4be55a656dffb9acf8b2c832a59ceae7c9',
  4032: 'e8ed6e08a7efcf1613db401e43cad0526bd08179fb1efd2bfc1fe00671a719c2'
}
function sample (length) {
  const bytes = Buffer.alloc(length)
  for (let i = 0; i < length; i++) bytes[i] = i % 256
  return bytes
}
const block = sample(1008)

async function setup (t) {
  const lab = await startV1182EchoLab()
  t.after(() => lab.close())
  const url = new URL(lab.url)
  assert.equal(url.protocol, 'http:')
  assert.equal(url.hostname, '127.0.0.1')
  assert.ok(Number(url.port) > 0)
  assert.equal(url.pathname, '/lab/v1182/echo')
  assert.ok(!JSON.stringify(lab).includes(lab.token))
  return lab
}

// Use the HTTP client directly to control framing, including deliberate omissions.
function send (lab, { method = 'POST', body = block, headers = {}, suffix = '', truncate = false } = {}) {
  const fields = {
    Authorization: 'Bearer ' + lab.token,
    ...(body && {
      'Content-Type': 'application/octet-stream', 'Content-Length': body.length,
      'X-Offset': '0', 'X-Chunk-SHA256': hashes[body.length]
    }),
    ...headers
  }
  for (const name in fields) if (fields[name] === undefined) delete fields[name]
  return new Promise((resolve, reject) => {
    const req = request(lab.url + suffix, { method, headers: fields, agent: false, signal: AbortSignal.timeout(3000) }, res => {
      const parts = []
      res.on('error', reject)
      res.on('data', bytes => parts.push(bytes))
      res.on('end', () => {
        const raw = Buffer.concat(parts)
        const wire = res.rawHeaders.join('\n') + '\n' + raw.toString()
        if (raw.length > 256 || wire.includes(lab.token) || wire.includes('private-marker')) {
          return reject(new Error('response exceeded limit or exposed private data'))
        }
        try {
          resolve({ status: res.statusCode, headers: res.headers, json: raw.length ? JSON.parse(raw) : null })
        } catch (err) { reject(err) }
      })
    })
    req.on('error', reject)
    if (method === 'POST' && !body) {
      req.removeHeader('Content-Length')
      req.removeHeader('Transfer-Encoding')
    }
    if (truncate) req.on('finish', () => req.socket.end())
    if (body) req.write(body)
    req.end()
  })
}

test('ten consecutive binary POSTs, then 2016 and 4032 byte probes, with and without Content-Range', async t => {
  const lab = await setup(t)
  for (const value of [0, 13, 10, 26, 255]) assert.ok(block.includes(value))
  for (let index = 0; index < 10; index++) {
    const offset = index * block.length
    const r = await send(lab, { headers: { 'X-Offset': offset, Cookie: 'private-marker', 'X-Probe': 'private-marker' } })
    assert.equal(r.status, 200)
    assert.equal(r.headers['cache-control'], 'no-store')
    assert.deepEqual(r.json, { method: 'POST', length: 1008, offset, sha256: hashes[1008] })
  }
  for (const length of [2016, 4032]) {
    const offset = 1008
    const range = `bytes ${offset}-${offset + length - 1}/${offset + length}`
    const r = await send(lab, { method: 'PUT', body: sample(length), headers: { 'X-Offset': offset, 'Content-Range': range } })
    assert.equal(r.status, 200)
    assert.deepEqual(r.json, { method: 'PUT', length, offset, sha256: hashes[length], content_range: range })
  }
})

test('only the current lab identity, exact route and allowed methods work, GET is bodyless', async t => {
  const lab = await setup(t)
  const other = await setup(t)
  assert.notEqual(lab.url, other.url)
  assert.ok(lab.token !== other.token)
  const probe = await send(lab, { method: 'GET', body: null })
  assert.equal(probe.status, 200)
  assert.deepEqual(probe.json, { method: 'GET', length: 0 })
  for (const headers of [{ Authorization: undefined }, { Authorization: 'Bearer ' + other.token },
    { Origin: 'null' }, { Host: 'localhost' }]) {
    const r = await send(lab, { headers })
    assert.equal(r.status, 403)
    assert.deepEqual(r.json, { code: 'forbidden' })
  }
  assert.equal((await send(lab, { suffix: '?private-marker' })).status, 404)
  assert.equal((await send(lab, { method: 'GET' })).status, 400)
  for (const method of ['DELETE', 'PATCH', 'HEAD', 'OPTIONS']) {
    const r = await send(lab, { method, body: null })
    assert.equal(r.status, 405)
    assert.equal(r.headers.allow, 'GET, POST, PUT')
  }
})

test('reject malformed block metadata, ambiguous headers, encodings and inconsistent byte ranges', async t => {
  const lab = await setup(t)
  for (const [field, value, code] of [
    ['X-Offset', undefined, 'offset'], ['X-Offset', '-1', 'offset'], ['X-Offset', '00', 'offset'],
    ['X-Offset', '1e3', 'offset'], ['X-Offset', '4294967295', 'offset'], ['X-Offset', ['0', '0'], 'duplicate_header'],
    ['X-Chunk-SHA256', undefined, 'sha256'], ['X-Chunk-SHA256', hashes[1008].toUpperCase(), 'sha256'],
    ['X-Chunk-SHA256', 'private-marker', 'sha256'], ['Content-Encoding', 'gzip', 'encoding'],
    ['Content-Range', 'private-marker', 'content_range'], ['Content-Range', 'bytes 0-1007/*', 'content_range'],
    ['Content-Range', 'bytes 1-1008/2000', 'content_range'], ['Content-Range', 'bytes 0-1006/2000', 'content_range'],
    ['Content-Range', 'bytes 0-1007/1007', 'content_range'], ['Content-Range', 'bytes 0-1007/4294967296', 'content_range']
  ]) {
    const r = await send(lab, { headers: { [field]: value } })
    assert.equal(r.status, 400, field)
    assert.deepEqual(r.json, { code })
  }
  assert.equal((await send(lab, { headers: { 'Content-Type': 'text/plain' } })).status, 415)
  assert.equal((await send(lab, { headers: { 'Content-Length': undefined } })).status, 400) // chunked
  assert.equal((await send(lab, { headers: { Expect: '100-continue' } })).status, 417)
})

test('length errors and premature EOF cannot succeed, mismatched digest reports measured bytes only', async t => {
  const lab = await setup(t)
  for (const length of [0, 1007, 1009, 4033]) {
    const r = await send(lab, { body: sample(length) })
    assert.equal(r.status, length > 4032 ? 413 : 400)
    assert.deepEqual(r.json, { code: length > 4032 ? 'too_large' : 'block_length' })
  }
  const missing = await send(lab, { body: null, headers: { 'Content-Type': 'application/octet-stream' } })
  assert.equal(missing.status, 411)
  assert.deepEqual(missing.json, { code: 'length_required' })
  const short = await send(lab, { headers: { 'Content-Length': '2016' }, truncate: true })
  assert.equal(short.status, 400)
  const changed = Buffer.from(block)
  changed.write('private-marker', 800)
  const r = await send(lab, { body: changed, headers: { 'Content-Range': 'bytes 0-1007/1008' } })
  assert.equal(r.status, 422)
  assert.deepEqual(r.json, { code: 'sha256_mismatch', method: 'POST', length: 1008,
    sha256: createHash('sha256').update(changed).digest('hex'), offset: 0, content_range: 'bytes 0-1007/1008' })
  assert.equal((await send(lab)).status, 200)
})

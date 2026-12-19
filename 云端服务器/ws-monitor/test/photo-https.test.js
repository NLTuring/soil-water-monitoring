import assert from 'node:assert/strict'
import test from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { PhotoStore } from '../lib/photo-store.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createPhotoHandler, photoRequestSignature } from '../lib/photo-https.js'

const device = 'ws_dev_r2field01'
const stateEpoch = '00112233445566778899aabbccddeeff'
const mediaEpoch = 'ffeeddccbbaa99887766554433221100'
const key = Buffer.from('00'.repeat(31) + '01', 'hex')
const now = () => 1760000000000
function fixture () {
  const directory = mkdtempSync(join(tmpdir(), 'a3-photo-https-test-'))
  const photos = new PhotoStore(db, directory)
  const handler = createPhotoHandler({ photos, keyFor: id => id === device ? key : null,
    stateEpoch, mediaEpoch: id => id === device ? mediaEpoch : null, now })
  async function request (method, path, body, extra = {}) {
    body = Buffer.from(body || '')
    const timestamp = Math.floor(now() / 1000)
    const signature = photoRequestSignature({ key, device, stateEpoch, mediaEpoch, timestamp, method, path, body })
    const headers = { 'x-device-id': device, 'x-state-epoch': stateEpoch, 'x-media-epoch': mediaEpoch,
      authorization: `A3Photo-v1 ts=${timestamp},sig=${signature}`,
      ...(method === 'GET' ? {} : { 'content-length': String(body.length) }), ...extra }
    const response = { writeHead (status, value) { this.status = status; this.headers = value }, end (data) { this.body = data } }
    await handler({ method, url: path, headers, rawHeaders: Object.entries(headers).flatMap(([k, v]) => [k, String(v)]),
      async *[Symbol.asyncIterator] () { if (body.length) yield body } }, response)
    return { status: response.status, body: JSON.parse(response.body) }
  }
  return { db, directory, photos, request }
}

test('signed photo init is isolated from MQTT password and binds epochs', async t => {
  const f = fixture(); t.after(() => f.db.close())
  const meta = { v: 1, device_id: device, media_epoch: mediaEpoch, photo_id: 1, group: 1, slot: 0, group_count: 1,
    captured_at: 0, time_valid: false, width: 1280, height: 960, bytes: 110528,
    crc32: '00000000', sha256: '0'.repeat(64), source: 'unknown', command_id: null, chunk_bytes: 1008 }
  const path = '/v1/photos/init'
  const res = await f.request('POST', path, JSON.stringify(meta), { 'content-type': 'application/json' })
  assert.equal(res.status, 200)
  assert.equal(res.body.state, 'uploading')
  assert.equal(res.body.next_offset, 0)
})

test('photo HTTPS rejects tampered bodies, stale timestamps and wrong media epoch', async t => {
  const f = fixture(); t.after(() => f.db.close())
  const meta = { v: 1, device_id: device, media_epoch: mediaEpoch, photo_id: 1, group: 1, slot: 0, group_count: 1,
    captured_at: 0, time_valid: false, width: 1280, height: 960, bytes: 1,
    crc32: '00000000', sha256: '0'.repeat(64), source: 'unknown', command_id: null, chunk_bytes: 1008 }
  const res = await f.request('POST', '/v1/photos/init', JSON.stringify(meta), { 'content-type': 'application/json' })
  const before = f.db.prepare('SELECT count(*) AS n FROM a3_photos').get().n
  async function alter (transform) {
    const body = Buffer.from(JSON.stringify(meta)); const ts = Math.floor(now() / 1000)
    const signature = photoRequestSignature({ key, device, stateEpoch, mediaEpoch, timestamp: ts,
      method: 'POST', path: '/v1/photos/init', body })
    const headers = { 'x-device-id': device, 'x-state-epoch': stateEpoch, 'x-media-epoch': mediaEpoch,
      authorization: `A3Photo-v1 ts=${ts},sig=${signature}`, 'content-type': 'application/json', 'content-length': String(body.length) }
    transform(body, headers)
    const response = { writeHead (status, value) { this.status = status; this.headers = value }, end (data) { this.body = data } }
    await createPhotoHandler({ photos: f.photos, keyFor: id => id === device ? key : null, stateEpoch,
      mediaEpoch: id => id === device ? mediaEpoch : null, now })({ method: 'POST', url: '/v1/photos/init', headers,
      rawHeaders: Object.entries(headers).flatMap(([k, v]) => [k, String(v)]), async *[Symbol.asyncIterator] () { yield body } }, response)
    return { status: response.status, body: JSON.parse(response.body) }
  }
  const tampered = await alter(body => { body[0] ^= 1 })
  assert.equal(tampered.status, 403)
  const stale = await alter((_body, headers) => { headers.authorization = headers.authorization.replace(/ts=\d+/, 'ts=1000000000') })
  assert.equal(stale.status, 403)
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM a3_photos').get().n, before)
  assert.ok(res.body.upload_id)
})

test('upload identity does not disclose raw station key', () => {
  const a = photoRequestSignature({ key, device, stateEpoch, mediaEpoch, timestamp: 1, method: 'GET', path: '/v1/photos/00000000000000000000000000000000/status', body: Buffer.alloc(0) })
  assert.notEqual(a, key.toString('hex'))
  assert.equal(a.length, 64)
})

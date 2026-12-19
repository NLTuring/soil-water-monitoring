// Generate JSON bodies for the device parser, without starting an HTTP service.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { PhotoStore } from '../lib/photo-store.js'
import { picture, metadata, sha } from './r2-lab.mjs'

export async function receiptVectors () {
  const data = picture(), max = 0xffffffff
  const root = mkdtempSync(join(tmpdir(), 'ws-receipt-'))
  const db = new DatabaseSync(':memory:')
  try {
    const photos = new PhotoStore(db, join(root, 'photos'))
    const cases = []
    for (const length of [11, 19, 23, 64]) {
      const meta = metadata(data, length === 11 ? {} : {
        device_id: 'ws_dev_' + 'x'.repeat(length - 7), photo_id: max, group: max,
        slot: 3, command_id: max, captured_at: max
      })
      const site = meta.device_id
      const init = await photos.init(site, meta), id = init.upload_id
      let tail
      for (let offset = 0; offset < data.length; offset += 1008) {
        const part = data.subarray(offset, offset + 1008)
        tail = await photos.chunk(site, id, offset, part, sha(part))
      }
      assert.equal(tail.state, 'received')
      const complete = await photos.complete(site, id)
      assert.equal(complete.state, 'complete')
      assert.deepEqual(await photos.status(site, id), complete)
      assert.deepEqual(await photos.init(site, meta), complete)
      // Substitute a same-length alias only after verifying the actual receipts.
      const bodies = {}
      for (const [name, value] of Object.entries({ init, tail, complete })) {
        const body = JSON.stringify({ ...value, upload_id: '0123456789abcdef'.repeat(2) })
        const bytes = Buffer.byteLength(body)
        assert.equal(bytes, Buffer.byteLength(JSON.stringify(value)))
        bodies[name] = { bytes, body }
      }
      cases.push({ stationBytes: length, ...bodies })
    }
    return { synthetic: true, uploadIdIsAlias: true, jpegBytes: data.length, cases }
  } finally {
    db.close()
    rmSync(root, { recursive: true, force: true })
  }
}

if (import.meta.main) console.log(JSON.stringify(await receiptVectors(), null, 2))

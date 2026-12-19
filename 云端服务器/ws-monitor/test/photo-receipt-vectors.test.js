import assert from 'node:assert/strict'
import test from 'node:test'
import { receiptVectors } from '../tools/photo-receipt-vectors.mjs'

test('full photo receipts exceed the echo limit, require the complete body and survive re-init/status', async () => {
  const vectors = await receiptVectors()
  assert.equal(vectors.jpegBytes, 110204)
  assert.deepEqual(vectors.cases.map(c => [c.stationBytes, c.init.bytes, c.tail.bytes, c.complete.bytes]),
    [[11, 150, 154, 453], [19, 158, 162, 483], [23, 162, 166, 487], [64, 203, 207, 528]])
  for (const c of vectors.cases) {
    const init = JSON.parse(c.init.body), tail = JSON.parse(c.tail.body)
    assert.equal(init.state, 'uploading'); assert.equal(init.next_offset, 0)
    assert.equal(tail.state, 'received'); assert.equal(tail.next_offset, vectors.jpegBytes)
    const bytes = Buffer.from(c.complete.body)
    for (const end of [162, 256, bytes.length - 1]) {
      assert.throws(() => JSON.parse(bytes.subarray(0, end).toString('utf8')), SyntaxError)
    }
    const complete = JSON.parse(bytes.toString('utf8'))
    assert.equal(complete.device_id.length, c.stationBytes)
    assert.equal(complete.state, 'complete'); assert.equal(complete.next_offset, complete.bytes)
    assert.equal(complete.device_id, init.device_id); assert.equal(complete.upload_id, init.upload_id)
    assert.match(complete.media_epoch, /^[0-9a-f]{32}$/)
    assert.match(complete.sha256, /^[0-9a-f]{64}$/)
    if (c.stationBytes > 11) assert.equal(complete.command_id, 0xffffffff)
  }
})

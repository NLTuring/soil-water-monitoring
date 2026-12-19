import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PermitFileAnchor, createEmptyPermitAuthority } from '../lib/permit-file-anchor.js'

test('file authority is pre-created, private, monotonic and independent of an older SQLite tip', t => {
  const dir = mkdtempSync(join(tmpdir(), 'r2-authority-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'authority.json'), site = 'ws_dev_r2a01'
  assert.throws(() => new PermitFileAnchor(path))
  createEmptyPermitAuthority(path)
  const witness = new PermitFileAnchor(path), first = { revision: 1, digest: '1'.repeat(64) }
  assert.equal(witness.read(site), null)
  assert.equal(witness.compareAndSet(site, null, first), true)
  assert.deepEqual(witness.read(site), first)
  assert.equal(witness.compareAndSet(site, null, { revision: 1, digest: '2'.repeat(64) }), false)
  const second = { revision: 2, digest: '3'.repeat(64) }
  assert.equal(witness.compareAndSet(site, first, second), true)
  assert.equal(witness.compareAndSet(site, first, { revision: 3, digest: '4'.repeat(64) }), false)
  assert.deepEqual(witness.read(site), second)
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).tips[site], second)
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600)
})

test('file authority refuses malformed state and public permissions', t => {
  const dir = mkdtempSync(join(tmpdir(), 'r2-authority-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'authority.json')
  writeFileSync(path, '{"version":1,"tips":[]}\n', { mode: 0o600 })
  assert.throws(() => new PermitFileAnchor(path), /ANCHOR_FILE/)
  writeFileSync(path, '{"version":1,"tips":{}}\n', { mode: 0o600 })
  if (process.platform !== 'win32') {
    chmodSync(path, 0o644)
    assert.throws(() => new PermitFileAnchor(path), /ANCHOR_FILE_MODE/)
  }
})

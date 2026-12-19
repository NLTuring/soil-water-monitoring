// Each child exits without closing the queue or SQLite. The parent saves the
// returned test tip separately and supplies it to the next child at startup.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'

const active35 = readFileSync(new URL('../../../验证记录/A3_R2_第六次联调_20261216/control.log', import.meta.url), 'utf8')
  .match(/S35 active fixture wire=(A3\.[\w-]+)/)[1]
const program = `
import assert from 'node:assert/strict'
import { writeSync } from 'node:fs'
import { device } from './tools/r2-fixture.mjs'
import { FileStation, TestAnchor, order, frame } from './tools/r2-next-fixture.mjs'
const [directory, stage, prior] = process.argv.slice(1)
const anchor = new TestAnchor()
if (prior) anchor.tips.set(device, JSON.parse(prior))
const x = new FileStation({ directory, anchor, enroll: stage === 'first' })
const c = x.control
assert.equal(x.db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
assert.equal(x.db.prepare('PRAGMA synchronous').get().synchronous, 2)
if (stage !== 'first') {
  assert.equal(c.session(device), undefined)
  assert.equal(c.state(device).action_ready, false)
  assert.equal(c.state(device).selection_confirmed, false)
}
x.attach()
if (stage === 'first') {
  x.replay(1, 4); x.issue(); x.replay(5, 21)
  assert.equal(c.pending(device).state, 'unknown')
} else if (stage === 'stale') {
  assert.equal(c.state(device).permit_review, 'RECOVERY_REQUIRED')
  assert.throws(() => x.receive(frame(22).wire), /PERMIT_REVIEW/)
  assert.equal(c.next(device), null)
} else if (stage === 'recover') {
  assert.equal(c.pending(device).permit.n, 464)
  assert.throws(() => x.receive(frame(20).wire), /STALE_SESSION/)
  x.replay(22, 34)
  // Supply the device's actual busy variant in place of synthetic S35.
  x.receive(process.argv[4]); x.replay(36, 41)
  assert.equal(c.pending(device), null)
} else {
  assert.equal(c.pending(device), null)
  assert.equal(c.get(device, order.request).state, 'interrupted')
}
assert.deepEqual(x.errors, [])
const tip = stage === 'stale' ? anchor.read(device) : c.ledger.verify(device)
writeSync(1, JSON.stringify({ stage, tip, counts: x.counts(), state: c.get(device, order.request).state, review: c.ledger.review(device) }))
process.exit(0)
`

test('file WAL reconnects after separate Node process exits, rejects a stale parent witness and retains a single original task', t => {
  const directory = mkdtempSync(join(tmpdir(), 'ws-next-process-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const run = (stage, tip) => {
    const p = spawnSync(process.execPath, ['--permission', '--allow-fs-read=*', `--allow-fs-write=${directory}`,
      '--input-type=module', '-e', program, directory, stage, tip ? JSON.stringify(tip) : '', active35], {
      cwd: new URL('../', import.meta.url), encoding: 'utf8', timeout: 30000
    })
    assert.equal(p.status, 0, p.stderr || String(p.error))
    const result = JSON.parse(p.stdout)
    t.diagnostic(JSON.stringify(result))
    return result
  }
  const first = run('first')
  assert.deepEqual(first.counts, { sent: 1, numbers: 1, reserved: 1, bound: 1, accepted: 0, confirmed: 0, review: 0 })
  const stale = run('stale', { ...first.tip, revision: first.tip.revision - 1 })
  assert.equal(stale.review, 'RECOVERY_REQUIRED'); assert.deepEqual(stale.counts, first.counts)
  const recovered = run('recover', first.tip)
  assert.deepEqual(recovered.counts, { ...first.counts, accepted: 1, confirmed: 1 })
  const final = run('final', recovered.tip)
  assert.deepEqual(final.tip, recovered.tip); assert.deepEqual(final.counts, recovered.counts)
})

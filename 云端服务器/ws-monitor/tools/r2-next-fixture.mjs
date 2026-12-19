// Test-only authority outside the SQLite image. Keep this object across a
// simulated service restart, never initialize it from the database being tested.
import { isDeepStrictEqual } from 'node:util'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Store } from '../lib/store.js'
import { createControl, controlQueue } from '../lib/control-dispatch.js'
import { device, options } from './r2-fixture.mjs'

export const epoch = '11'.repeat(16), start = 1797383000
export const order = { op: 'L', request: 'next-L-105', ttl_s: 30 }
export const enrollment = { epoch, generation: 7, mask: 3, high: 104, highestN: 463 }
export const { frames } = JSON.parse(readFileSync(new URL(
  '../../../验证记录/云端_R2_第五次联调_20261216/gnss-selection-vectors.json', import.meta.url), 'utf8'))
export const frame = n => frames[n - 1]
export class TestAnchor {
  tips = new Map()
  read (site) { return structuredClone(this.tips.get(site) ?? null) }
  compareAndSet (site, prior, current) {
    if (!isDeepStrictEqual(this.read(site), prior)) return false
    this.tips.set(site, structuredClone(current))
    return true
  }
}
export class FileStation {
  constructor (settings = {}) {
    this.ownsDir = !settings.directory
    this.dir = settings.directory ?? mkdtempSync(join(tmpdir(), 'ws-next-'))
    this.file = join(this.dir, 'fixture.sqlite')
    this.anchor = settings.anchor ?? new TestAnchor()
    this.ms = 0
    this.settings = settings
    try {
      this.open()
      if (settings.enroll !== false) this.control.ledger.enroll(device, { ...enrollment, ...settings.enrollment })
    } catch (e) { this.close(); throw e }
  }
  open () {
    this.store = new Store(this.file)
    this.db = this.store.db
    this.sent = []; this.errors = []
    this.control = createControl(this.store, { ...options, monotonic: () => this.ms,
      permits: { anchor: this.anchor, sites: [device] } }, () => start * 1000 + this.ms)
    this.queue = controlQueue(this.control, (packet, done) => {
      if (packet.topic !== 'demo/down' || packet.retain || packet.qos !== 1 || packet.payload.length > 63) throw Error('BAD_PACKET')
      this.sent.push({ wire: packet.payload.toString(), done })
    }, msg => this.errors.push(msg))
  }
  attach () {
    this.owner = {}
    this.queue.attach(device, this.owner, 'demo/down')
  }
  reopen () {
    this.queue.close(); this.store.close(); this.open()
  }
  close () {
    try { this.queue?.close(); if (this.db?.isOpen) this.store.close() } finally {
      if (this.ownsDir) rmSync(this.dir, { recursive: true, force: true })
    }
  }
  receive (wire) {
    this.queue.receive(this.owner, device, { payload: Buffer.from(wire), qos: 1, retain: false })
  }
  // Feed the archived uplinks to the real queue. Verify every corresponding
  // downlink before advancing the asynchronous publish callback.
  replay (first, last) {
    for (let n = first; n <= last; n++) {
      const f = frame(n)
      if (f.direction === 'up') {
        this.ms = f.elapsed_ms
        this.receive(f.wire)
      } else {
        if (f.elapsed_ms > this.ms) this.tick(f.elapsed_ms)
        if (this.sent.length !== 1 || this.sent[0].wire !== f.wire) throw Error(`Unexpected downlink at ${n} (${f.op})`)
        this.sent.shift().done()
      }
    }
  }
  tick (ms) { this.ms = ms; this.queue.tick(start * 1000 + ms) }
  issue () { return this.control.issue(device, order, 'fixture') }
  counts () {
    const audit = this.db.prepare('SELECT event,count(*) n FROM r2_audit WHERE device=? GROUP BY event').all(device)
    const events = Object.fromEntries(audit.map(r => [r.event, r.n]))
    const numbers = this.db.prepare("SELECT count(*) n FROM r2_permit_number WHERE device=? AND origin='permit'").get(device).n
    return { sent: events.sent ?? 0, numbers, reserved: events.permit_reserved ?? 0, bound: events.permit_bound ?? 0,
      accepted: events.accepted ?? 0, confirmed: events.confirmed ?? 0, review: events.permit_review ?? 0 }
  }
}

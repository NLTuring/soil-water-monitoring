// Offline protocol experiment. No production tables, transport or capability bit.
import { DatabaseSync } from 'node:sqlite'
import { grantReply as reply, parseGrantRequest, op, state } from '../lib/gnss-codec.js'
export { parseGrantRequest, op, state }

const MAX = 0xffffffff
const check = (ok, why) => { if (!ok) throw new Error(why) }

// Each link represents a previously authenticated, negotiated session. The
// actual envelope, nonce counters and device storage are outside this model.
export class PermitLab {
  constructor (db = new DatabaseSync(':memory:')) {
    check(db.prepare('PRAGMA database_list').all().every(row => !row.file), 'LAB_MEMORY_ONLY')
    this.db = db
    this.links = new Map()
    this.db.exec(`CREATE TABLE IF NOT EXISTS station (id TEXT PRIMARY KEY, epoch TEXT, cursor INTEGER, reviewed INTEGER);
      CREATE TABLE IF NOT EXISTS numbers (site TEXT, n INTEGER, PRIMARY KEY(site,n));
      CREATE TABLE IF NOT EXISTS orders (site TEXT, epoch TEXT, cmd INTEGER, expiry INTEGER, PRIMARY KEY(site,epoch,cmd));
      CREATE TABLE IF NOT EXISTS grants (site TEXT, epoch TEXT, local INTEGER, cmd INTEGER, fingerprint TEXT, n INTEGER, status INTEGER,
        PRIMARY KEY(site,epoch,local), UNIQUE(site,epoch,cmd), UNIQUE(site,n))`)
  }
  close () { this.db.close() }
  run (sql, ...args) { return this.db.prepare(sql).run(...args) }
  get (sql, ...args) { return this.db.prepare(sql).get(...args) }
  provision (site, epoch, cursor, excluded = []) {
    this.run('INSERT INTO station VALUES (?,?,?,1)', site, epoch, cursor)
    for (const n of new Set(excluded)) this.run('INSERT INTO numbers VALUES (?,?)', site, n)
  }
  sentL (site, epoch, cmd, expiry) {
    this.run('INSERT INTO orders VALUES (?,?,?,?)', site, epoch, cmd, expiry)
  }
  connect (site, epoch, negotiated) {
    const link = { site, epoch, negotiated, seq: 0, seen: new Set() }
    this.links.set(site, link)
    return link
  }
  exchange (link, seq, body, now) {
    const { site, epoch } = link
    check(this.links.get(site) === link && link.negotiated, 'NO_SESSION')
    check(Number.isInteger(seq) && seq > link.seq && seq <= MAX, 'SEQUENCE')
    check(Number.isSafeInteger(now) && now > 0, 'CLOCK')
    link.seq = seq
    const req = parseGrantRequest(body), { local } = req
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const response = this.apply(site, epoch, req, seq, now, link.seen.has(local))
      this.db.exec('COMMIT')
      link.seen.add(local)
      return response
    } catch (err) {
      if (this.db.isTransaction) this.db.exec('ROLLBACK')
      throw err
    }
  }
  // The wire experiment calls this inside the transaction owning the session
  // counters and response cache. Only the outermost caller may commit.
  apply (site, epoch, req, seq, now, seen) {
    check(this.db.isTransaction, 'TRANSACTION_REQUIRED')
    const { verb, local, cmd, n, fingerprint } = req
    const key = [site, epoch, local]
    const station = this.get('SELECT * FROM station WHERE id=?', site)
    check(station?.reviewed && station.epoch === epoch && epoch === req.epoch, 'REVIEW')
    check(Number.isSafeInteger(now) && now > 0 && now <= MAX, 'CLOCK')
    const row = () => this.get('SELECT * FROM grants WHERE site=? AND epoch=? AND local=?', ...key)
    const prev = row()
    check(!prev || prev.fingerprint === fingerprint, 'IDENTITY_CONFLICT')
    check(!n || prev?.n === n, 'NUMBER_MISMATCH')
    check(!prev || verb === op.query || seen, 'QUERY_FIRST')
    const order = cmd && this.get('SELECT * FROM orders WHERE site=? AND epoch=? AND cmd=?', site, epoch, cmd)
    if (cmd) {
      check(order, 'NO_SENT_L')
      const owner = this.get('SELECT local FROM grants WHERE site=? AND epoch=? AND cmd=?', site, epoch, cmd)
      check(!owner || owner.local === local, 'COMMAND_CONFLICT')
    }
    if (verb === op.reserve && !prev) {
      check(!cmd || now < order.expiry, 'EXPIRED')
      let number = station.cursor
      while (number <= MAX && this.get('SELECT 1 FROM numbers WHERE site=? AND n=?', site, number)) number++
      check(number > 0 && number <= MAX, 'EXHAUSTED')
      this.run('INSERT INTO numbers VALUES (?,?)', site, number)
      this.run('UPDATE station SET cursor=? WHERE id=?', number + 1, site)
      this.run('INSERT INTO grants VALUES (?,?,?,?,?,?,?)', ...key, cmd || null, fingerprint, number, state.reserved)
    } else if (verb === op.confirm) {
      check(n && prev && prev.status !== state.cancelled, 'NO_GRANT')
      if (prev.status === state.reserved) {
        check(!cmd || now < order.expiry, 'EXPIRED')
        this.run('UPDATE grants SET status=? WHERE site=? AND epoch=? AND local=?', state.bound, ...key)
      }
    } else if (verb === op.cancel) {
      check(prev?.status !== state.bound, 'TOO_LATE')
      if (!prev) this.run('INSERT INTO grants VALUES (?,?,?,?,?,NULL,?)', ...key, cmd || null, fingerprint, state.cancelled)
      else this.run('UPDATE grants SET status=? WHERE site=? AND epoch=? AND local=?', state.cancelled, ...key)
    }
    return reply(req, row(), seq)
  }
}

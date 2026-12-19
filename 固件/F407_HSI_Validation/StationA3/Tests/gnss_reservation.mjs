// Design experiment only: no new G2.1 opcode, database migration or firmware
// entry point. The station ledger is simulated independently of the TF image.
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'

const db = new DatabaseSync(':memory:')
const hex = n => n.toString(16).padStart(8, '0') + '-1'
try {
  db.exec(`CREATE TABLE held (station TEXT, number INTEGER, request TEXT,
    PRIMARY KEY(station,number), UNIQUE(station,request));
    CREATE TABLE station (id TEXT PRIMARY KEY, epoch TEXT, next INTEGER, paused INTEGER);`)
  const put = db.prepare('INSERT INTO held VALUES (?,?,?)')
  const get = db.prepare('SELECT * FROM station WHERE id=?')
  const find = db.prepare('SELECT number FROM held WHERE station=? AND request=?')
  const used = db.prepare('SELECT 1 FROM held WHERE station=? AND number=?')
  const device = 'ws_dev_demo'
  db.prepare('INSERT INTO station VALUES (?,?,?,0)').run(device,'card-A',456)
  // Existing event in the legacy namespace; a random high historical value
  // must be excluded, but cannot force the entire allocator past UINT32_MAX.
  put.run(device,456,'legacy-1');put.run(device,0xfffffff0,'legacy-2')
  function reserve (epoch, session, request) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const state=get.get(device)
      if (state.paused || state.epoch!==epoch) throw new Error('REVIEW')
      const key=JSON.stringify([epoch,session,request])
      let n=find.get(device,key)?.number
      if (n===undefined) {
        n=state.next
        while (n<=0xffffffff && used.get(device,n)) ++n
        if (n<1 || n>0xffffffff) throw new Error('EXHAUSTED')
        put.run(device,n,key)
        db.prepare('UPDATE station SET next=? WHERE id=?').run(n+1,device)
      }
      db.exec('COMMIT')
      return {epoch,session,request,n}
    } catch (e) { db.exec('ROLLBACK');throw e }
  }
  function boot (epoch,session) {
    // Never restore a permit from a removable card, including an old snapshot.
    const consumed=new Set()
    return (permit,request) => {
      if (!permit || permit.epoch!==epoch || permit.session!==session ||
          permit.request!==request || consumed.has(permit.n)) return null
      consumed.add(permit.n)
      return hex(permit.n)
    }
  }
  const first=boot('card-A','session-A')
  const grant=reserve('card-A','session-A',1)
  assert.deepEqual(grant,reserve('card-A','session-A',1))
  assert.equal(first(grant,1),'000001c9-1')
  assert.equal(first(grant,1),null)
  reserve('card-A','session-A',2) // lost reply, spend this number anyway
  const restored=boot('card-A','session-B')
  assert.equal(restored(grant,1),null)
  assert.equal(restored(null,1),null)
  assert.equal(restored(reserve('card-A','session-B',1),1),'000001cb-1')
  assert.throws(()=>reserve('card-B','session-C',1),/REVIEW/)
  db.prepare('UPDATE station SET epoch=? WHERE id=?').run('card-B',device) // simulated manual review
  const changed=boot('card-B','session-C')
  assert.equal(changed(reserve('card-B','session-C',1),1),'000001cc-1')
  assert.throws(()=>reserve('card-A','session-D',1),/REVIEW/)
  db.exec('UPDATE station SET paused=1') // restoration from stale server backup
  assert.throws(()=>reserve('card-B','session-E',1),/REVIEW/)
  db.exec('UPDATE station SET paused=0, next=4294967295')
  assert.equal(reserve('card-B','session-E',2).n,0xffffffff)
  assert.throws(()=>reserve('card-B','session-E',3),/EXHAUSTED/)
  console.log('PASS GNSS design model only: skip legacy, one-use, lost grant, stale TF, new card, rollback quarantine, no uint32 wrap')
} finally { db.close() }

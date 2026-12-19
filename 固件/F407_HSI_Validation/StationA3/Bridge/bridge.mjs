import { check, uint, seal, open, parseUp, encodeDown } from './codec.mjs'
import { photoSchema, receiveChunk } from './photos.mjs'
export { A3Error } from './codec.mjs'

const schema =
  'CREATE TABLE IF NOT EXISTS a3_sessions (' +
  'device TEXT NOT NULL, salt TEXT NOT NULL, active INTEGER NOT NULL,' +
  'up_seq INTEGER NOT NULL DEFAULT 0, dn_seq INTEGER NOT NULL DEFAULT 0,' +
  'last_up TEXT, last_reply TEXT, status TEXT, status_at INTEGER, PRIMARY KEY(device,salt));' +
  'CREATE UNIQUE INDEX IF NOT EXISTS active_a3 ON a3_sessions(device) WHERE active=1;' +
  'CREATE TABLE IF NOT EXISTS a3_requests (' +
  'device TEXT NOT NULL, request TEXT NOT NULL, salt TEXT NOT NULL, seq INTEGER NOT NULL,' +
  'op TEXT NOT NULL, expiry INTEGER NOT NULL, params TEXT NOT NULL, frame TEXT NOT NULL,' +
  'code INTEGER NOT NULL DEFAULT 0, expired INTEGER NOT NULL DEFAULT 0,' +
  'PRIMARY KEY(device,request), UNIQUE(device,salt,seq));' +
  'CREATE UNIQUE INDEX IF NOT EXISTS pending_a3 ON a3_requests(device) WHERE code IN(0,1) AND expired=0;' +
  photoSchema
const names = ['pending','accepted','done','failed','busy','version-conflict','bad-argument','interrupted']
function publicRequest (r) {
  return r ? {request:r.request, op:r.op, seq:r.seq, expiry:r.expiry, code:r.code,
    state:r.expired ? 'expired' : names[r.code]} : null
}

// Use a persistent DatabaseSync file in production. Methods are synchronous,
// with no callback or network send until after COMMIT. keyFor returns a per-
// device 32-byte key. The caller must check MQTT account / topic and web ACL.
export class A3Bridge {
  #db
  #key
  #now

  constructor ({db,keyFor,now=Date.now}) {
    this.#db = db
    this.#key = keyFor
    this.#now = now
    check(typeof keyFor==='function' && typeof now==='function','configuration')
    check(db.prepare('PRAGMA synchronous').get().synchronous>=2,'durability')
    this.#transaction(()=>db.exec(schema))
  }
  #transaction (run) {
    const db = this.#db
    check(!db.isTransaction,'nested')
    db.exec('BEGIN IMMEDIATE')
    try {
      const value = run()
      db.exec('COMMIT')
      return value
    } catch (e) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw e
    }
  }
  #active (device) {
    return this.#db.prepare('SELECT * FROM a3_sessions WHERE device=? AND active=1').get(device)
  }
  #start (device, salt, op) {
    const db = this.#db
    const cur = this.#active(device)
    if (cur?.salt===salt) return cur
    // Keep retired salts. A valid packet from an old boot cannot reactivate it.
    check(!db.prepare('SELECT 1 FROM a3_sessions WHERE device=? AND salt=?').get(device,salt),'replay')
    check(op==='S','handshake')
    db.prepare('UPDATE a3_requests SET code=7 WHERE device=? AND code IN(0,1) AND expired=0').run(device)
    db.prepare('UPDATE a3_sessions SET active=0,last_up=NULL,last_reply=NULL WHERE device=? AND active=1').run(device)
    db.prepare('INSERT INTO a3_sessions(device,salt,active) VALUES(?,?,1)').run(device,salt)
    return this.#active(device)
  }
  #pending (device, now) {
    const db = this.#db
    // An accepted command may still be running after its admission deadline.
    db.prepare('UPDATE a3_requests SET expired=1 WHERE device=? AND code=0 AND expired=0 AND expiry<=?')
      .run(device,Math.floor(now/1000))
    return db.prepare('SELECT * FROM a3_requests WHERE device=? AND code IN(0,1) AND expired=0').get(device)
  }
  #down (s, key, plain) {
    const seq = uint(s.dn_seq+1,1)
    const frame = seal(s.device,key,Buffer.from(s.salt,'hex'),seq,plain)
    this.#db.prepare('UPDATE a3_sessions SET dn_seq=? WHERE device=? AND salt=?').run(seq,s.device,s.salt)
    return {seq,frame}
  }

  // Called only for a device's authenticated up publication. Return the
  // exact encrypted frame to publish, or null when no reply should be sent.
  receive (device, frame) {
    const db = this.#db
    const key = this.#key(device)
    const {salt,seq,plain} = open(device,key,frame)
    const p = parseUp(plain)
    const now = this.#now()
    return this.#transaction(()=>{
      const s = this.#start(device,salt.toString('hex'),p.op)
      check(seq>=s.up_seq,'replay')
      if (seq === s.up_seq) {
        check(s.last_up===frame,'nonce')
        const current = this.#pending(device, now)
        if (current?.code===0) return current.frame
        return s.last_reply
      }
      let response
      if (p.op==='S') {
        const prev = s.status && JSON.parse(s.status)
        check(!prev || prev.boot===p.boot,'boot')
        if (p.code>0 && p.request) {
          db.prepare('UPDATE a3_requests SET code=? WHERE device=? AND salt=? AND seq=? AND code IN(0,1) AND expired=0')
            .run(p.code,device,s.salt,p.request)
        }
        db.prepare('UPDATE a3_sessions SET status=?,status_at=? WHERE device=? AND salt=?')
          .run(JSON.stringify(p),now,device,s.salt)
        response = {op:'K',version:p.config.version}
      } else {
        response = {op:'P',id:p.id,crc:p.crc,offset:receiveChunk(db,device,p,now)}
      }
      const command = this.#pending(device, now)
      // One sequence space for commands, K and P. Do not send higher counters
      // while an unacknowledged command is in flight. On loss, reuse its bytes.
      const waiting = command?.code===0
      const reply = waiting ? command.frame : this.#down(s,key,encodeDown(response)).frame
      db.prepare('UPDATE a3_sessions SET up_seq=?,last_up=?,last_reply=? WHERE device=? AND salt=?')
        .run(seq,frame,waiting ? null : reply,device,s.salt)
      return reply
    })
  }

  // Require a stable idempotency key from the authenticated web action.
  issue (device, {request,op,expiry,config}) {
    check(typeof request==='string' && /^[A-Za-z0-9_-]{1,64}$/.test(request),'request')
    check(['C','L','1','4'].includes(op),'op')
    const bytes = encodeDown({op,expiry,config})
    const params = bytes.toString('hex')
    return this.#transaction(()=>{
      const now = this.#now()
      const pending = this.#pending(device,now)
      const old = this.#db.prepare('SELECT * FROM a3_requests WHERE device=? AND request=?').get(device,request)
      if (old) {
        check(old.params===params,'conflict')
        return {...publicRequest(old), frame:old.code===0 && !old.expired ? old.frame : null}
      }
      check(!pending,'busy')
      const s = this.#active(device)
      check(s?.status,'handshake')
      const st = JSON.parse(s.status)
      check(st.utc,'clock')
      check(expiry>Math.max(Math.floor(now/1000),st.utc),'expiry')
      if (op==='C') check(config.version===st.config.version,'version')
      const {seq,frame} = this.#down(s,this.#key(device),bytes)
      this.#db.prepare('INSERT INTO a3_requests(device,request,salt,seq,op,expiry,params,frame) VALUES(?,?,?,?,?,?,?,?)')
        .run(device,request,s.salt,seq,op,expiry,params,frame)
      this.#db.prepare('UPDATE a3_sessions SET last_reply=NULL WHERE device=? AND salt=?').run(device,s.salt)
      return {request,op,seq,expiry,code:0,state:names[0],frame}
    })
  }
  request (device, request) {
    const r=this.#db.prepare('SELECT * FROM a3_requests WHERE device=? AND request=?').get(device,request)
    if (r?.code===0 && r.expiry<=Math.floor(this.#now()/1000)) r.expired=1
    return publicRequest(r)
  }
  status (device) {
    const s=this.#active(device)
    return s?.status ? {...JSON.parse(s.status),receivedAt:s.status_at} : null
  }
  list (device, {before=0x100000000,limit=40}={}) {
    return this.#db.prepare('SELECT id,group_no AS "group",slot,utc,bytes,crc,finished_at AS receivedAt '+
      'FROM a3_photos WHERE device=? AND id<? AND jpeg IS NOT NULL ORDER BY id DESC LIMIT ?')
      .all(device,uint(before,1,0x100000000),uint(limit,1,200))
  }
  photo (device, id) {
    const row=this.#db.prepare('SELECT jpeg FROM a3_photos WHERE device=? AND id=? AND jpeg IS NOT NULL').get(device,uint(id,1))
    return row ? Buffer.from(row.jpeg) : null
  }
}

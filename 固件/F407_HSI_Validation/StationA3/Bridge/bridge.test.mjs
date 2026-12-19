import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32 } from 'node:zlib'
import jpeg from 'jpeg-js'
import { A3Bridge } from './bridge.mjs'
import { open, seal, encodeDown, configBytes } from './codec.mjs'

const key=Buffer.from(Array.from({length:32}, (_,i)=>i))
const id='ws_dev_demo', other='ws_dev_demo2'
const salt=key.subarray(0,16), second=key.subarray(16)
const start=1797260000
const cfg={version:1,sample_s:30,upload_min:20,dark_s:120,brightness:90,minute:[480,960]}
function state ({utc=start,config=cfg,request=0,code=0,boot=123,volts=12345}={}) {
  const b=Buffer.alloc(47)
  b[0]=83
  b.writeUInt32LE(utc,1)
  b.writeUInt32LE(boot,5)
  configBytes(config).copy(b,9)
  b.writeUInt32LE(request,29)
  b[33]=code
  b.writeUInt32LE(123,34)
  b[38]=4
  b.writeUInt32LE(456,39)
  b.writeUInt16LE(volts,43)
  b.writeInt16LE(-321,45)
  return b
}
function shot (file,off,photo=1,crc=crc32(file)) {
  const h=Buffer.alloc(26)
  h[0]=74
  h.writeUInt32LE(photo,1)
  h.writeUInt32LE(51+photo,5)
  h[9]=3
  h.writeUInt32LE(start,10)
  h.writeUInt32LE(file.length,14)
  h.writeUInt32LE(crc,18)
  h.writeUInt32LE(off,22)
  return Buffer.concat([h,file.subarray(off,off+168)])
}
function server (t) {
  const dir=mkdtempSync(join(tmpdir(),'a3-test-'))
  let db,svc,seq=0,seconds=start
  function reopen () {
    if (db) db.close()
    db=new DatabaseSync(join(dir,'fixture.db'))
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL')
    svc=new A3Bridge({db,keyFor:station=>station===id?key:null,now:()=>seconds*1000})
  }
  reopen()
  t.after(()=>{db.close();rmSync(dir,{force:true,recursive:true})})
  return {
    get svc () { return svc }, get db () {return db},
    reopen,
    jump (n) {seconds+=n},
    tx (plain,s=salt) {
      const reply=svc.receive(id,seal(id,key,s,++seq,plain,true))
      return open(id,key,reply,s)
    }
  }
}

test('A3 codec: fixed vector, size and direction binding, canonical config',()=>{
  const wire=seal(id,key,salt,1,encodeDown({op:'C',expiry:start,config:cfg}))
  assert.equal(wire,'A3.AQAAAOOZXcFd6nlcvO357lx6tJhphM5-6SE2fLbVbPZI-740J4ehmKNoZvmb')
  assert.equal(wire.length,63)
  assert.throws(()=>open(id,key,wire,second),/auth/)
  assert.throws(()=>open(other,key,wire,salt),/auth/)
  assert.throws(()=>open(id,key,wire),/auth/)
  assert.throws(()=>open(id,key,wire+'=',salt))
  assert.throws(()=>configBytes({...cfg,minute:[960,480]}))
  assert.throws(()=>configBytes({...cfg,minute:[0,0]}))
  assert.throws(()=>configBytes({...cfg,sample_s:9}))
  assert.throws(()=>encodeDown({op:'L',expiry:0}))
  assert.throws(()=>seal(id,key,salt,0,state(),true))
  assert.throws(()=>seal(id,key,salt,0x100000000,state(),true))
})

test('status, idempotent concurrent control, crash recovery, acceptance and completion',t=>{
  const x=server(t)
  const cmd={request:'change_01',op:'C',expiry:start+120,config:{...cfg,minute:[0,120,480,960]}}
  assert.throws(()=>x.svc.issue(id,cmd),/handshake/)
  const up=seal(id,key,salt,1,state(),true)
  const res=x.svc.receive(id,up)
  assert.equal(open(id,key,res,salt).plain.toString('hex'),'4b0000000001000000')
  assert.equal(x.svc.receive(id,up),res)
  const st=x.svc.status(id)
  assert.deepEqual(st.board,{mV:12345,mA:-321})
  assert.deepEqual(st.config,cfg)
  assert.equal(st.gpsTask,456)
  assert.equal(st.captured,4)
  assert.throws(()=>x.svc.issue(id,{...cmd,config:{...cfg,version:2}}),/version/)
  const sent=x.svc.issue(id,cmd)
  assert.equal(sent.seq,2)
  assert.equal(open(id,key,sent.frame,salt).plain.toString('hex'),encodeDown(cmd).toString('hex'))
  x.reopen()
  assert.deepEqual(x.svc.issue(id,cmd),sent)
  assert.throws(()=>x.svc.issue(id,{...cmd,op:'4'}),/conflict/)
  assert.throws(()=>x.svc.issue(id,{...cmd,request:'change_02'}),/busy/)
  assert.equal(x.svc.receive(id,up),sent.frame)
  assert.equal(x.svc.receive(id,seal(id,key,salt,2,state(),true)),sent.frame)
  const reply=x.svc.receive(id,seal(id,key,salt,3,state({request:2,code:1}),true))
  assert.equal(open(id,key,reply,salt).seq,3)
  assert.equal(x.svc.issue(id,cmd).frame,null)
  assert.equal(x.svc.request(id,cmd.request).state,'accepted')
  x.svc.receive(id,seal(id,key,salt,4,state({request:2,code:2,config:{...cfg,version:2}}),true))
  assert.equal(x.svc.request(id,cmd.request).state,'done')
  x.reopen()
  assert.equal(x.svc.status(id).config.version,2)
  assert.equal(x.svc.issue(id,{op:'4',request:'shoot4',expiry:start+90}).seq,5)
})

test('session replay rejection, mutable payloads, station isolation, expiry and interrupted tasks',t=>{
  const x=server(t)
  const req={request:'locate',op:'L',expiry:start+5}
  const frame=seal(id,key,salt,1,state({utc:0,volts:0}),true)
  assert.throws(()=>x.svc.receive(other,frame),/key/)
  assert.throws(()=>x.svc.receive(id,seal(other,key,salt,1,state(),true)),/auth/)
  x.svc.receive(id,frame)
  assert.equal(x.svc.status(id).board,null)
  assert.throws(()=>x.svc.issue(id,req),/clock/)
  assert.throws(()=>x.svc.receive(id,seal(id,key,salt,1,state(),true)),/nonce/)
  x.svc.receive(id,seal(id,key,salt,2,state(),true))
  assert.throws(()=>x.svc.receive(id,frame),/replay/)
  const a=x.svc.issue(id,req)
  assert.ok(a.frame)
  x.jump(6)
  assert.equal(x.svc.issue(id,req).state,'expired')
  assert.equal(x.svc.issue(id,req).frame,null)
  x.svc.issue(id,{request:'photo',op:'1',expiry:start+120})
  x.svc.receive(id,seal(id,key,second,1,state({boot:124}),true))
  assert.equal(x.svc.request(id,'photo').state,'interrupted')
  x.reopen()
  assert.throws(()=>x.svc.receive(id,seal(id,key,salt,3,state(),true)),/replay/)
  assert.equal(x.svc.status(id).boot,124)
  x.db.exec('UPDATE a3_sessions SET dn_seq=4294967295 WHERE active=1')
  assert.throws(()=>x.svc.issue(id,{request:'photo2',op:'1',expiry:start+120}),/range/)
  assert.equal(x.svc.request(id,'photo2'),null)
})

test('JPEG: hole, duplicate, restart, changed salt, conflicting data, CRC failure, list and exact gallery bytes',t=>{
  const x=server(t)
  const frame=jpeg.encode({width:1280,height:960,data:Buffer.alloc(1280*960*4,180)},75).data
  const photo=(off,s)=>x.tx(shot(frame,off),s).plain.readUInt32LE(13)
  assert.throws(()=>photo(0),/handshake/)
  x.tx(state())
  assert.equal(photo(168),0)
  assert.equal(photo(0),168)
  assert.equal(photo(168),336)
  assert.equal(photo(0),336)
  const mismatch=shot(frame,0)
  mismatch[26]^=1
  assert.throws(()=>x.tx(mismatch),/conflict/)
  assert.throws(()=>x.tx(shot(frame,168,1,7)),/conflict/)
  assert.equal(x.svc.photo(id,1),null)
  assert.deepEqual(x.svc.list(id),[])
  x.reopen()
  x.tx(state({boot:124}),second)
  assert.equal(photo(0,second),336)
  const last=Math.floor((frame.length-1)/168)*168
  for (let off=336;off<last;off+=168) assert.equal(photo(off,second),off+168)
  const bad=shot(frame,last)
  bad[26]^=1
  assert.throws(()=>x.tx(bad,second),/crc/)
  assert.equal(x.svc.photo(id,1),null)
  assert.equal(photo(last,second),frame.length)
  x.reopen()
  assert.equal(photo(0,second),frame.length)
  assert.deepEqual(x.svc.photo(id,1),frame)
  assert.equal(x.svc.photo(other,1),null)
  assert.deepEqual(x.svc.list(other),[])
  assert.equal(x.svc.list(id)[0].bytes,frame.length)
  assert.equal(x.db.prepare('SELECT count(*) AS n FROM a3_chunks').get().n,0)
})

test('invalid JPEG and wrong dimensions are never acknowledged complete; rollback leaves no gallery item',t=>{
  const x=server(t)
  x.tx(state())
  const fake=Buffer.alloc(120)
  fake.writeUInt16BE(0xffd8)
  fake.writeUInt16BE(0xffd9,118)
  assert.throws(()=>x.tx(shot(fake,0)),/jpeg/)
  const tiny=jpeg.encode({width:16,height:16,data:Buffer.alloc(16*16*4,230)},70).data
  assert.throws(()=>{for (let off=0;off<tiny.length;off+=168) x.tx(shot(tiny,off))},/resolution/)
  assert.deepEqual(x.svc.list(id),[])
})

// R2 device process against the cloud team's actual local candidate modules.
// Use only temporary storage and generated pixels. Control frames travel over
// a local pipe; the binary photo body travels over the HTTP loopback adapter.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { createRequire } from 'node:module'
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32 } from 'node:zlib'
import { Store } from '../../../../云端服务器/ws-monitor/lib/store.js'
import { open } from '../Bridge/codec.mjs'
import { ActionControl } from '../../../../云端服务器/ws-monitor/lib/action-control.js'
import { PhotoStore } from '../../../../云端服务器/ws-monitor/lib/photo-store.js'
import { startPhotoLab } from '../../../../云端服务器/ws-monitor/lib/photo-lab.js'

const jpeg = createRequire(new URL('../Bridge/package.json', import.meta.url))('jpeg-js')
const device = 'ws_dev_demo', key = Buffer.from(Array.from({length:32}, (_,i)=>i))
const sha = buf => createHash('sha256').update(buf).digest('hex')
const dir = mkdtempSync(join(tmpdir(),'a3-media-peer-'))
const vectors = new URL('../../../../验证记录/云端_R2_隔离联调_20261216/vectors/', import.meta.url)
const publicPhoto = JSON.parse(readFileSync(new URL('photos.json',vectors),'utf8'))
const reference = readFileSync(new URL('photo-91.jpg',vectors))
const referenceThumb = readFileSync(new URL('photo-91.thumb.jpg',vectors))
assert.equal(sha(reference),publicPhoto.meta.sha256)
assert.equal(reference.length,110204)
assert.equal(publicPhoto.chunks.length,110)
function picture (slot) {
  if (!slot) return reference
  const data = Buffer.alloc(1280*960*4,255)
  for (let y=0; y<960; ++y) for (let x=0; x<1280; ++x) {
    const i=(y*1280+x)*4
    data[i]=30+slot*55; data[i+1]=x>>3; data[i+2]=y>>2
  }
  const b = Buffer.from(jpeg.encode({width:1280,height:960,data},75).data)
  assert(b.length<=110528)
  return b
}
const originals = [0,1,2,3].map(picture)
const paths = originals.map((data,i)=>{
  const p=join(dir,`generated-${i}.jpg`);writeFileSync(p,data,{flag:'wx'});return p
})
const child=spawn(process.argv[2],paths,{stdio:['pipe','pipe','inherit']})
const ended=once(child,'exit')
const lines=createInterface({input:child.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]()
async function call (cmd) {
  child.stdin.write(cmd+'\n'); const line=await lines.next()
  assert(!line.done,`C fixture stopped at ${cmd[0]}`);return line.value
}
async function act (cmd) { assert.equal(await call(cmd),'OK') }
const query=async()=> (await call('Q')).split(' ').slice(0,3).map(Number)
const serverTime=1797341476000
let store, control, photos, lab, owner, clock=serverTime
async function launch () {
  store=new Store(join(dir,'test.sqlite'))
  store.db.exec('PRAGMA synchronous=FULL')
  control=new ActionControl(store.db,{keyFor:name=>name===device?key:null,now:()=>clock})
  photos=new PhotoStore(store.db,join(dir,'album'))
  lab=await startPhotoLab(photos,[device]);assert.equal(new URL(lab.url).hostname,'127.0.0.1')
}
async function shutdown () {
  if(lab) await lab.close()
  lab=null;store?.close();store=null
}
async function report (drop=false) {
  const frame=await call('N701');assert.equal(frame.length,185)
  const answer=control.receive(device,frame,owner)
  if(!drop && answer) await act('I'+answer)
  return answer
}
async function connect (command) {
  if(command) await act(command)
  owner={};control.connect(device,owner)
  assert.equal((await report()).length,59)
  assert.equal((await report()).length,47)
  assert(control.state(device).handshake_verified && !control.state(device).action_ready)
  if(control.pending(device)?.state==='unknown') {
    assert(!control.proof(device))
    const q=control.next(device), salt=Buffer.from(control.session(device).salt,'hex')
    assert.equal(q?.length,37);assert.equal(open(device,key,q,salt).plain.readUInt32LE(1),control.pending(device).command_id)
    await act('I'+q);await report();assert.equal(control.pending(device).state,'unknown')
    assert(!control.state(device).action_ready)
  } else if(!control.pending(device)) {
    const probe=control.next(device);assert.equal(probe?.length,37)
    await act('I'+probe);await report();assert(control.state(device).action_ready)
  }
}
async function release () {
  clock+=1100
  const q=control.next(device);assert(q && q.length===37)
  await act('I'+q);await report();assert.equal(control.pending(device),null)
}
async function issue (body) {
  const task=control.issue(device,body,'operator')
  const frame=control.next(device);assert.equal(frame.length,body.op==='C'?63:42)
  await act('I'+frame);await act('I'+frame)
  await report();return task
}
async function next (ms=1) {
  for(let n=0;n<130;n++) {
    const line=await call('D'+(n?1:ms))
    if(line.startsWith('0 ')) continue
    assert(!line.startsWith('-'),line)
    const [op,ticket,station,upload,epoch,id,group,slot,utc,bytes,crc,digest,chunk,off,len,source,planned,command,part,body]=line.split(' ')
    assert.equal(station,device);assert.match(epoch,/^[a-f0-9]{32}$/);assert.equal(+chunk,1008)
    const data=body?Buffer.from(body,'hex'):null
    if(data) {assert.equal(data.length,+len);assert.equal(sha(data),part)}
    return {op:+op,ticket,upload,epoch,id:+id,group:+group,slot:+slot,utc:+utc,bytes:+bytes,crc,digest,off:+off,len:+len,source,planned:+planned,command:+command,part,data}
  }
  assert.fail('No eligible request: '+await call('Q'))
}
async function http (req,meta,error) {
  const headers={authorization:'Bearer '+lab.tokens.get(device)}
  const action=['','init','chunk','status','complete'][req.op]
  let body
  if(req.op===1) {headers['content-type']='application/json';body=JSON.stringify(meta)}
  else assert.match(req.upload,/^[0-9a-f]{32}$/)
  if(req.op===2) {
    headers['content-type']='application/octet-stream';headers['x-offset']=String(req.off)
    headers['x-chunk-sha256']=req.part;body=req.data
  }
  const url=lab.url+'/'+(req.op===1?'':req.upload+'/')+action
  const res=await fetch(url,{method:req.op===3?'GET':'POST',headers,body,redirect:'error',signal:AbortSignal.timeout(15000)})
  const result=await res.json()
  if(error) {
    assert.deepEqual([res.status,result.code],error)
    assert.equal(result.v,1)
    return `G${req.ticket} ${res.status} ${result.code}`
  }
  assert(res.ok,`${action} ${res.status} ${result.code}`)
  assert.equal(result.v,1);assert.equal(result.device_id,device)
  return result
}
async function reply (ticket,r,expected=0) {
  const fields=[ticket]
  if(r) {
    const state=['','uploading','received','verifying','complete'].indexOf(r.state)
    assert(state>0);fields.push(state,r.upload_id,r.next_offset,r.chunk_bytes,r.bytes)
    if(state===4) fields.push(r.device_id,r.media_epoch,r.photo_id,r.group,r.slot,r.crc32,r.sha256)
    assert(!fields.includes(undefined))
  }
  assert.equal(await call('A'+fields.join(' ')),String(expected))
}
// A2Upload_Poll supplies both channels. Each turn delivers at most one
// control frame and one S1 receipt. S1 packets go through Store.record.
async function mixed (first) {
  const reconnect=first===1, cursor=(await query())[0]
  if(reconnect) { owner={};control.connect(device,owner) }
  else {
    const order=control.issue(device,{op:'1',request:'lost-in-flight'},'operator')
    assert.equal(control.next(device).length,42) // drop the one business delivery
    assert.equal(order.command_id,control.pending(device).command_id)
    clock+=10000
    const q=control.next(device),salt=Buffer.from(control.session(device).salt,'hex')
    assert.equal(q.length,37);assert.equal(open(device,key,q,salt).plain.readUInt32LE(1),order.command_id)
    await act('I'+q);await report();assert.equal(control.pending(device).state,'unknown')
  }
  await act('S'+first)
  let batch, previous=-700, delayed, sentAt, probes=0, held=0, queries=0, partial=false, drained=false
  const slots=[]
  for(let t=0;t<=30000;t+=100) {
    clock+=100
    const [pending,payload]=(await call('n100')).split(' ')
    if(pending==='1') {
      if(!reconnect) assert.equal(control.pending(device).state,'unknown')
      // A session reset cancels the upload. In the other batch an enabled
      // uploader must yield despite already having a verified next block.
      assert.equal(await call('D0'),reconnect?'0 OFF':'0 READY');++held
    }
    if(payload!=='-') {
      assert(t-previous>=700);previous=t
      if(payload.startsWith('A3.')) {
        const m=open(device,key,payload)
        if(reconnect && m.plain.readUInt32LE(50)===0xffffffff) {
          delayed??=payload
        } else {
          const answer=control.receive(device,payload,owner);assert(answer)
          await act('i'+answer)
          if(!reconnect && queries && pending==='0') {assert.equal(m.plain[55],12);assert.equal(await call('n100'),'0 -');drained=true;break}
          continue
        }
      } else {
        const m=JSON.parse(payload)
        if(m.batch) {batch??=m.batch;assert.equal(m.batch,batch)}
        if(!m.type) {
          assert.equal(m.seq,first+m.slot);slots.push(m.slot)
          if(m.slot===2 && slots.length===3) continue
        }
        const result=store.record({receivedAt:clock,direction:'up',deviceId:device,clientId:'ws_air_demo',
          topic:'ws/test/demo/up',qos:1,dup:false,payload})
        if(m.type) {
          assert(result.receipt);await act('a'+result.receipt)
          if(result.receipt.endsWith(':5:5:000000003b')) partial=true
        } else assert.equal(result,'reading')
      }
    }
    const frame=control.next(device)
    if(frame) {
      const b=open(device,key,frame,Buffer.from(control.session(device).salt,'hex')).plain
      assert.equal(b[0],81)
      if(reconnect) {
        assert.equal(b.readUInt32LE(1),0xffffffff-probes++)
        if(probes===1) sentAt=clock
        else {
          assert.equal(clock-sentAt,10000);assert(delayed)
          const k=control.receive(device,delayed,owner);assert(k && !control.state(device).action_ready)
          // The old proof's K came after the replacement Q. Lose that K.
        }
      } else {assert.equal(b.readUInt32LE(1),control.pending(device).command_id);++queries}
      await act('i'+frame)
    }
    if(pending==='0' && reconnect && control.state(device)?.action_ready) {
      drained=true;break
    }
  }
  assert(drained && partial && held>0);assert.deepEqual(slots,[0,1,2,3,4,5,2])
  const saved=store.soilBatch(device,batch)
  assert.deepEqual([saved.saved,saved.valid,saved.bitmap,saved.unset,saved.conflict],[6,6,'000000003f',1,false])
  const rows=store.db.prepare('SELECT seq,sampled_at FROM soil_history WHERE batch=? ORDER BY slot').all(batch)
  assert.deepEqual(rows.map(r=>[r.seq,r.sampled_at]),Array.from({length:6},(_,i)=>[first+i,i?serverTime/1000-60+i*10:null]))
  assert.match(await call('n100'),/^0 -$/);assert.equal((await query())[0],cursor)
  if(reconnect) {assert.equal(probes,2);assert(control.state(device).action_ready)}
  else {assert.equal(queries,1);assert.equal(control.pending(device).state,'unknown');assert.deepEqual(await query(),[0,4,0])}
  const mediaState=reconnect?'OFF after link reset':'READY yielding to S1'
  console.log(`PASS mixed ${reconnect?'reconnect + delayed proof':'UNKNOWN held'}: seq ${first}-${first+5}, 3b -> 3f, only slot 2 repaired, unset preserved, >=700 ms, cursor ${cursor}, ${held} polls ${mediaState}`)
}
try {
  await launch();await connect()
  const first=control.state(device)
  assert.equal(first.config.version,1);assert.equal(first.caps,15)
  assert.equal(await call('D1'),'0 OFF')
  assert.match(await call('E1'),/^1 IDLE/)
  const cfg={request:'local-interop',op:'C',base_version:1,config:{sample_s:10,upload_min:1,minute:[0,480,960]}}
  const applied=await issue(cfg)
  assert.equal(control.get(device,cfg.request).applied_version,2)
  assert.equal(control.issue(device,cfg,'operator').command_id,applied.command_id)
  await release();assert.equal(control.state(device).config.sample_s,10)
  control.issue(device,{...cfg,request:'stale',base_version:2},'operator')
  await act('L55');await report()
  assert.equal(control.get(device,'stale').state,'version_conflict')
  assert.equal(control.state(device).config.brightness,55)
  console.log('PASS ActionControl B/K/Q, C 63 B, one application, terminal release, offline edit conflict')
  const four=await issue({request:'four',op:'4'})
  const group=control.get(device,'four').task_id
  assert(group); assert.equal(control.get(device,'four').state,'accepted')
  assert.match(await call('D1'),/^0 /)
  for(let j=0;j<28;j++) {
    await act('P100')
    if((await query())[1]===2) break
  }
  await act('P220');await report()
  assert.equal(control.get(device,'four').saved_mask,3)
  await connect('M0');assert.equal(control.get(device,'four').task_id,group)
  assert(!control.proof(device));clock+=10000
  const progress=control.next(device)
  assert.equal(open(device,key,progress,Buffer.from(control.session(device).salt,'hex')).plain.readUInt32LE(1),four.command_id)
  await act('I'+progress);await report();assert.equal(control.pending(device).saved_mask,3)
  await act('P2500');await report(true)
  assert.equal(control.get(device,'four').saved_mask,15)
  assert(control.get(device,'four').awaiting_confirmation)
  await connect('M0');assert(!control.proof(device));await release()
  const probe=control.next(device);assert.equal(probe.length,37);await act('I'+probe);await report()
  assert(control.state(device).action_ready)
  assert.equal(control.get(device,'four').state,'done');assert.deepEqual(await query(),[0,4,0]);await act('V')
  console.log('PASS cloud order -> simulated DMA -> TF: 2/4 reboot, 4/4 lost K, one group, four distinct JPEGs')
  assert.match(await call('E0'),/^1 IDLE/)
  await act('B0');assert.match(await call('D1'),/^0 /);await act('B1')

  let epoch
  for(let i=0;i<4;i++) {
    // Establish an existing verified segment before the failed append.
    if (i===3) { await act('L60');await report() }
    let req=await next();assert.equal(req.op,1);assert.equal(req.id,i+1);assert.equal(req.slot,i);assert.equal(req.group,group)
    epoch??=req.epoch;assert.equal(req.epoch,epoch);assert.notEqual(epoch,first.state_epoch)
    const original=originals[i];assert.equal(req.digest,sha(original));assert.equal(req.bytes,original.length)
    assert.equal(req.crc,crc32(original).toString(16).padStart(8,'0'))
    assert.equal(req.source,'remote');assert.equal(req.command,four.command_id);assert.equal(req.planned,4)
    const meta={v:1,device_id:device,media_epoch:req.epoch,photo_id:req.id,group:req.group,slot:req.slot,group_count:req.planned||null,
      captured_at:req.utc,time_valid:!!req.utc,width:1280,height:960,bytes:req.bytes,crc32:req.crc,
      sha256:req.digest,source:req.source,command_id:req.command||null,chunk_bytes:1008}
    let result=await http(req,meta);const upload=result.upload_id;await reply(req.ticket,result)
    if(i===0) {
      req=await next();assert.equal(req.off,0)
      // Drop the outgoing body entirely, then query the durable prefix.
      await reply(req.ticket,null);req=await next(1200);assert.equal(req.op,3)
      result=await http(req);assert.equal(result.next_offset,0);await reply(req.ticket,result)
      req=await next();assert.equal(req.off,0)
      const missing=await http({...req,upload:'0'.repeat(32)},null,[404,'upload_not_found'])
      assert.equal(await call(missing),'-1')
      req=await next(1200);assert.equal(req.op,1);assert.equal(req.digest,meta.sha256)
      result=await http(req,meta);assert.equal(result.upload_id,upload);await reply(req.ticket,result)
      req=await next();assert.equal(req.off,0)
      const gap=await http({...req,off:1008},null,[409,'offset_mismatch'])
      assert.equal(await call(gap),'0');req=await next(1200);assert.equal(req.op,3)
      result=await http(req);assert.equal(result.next_offset,0);await reply(req.ticket,result)
      console.log('PASS dropped body before first byte, HTTP 404 -> same init, HTTP 409 offset mismatch -> status, no jump')
    }
    let offset=0,blocks=0
    while(offset<original.length) {
      req=await next();assert.equal(req.op,2);assert.equal(req.upload,upload);assert.equal(req.off,offset)
      assert(req.data.equals(original.subarray(offset,offset+req.len)))
      if(i===0) assert.deepEqual({offset:req.off,length:req.len,chunk_sha256:req.part},publicPhoto.chunks[blocks])
      result=await http(req);offset+=req.len;++blocks
      assert.equal(result.next_offset,offset)
      if(i===0 && blocks===1) {
        assert.deepEqual(await http(req),result)
        const altered=Buffer.from(req.data);altered[0]^=1
        const conflict=await http({...req,data:altered,part:sha(altered)},null,[409,'chunk_conflict'])
        assert.equal(await call(conflict),'-1');assert.equal(await call('D60000'),'-1 CONFLICT')
        assert.equal((await query())[0],0);await act('V')
        // Explicit operator re-open after verifying the unmodified source.
        assert.match(await call('E0'),/^1 IDLE/);req=await next();assert.equal(req.op,1)
        result=await http(req,meta);assert.equal(result.next_offset,offset)
        console.log('PASS actual conflicting duplicate blocked, verified source preserved, manual recovery at 1008')
      }
      if(i===0 && blocks===2) {
        await reply(req.ticket,null);req=await next(1200);assert.equal(req.op,3);result=await http(req)
        assert.equal(result.next_offset,offset)
      }
      if(i===0 && blocks===30) {
        assert.equal(offset,30240);assert.equal(photos.list(device).total,0)
        await reply(req.ticket,null);req=await next(1200);assert.equal(req.op,3)
        result=await http(req);assert.equal(result.next_offset,30240)
        const stale=req.ticket;await shutdown();await launch();await connect('M0')
        assert.equal(await call('D1'),'0 OFF');assert.match(await call('E0'),/^1 IDLE/)
        req=await next();assert.equal(req.op,1);assert.equal(req.epoch,epoch);assert.equal(req.digest,meta.sha256)
        assert.deepEqual([req.source,req.planned,req.command],['remote',4,four.command_id])
        result=await http(req,meta);assert.equal(result.upload_id,upload);assert.equal(result.next_offset,offset)
        await reply(stale,result);assert.equal((await query())[0],0)
      }
      await reply(req.ticket,result)
      if(i===0 && blocks===4) {
        await mixed(7)
        assert.throws(()=>control.issue(device,{op:'4',request:'while-unknown'},'operator'),{code:'DEVICE_BUSY'})
      }
      if(i===0 && blocks===3) {
        const stale=await next();assert.equal(stale.off,3024)
        await mixed(1);await reply(stale.ticket,null)
        assert.equal(await call('D1'),'0 OFF');assert.match(await call('E0'),/^1 IDLE/)
        req=await next();assert.equal(req.op,1);result=await http(req,meta)
        assert.equal(result.upload_id,upload);assert.equal(result.next_offset,offset);await reply(req.ticket,result)
        console.log('PASS media re-init at 3024 after S1 and reconnect, old ticket ignored')
      }
    }
    assert.equal(result.state,'received');assert.equal(photos.list(device).total,i);assert.equal((await query())[0],i)
    const tail=req
    if(!i) {
      assert.equal(blocks,110);assert.equal(req.len,332)
      assert.equal((await http(tail)).state,'received')
    }
    req=await next();assert.equal(req.op,4);result=await http(req);assert.equal(result.state,'complete')
    if(i===0) {
      assert.equal((await http(tail)).state,'received');assert.equal((await query())[0],0)
      console.log('PASS block 30 response loss -> status 30240, tail replay before and after completion stays received')
      await reply(req.ticket,null);req=await next(1200);assert.equal(req.op,3);result=await http(req)
      await reply(req.ticket,{...result,media_epoch:'aa'.repeat(16)},-1);assert.equal((await query())[0],0)
      req=await next(2200);assert.equal(req.op,3);result=await http(req)
      await act('B0');await reply(req.ticket,result,2);assert.equal((await query())[0],0);await act('B1')
    }
    if(i===1) {
      await act('X');await reply(req.ticket,result,-1);assert.equal((await query())[0],i)
      assert.equal(await call('D1'),'0 MEDIA MISMATCH');await act('Z')
      assert.match(await call('E0'),/^1 IDLE/)
      req=await next();assert.equal(req.op,1);result=await http(req,meta)
      assert.equal(result.state,'complete');assert.equal(result.upload_id,upload)
      console.log('PASS lost media marker during final reply: cursor unchanged, verified re-init adopts existing completion')
    }
    if(i===2) {
      assert.equal(photos.list(device).total,3)
      await act('F');await reply(req.ticket,result,-1)
      assert.equal(await call('U'),'0 2 0');await act('V')
      await connect('M0');assert.match(await call('E0'),/^1 IDLE/)
      const recovered=(await query())[0];assert([2,3].includes(recovered))
      if(recovered===2) {
        req=await next();assert.equal(req.op,1);assert.equal(req.id,3)
        result=await http(req,meta);assert.equal(result.state,'complete');assert.equal(result.upload_id,upload)
        await reply(req.ticket,result,1)
      }
      console.log(`PASS cursor sync failure: cloud 3, RAM 2/write locked, remounted ${recovered}, stable photo count 3`)
    } else if (i===3) {
      await act('J1');await reply(req.ticket,result,-1);assert.equal(await call('U'),'0 3 0')
      await act('J0');await connect('M0');assert.match(await call('E0'),/^1 IDLE/)
      assert.equal((await query())[0],3);req=await next();assert.equal(req.op,1);assert.equal(req.id,4)
      result=await http(req,meta);assert.equal(result.state,'complete');assert.equal(result.upload_id,upload)
      await reply(req.ticket,result,1);assert.equal(photos.list(device).total,4)
      console.log('PASS blocked state write: remount cursor 3 -> same INIT retrieves complete -> 4, no duplicate')
    } else await reply(req.ticket,result,1)
    await reply(req.ticket,result)
    assert.equal((await query())[0],i+1);assert(photos.read(device,upload).equals(original))
    const thumb=jpeg.decode(photos.read(device,upload,true));assert.equal(thumb.width,320);assert.equal(thumb.height,240)
    if(!i) {
      assert(photos.read(device,upload,true).equals(referenceThumb))
      console.log('PASS public JPEG, all 110 C chunk digests, reference thumbnail bytes and device-sourced remote metadata')
    } else assert.notEqual(thumb.data[0],thumb.data[1])
    if(control.state(device).uploaded_id!==i+1) await report()
    assert.equal(control.state(device).uploaded_id,i+1)
    console.log(`PASS photo ${i+1}: ${offset} B, ${blocks} chunks, exact original and 320x240 colour thumbnail`)
  }
  assert.equal(control.pending(device).state,'unknown');assert.equal(control.state(device).action_ready,false)
  assert.equal(control.one("SELECT count(*) n FROM r2_audit WHERE request='lost-in-flight' AND event='sent'").n,1)
  assert.equal(store.db.prepare('SELECT count(*) n FROM soil_history').get().n,12)
  console.log('PASS UNKNOWN held across SQLite reopen and device remounts, one lost action, 12 S1 rows, media cursor 4')
  assert.equal(photos.list(device,{group,media_epoch:epoch}).total,4);assert.equal(photos.progress(device).length,0)
  await connect('M0');assert.match(await call('E0'),/^1 IDLE/);assert.equal(await call('D1'),'0 IDLE')
  assert.deepEqual(await query(),[4,4,0]);await act('V')
  console.log('PASS HTTP loopback, SQLite reopen at 30240, duplicate, lost chunk/final, wrong epoch, delayed commit, remount and unchanged TF originals')
  // Verify provenance comes from the C queue for both non-remote origins.
  await act('C');await act('P1300');await connect('M0');assert.match(await call('E0'),/^1 IDLE/)
  const local=await next();assert.deepEqual([local.id,local.source,local.planned,local.command],[5,'local',1,0])
  const lm={v:1,device_id:device,media_epoch:local.epoch,photo_id:local.id,group:local.group,slot:local.slot,
    group_count:local.planned,captured_at:local.utc,time_valid:true,width:1280,height:960,bytes:local.bytes,
    crc32:local.crc,sha256:local.digest,source:local.source,command_id:null,chunk_bytes:1008}
  await reply(local.ticket,await http(local,lm))
  for(let n=0;n<112;n++) {
    const chunk=await next();const result=await http(chunk)
    if(chunk.op===4) {await reply(chunk.ticket,result,1);break}
    assert.equal(chunk.op,2);await reply(chunk.ticket,result)
  }
  assert.equal((await query())[0],5);await act('T');await act('P4500')
  assert.deepEqual(await query(),[5,9,0]);await connect('M0');assert.match(await call('E0'),/^1 IDLE/)
  const scheduled=await next();assert.deepEqual([scheduled.id,scheduled.source,scheduled.planned,scheduled.command],[6,'scheduled',4,0])
  assert.notEqual(local.group,scheduled.group)
  console.log('PASS device-sourced local/1 and scheduled/4 metadata with null command after remount')
  const sm={...lm,source:scheduled.source,group:scheduled.group,group_count:scheduled.planned,photo_id:scheduled.id,
    slot:scheduled.slot,captured_at:scheduled.utc,crc32:scheduled.crc,sha256:scheduled.digest,bytes:scheduled.bytes}
  const sr=await http(scheduled,sm);assert.equal(sr.state,'uploading')
  const bad=[{source:'remote'},{source:'remote',command_id:0},{source:'remote',command_id:4,group_count:null},
    {source:'local',command_id:1},{source:'local',group_count:null},{command_id:1},{group_count:null},
    {source:'unknown'},{source:'unknown',command_id:1,group_count:null},{group_count:1,slot:1},{slot:4},{group_count:2}]
  for(const change of bad) await http(scheduled,{...sm,...change},[400,'invalid_meta'])
  const sibling={...sm,photo_id:7,slot:1}
  for(const change of [{source:'local'},{source:'remote',command_id:4},{source:'unknown',group_count:null}])
    await http(scheduled,{...sibling,...change},[409,'identity_conflict'])
  await http(scheduled,{...sibling,group,source:'remote',command_id:four.command_id+1,slot:0},[409,'identity_conflict'])
  await http(scheduled,{...sibling,group:local.group,source:'local'},[409,'identity_conflict'])
  assert.equal((await http(scheduled,sm)).upload_id,sr.upload_id)
  // A source-less W3P1 has no reliable command or planned count. An already
  // known group cannot silently lose that metadata, even for the first slot.
  await act('h'+scheduled.group);assert.match(await call('E0'),/^1 IDLE/)
  const legacy=await next();assert.deepEqual([legacy.source,legacy.command,legacy.planned],['unknown',0,0])
  const old={...sm,source:legacy.source,command_id:null,group_count:null}
  await http(legacy,old,[409,'identity_conflict'])
  const other={...old,media_epoch:'ab'.repeat(16)};assert.notEqual(other.media_epoch,epoch)
  const separate=await http(legacy,other);assert.notEqual(separate.upload_id,sr.upload_id)
  assert.equal((await http(legacy,other)).upload_id,separate.upload_id)
  const historic=await http(legacy,{...other,photo_id:9,slot:3,captured_at:0,time_valid:false})
  assert.notEqual(historic.upload_id,separate.upload_id)
  const remote={...sm,media_epoch:'cd'.repeat(16),source:'remote',command_id:four.command_id}
  await http(legacy,remote)
  await http(legacy,{...remote,photo_id:7,slot:1,command_id:four.command_id+1},[409,'identity_conflict'])
  await act('x'+scheduled.group);assert.match(await call('E0'),/^1 IDLE/)
  let last
  for(let i=0;i<130;i++) {last=await call('D1');if(!last.startsWith('0 ')) break}
  assert.equal(last,'-1 RECHECK MEDIA');assert.equal((await query())[0],5)
  console.log('PASS HTTP provenance: 12 invalid_meta, 7 identity_conflict, distinct media epochs, legacy unknown/null/null slot 0 + undated slot 3, malformed GRP stops')
  await act('X');assert.match(await call('E1'),/^0 MEDIA MISMATCH/)
  await act('Y');assert.match(await call('E1'),/^0 MEDIA MISMATCH/)
  await act('H');await act('P100');assert.deepEqual(await query(),[5,9,0])
  console.log('PASS failed group intent sync: GROUP WRITE diagnostic, no new job or shutter')
  await act('M0');await act('J1');await act('K');await act('J0');await act('M0')
  assert.match(await call('U'),/^0 /);assert.equal(await call('N701'),'-');assert.equal(await call('D1'),'0 OFF')
  console.log('PASS ambiguous empty newest segment blocks control and media, no fallback to older watermark')
  await act('M1');assert.match(await call('E0'),/^0 MEDIA MISMATCH/)
  owner={};control.connect(device,owner);await report();assert.equal(await report(),null)
  assert.equal(control.state(device).blocked,'EPOCH_CHANGED');assert.equal(await call('D1'),'0 MEDIA MISMATCH')
  console.log('PASS missing marker, no implicit enrollment, fresh card rejected by ActionControl on changed epoch')
} finally {
  child.stdin.end();const [rc]=await ended
  await shutdown();rmSync(dir,{recursive:true,force:true});assert.equal(rc,0)
}

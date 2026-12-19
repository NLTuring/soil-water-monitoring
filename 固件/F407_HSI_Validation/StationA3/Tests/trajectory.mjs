// An independent replay: authenticate the reference with the old JS codec,
// drive the C firmware with the recorded downlink, compare actual uplinks.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { open, seal } from '../Bridge/codec.mjs'
import { Store } from '../../../../云端服务器/ws-monitor/lib/store.js'
import { ActionControl } from '../../../../云端服务器/ws-monitor/lib/action-control.js'

const vectors = JSON.parse(readFileSync(new URL('../../../../验证记录/云端_R2_隔离联调_20261216/vectors/control.json', import.meta.url), 'utf8'))
const id = 'ws_dev_demo', key = Buffer.from(Array.from({length:32}, (_, i) => i))
assert.equal(vectors.station, id)
assert.equal(vectors.frames.length, 36)
async function device (args, fn) {
  const child = spawn(process.argv[2], args, {stdio:['pipe','pipe','inherit']})
  const ended = once(child,'exit')
  const lines = createInterface({input:child.stdout, crlfDelay:Infinity})[Symbol.asyncIterator]()
  async function call (cmd) {
    child.stdin.write(cmd+'\n')
    const answer = await lines.next()
    assert(!answer.done, `device stopped ${cmd[0]}`)
    return answer.value
  }
  async function act (cmd) { assert.equal(await call(cmd),'OK') }
  try { await fn(call, act) } finally { child.stdin.end(); assert.equal((await ended)[0],0) }
}

await device(['--trace36'], async (call,act) => {
  let ups=0, downs=0, lost=0, mismatches=0
  const seqs = new Map()
  for (const [index,f] of vectors.frames.entries()) {
    const up = f.direction==='up', salt = Buffer.from(f.salt,'hex')
    const scope = `${f.direction}/${f.salt}`
    assert.equal(f.seq,(seqs.get(scope)??0)+1);seqs.set(scope,f.seq)
    const packet=open(id,key,f.wire,up?null:salt)
    assert.equal(f.bytes,f.wire.length);assert.equal(packet.seq,f.seq);assert(packet.salt.equals(salt))
    assert.equal(packet.plain.toString('hex'),f.plain_hex)
    assert.equal(seal(id,key,salt,f.seq,packet.plain,up),f.wire)
    if(f.label==='C(106)') await act('L55')
    if(f.label==='Q(107)') await act('W2')
    if(f.label==='resume-2/4-hello') await act('M0')
    if(f.label==='4/4') await act('W4')
    if(up) {
      ++ups
      const out=await call(f.label==='terminal-reported-again'?'N10000':'N701')
      assert.equal(out.length,185,f.label)
      const actual=open(id,key,out)
      assert(actual.salt.equals(salt));assert.equal(actual.seq,f.seq)
      if(out!==f.wire) {
        ++mismatches
        const delta=[...packet.plain].flatMap((v,i)=>v===actual.plain[i]?[]:[`${i}:${v}->${actual.plain[i]}`])
        console.log('DIFF',index+1,f.label,f.direction,f.seq,delta.join(','))
      }
    } else if(f.label==='K-dropped') ++lost
    else { ++downs;await act('I'+f.wire) }
    console.log(`frame=${index+1} ${f.label} ${f.direction} seq=${f.seq} bytes=${f.bytes}`)
  }
  assert.deepEqual((await call('Q')).split(' ').map(Number),[9,1,0,4,0,1,55])
  assert.equal(mismatches,0,'byte-for-byte device uplink comparison')
  console.log(`PASS 36/36 authenticated vectors, ${ups} identical C uplinks, ${downs} applied downlinks, ${lost} intentionally lost terminal K, V9, exactly four shots`)
})

// Only the candidate scheduler chooses queries and delivery. Decode its output
// independently to assert the order, including exact K before the next call.
for (const scenario of ['four','lost','late-busy','storage','orphan','expired']) await device(['--ready'], async (call,act) => {
  const store=new Store(':memory:')
  let now=vectors.utc*1000, owner={}, salt
  const control=new ActionControl(store.db,{keyFor:station=>station===id?key:null,now:()=>now})
  control.connect(id,owner)
  const state=()=>control.state(id), task=()=>control.get(id,scenario)
  const counts=async()=> (await call('Q')).split(' ').map(Number).slice(3,5)
  const sent=()=>control.one("SELECT count(*) n FROM r2_audit WHERE event='sent'").n
  async function receive (frame,deliver=true) {
    const m=open(id,key,frame);salt=m.salt
    const answer=control.receive(id,frame,owner)
    const b=open(id,key,answer,salt).plain
    if(b[0]===75) assert.deepEqual([b.readUInt32LE(1),b.readUInt32LE(5),b.readUInt32LE(9)],
      [m.seq,m.plain.readUInt32LE(30),m.plain.readUInt32LE(50)])
    else assert.equal(b[0],66)
    if(deliver) await act('I'+answer)
    return {m,answer}
  }
  async function expectQuery (number) {
    const frame=control.next(id);assert.equal(frame?.length,37)
    const b=open(id,key,frame,salt).plain
    assert.deepEqual([b[0],b.readUInt32LE(1)],[81,number]);await act('I'+frame)
  }
  try {
    await receive(await call('N701'))
    const echo=await receive(await call('N701'),scenario!=='four')
    assert(state().handshake_verified && !state().action_ready)
    const order=control.issue(id,{op:'4',request:scenario,ttl_s:scenario==='four'?300:30},'fixture')
    assert.equal(order.command_id,105)
    await expectQuery(0xffffffff);assert(state().probe_pending)
    if(scenario==='four') {
      assert.equal(await call('N701'),'-');assert.equal(control.next(id),null)
      now+=11000
      const renewed=await receive(await call('N10001'));assert.notEqual(renewed.answer,echo.answer)
      await act('I'+echo.answer)
      await expectQuery(0xfffffffe);const delayed=await call('N701')
      now+=10000;await expectQuery(0xfffffffd);await receive(delayed)
      assert.equal(state().action_ready,false);assert.equal(control.next(id),null)
    } else if(scenario==='expired') {
      now+=30000;await expectQuery(0xfffffffe)
      assert.equal(task().state,'expired');assert.equal(control.pending(id),null)
      assert.equal(sent(),0);assert.deepEqual(await counts(),[0,0])
      console.log('PASS queued TTL expired during proof wait, never sent, zero shutters');return
    }
    assert.equal(task().sent_at,null);assert.equal(sent(),0)
    const fresh=await call('N701');await receive(fresh);assert(state().action_ready)
    assert.deepEqual(await counts(),[0,0]);assert.equal(state().last_command_id,104)
    const command=control.next(id);assert.equal(command.length,42)
    const plain=open(id,key,command,salt).plain
    assert.deepEqual([plain[0],plain.readUInt32LE(5)],[52,105]);assert.equal(sent(),1)
    if(scenario==='storage') {
      await act('E');await act('I'+command)
      const failed=await receive(await call('N701'))
      assert.equal(failed.m.plain[55],11);assert.equal(task().state,'storage_error')
      assert(!state().action_ready && task().pending)
      now+=10000;await expectQuery(105);assert.equal(sent(),1)
      assert.deepEqual(await counts(),[0,0]);assert.equal((await call('Q')).split(' ')[5],'0')
      console.log('PASS C state sync failure: STORAGE_ERROR locks writes, Q(105) only, no shutter');return
    }
    if(scenario==='orphan') {
      await act('I'+command);await receive(await call('N701'));await act('W4')
      await act('M0')
      const blank=new Store(':memory:')
      try {
        const other=new ActionControl(blank.db,{keyFor:station=>station===id?key:null,now:()=>now})
        other.connect(id,owner);await act('I'+other.receive(id,await call('N701'),owner))
        assert.equal(other.receive(id,await call('N701'),owner),null)
        assert.equal(other.state(id).blocked,'UNTRACKED_DEVICE_TASK');assert.equal(other.next(id),null)
        assert.deepEqual(await counts(),[4,0])
        console.log('PASS fresh database rejects unowned C terminal after reboot: no K, probe or new action')
      } finally {blank.close()}
      return
    }
    if(scenario!=='four') {
      if(scenario==='late-busy') {
        await act('B0');await act('I'+command);await act('B1')
        const busy=await call('N701');assert.equal(open(id,key,busy).plain[55],4)
        now+=30000;await expectQuery(105);assert.equal(task().state,'unknown')
        await receive(busy);assert.equal(task().state,'unknown')
      } else { now+=10000;await expectQuery(105) }
      const unknown=await receive(await call('N701'));assert.equal(unknown.m.plain[55],12)
      assert.equal(task().state,'unknown');assert(task().pending)
      for(const cmd of ['R','M0']) {
        const previous=owner;owner={};control.connect(id,owner);await act(cmd)
        assert.throws(()=>control.receive(id,fresh,previous),{code:'DISCONNECTED'})
        await receive(await call('N701'));await receive(await call('N701'))
        assert(!state().action_ready && !state().probe_pending);assert.equal(task().state,'unknown')
        await expectQuery(105);await receive(await call('N701'))
        assert.throws(()=>control.issue(id,{op:'1',request:'another'},'fixture'),{code:'DEVICE_BUSY'})
      }
      assert.equal(sent(),1);assert.deepEqual(await counts(),[0,0]);assert.equal(task().state,'unknown')
      console.log(`PASS ${scenario}: UNKNOWN holds through reconnect + reboot, only Q(105), one send, zero shutters`)
      return
    }
    await act('I'+command)
    const accepted=await receive(await call('N701'));assert.equal(accepted.m.plain[5]&16,0)
    assert.equal(task().state,'accepted')
    await act('J');const mixed=await receive(await call('N701'));assert.equal(mixed.m.plain[5]&16,16)
    await act('W4');const complete=await receive(await call('N701'),false)
    assert.equal(complete.m.plain[66],15);assert.deepEqual(await counts(),[4,1]);assert(task().awaiting_confirmation)
    await act('R');await receive(await call('N701'));await receive(await call('N701'))
    assert.throws(()=>control.receive(id,fresh,owner),{code:'STALE_SESSION'})
    now+=799;assert.equal(control.next(id),null);assert(!state().action_ready)
    now++;await expectQuery(0);await receive(await call('N701'));assert.equal(control.pending(id),null)
    await expectQuery(0xffffffff);await receive(await call('N701'));assert(state().action_ready)
    assert.equal(sent(),1);assert.deepEqual(await counts(),[4,1])
    console.log('PASS ActionControl: first K lost, late K, stale proof at 10000 ms, three probes, one #105, 0 -> 4 shutters, remote/local bit4')
    console.log('PASS lost terminal K, salt rotation, 799 ms idle, Q(0) at 800 ms before new proof, no duplicate')
  } finally {store.close()}
})

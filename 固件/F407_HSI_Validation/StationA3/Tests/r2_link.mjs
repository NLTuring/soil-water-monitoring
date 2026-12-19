// Isolated peer: real C adapter <-> existing Bridge, no network or station files.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { A3Bridge } from '../Bridge/bridge.mjs'
import { open, seal, encodeDown, parseUp } from '../Bridge/codec.mjs'

const jpeg = createRequire(new URL('../Bridge/package.json', import.meta.url))('jpeg-js')
const id='ws_dev_demo', start=1797260000
const key=Buffer.from(Array.from({length:32},(_,i)=>i))
const dir=mkdtempSync(join(tmpdir(),'r2-interop-'))
const file=join(dir,'generated.jpg')
const original=jpeg.encode({width:1280,height:960,data:Buffer.alloc(1280*960*4,163)},75).data
writeFileSync(file,original,{flag:'wx'})
const db=new DatabaseSync(':memory:')
const peer = new A3Bridge({db,keyFor:device=>device===id?key:null,now:()=>start*1000})
const child=spawn(process.argv[2],[file],{stdio:['pipe','pipe','inherit']})
const finished=once(child,'exit')
const lines=createInterface({input:child.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]()
async function call (cmd) {
  child.stdin.write(cmd+'\n')
  const line=await lines.next()
  assert(!line.done,`C process stopped at ${cmd[0]}`)
  return line.value
}
async function act (cmd) { assert.equal(await call(cmd),'OK') }
const input=wire=>act('I'+wire)
const query=()=>call('Q')
let salt, lastSeq=0
async function next (kind, step=701) {
  for (let tries=0;tries<180;tries++) {
    const frame=await call('N'+(tries?1:step))
    if (frame==='-') continue
    assert(frame.length<=320)
    const msg=open(id,key,frame)
    if (!msg.salt.equals(salt??Buffer.alloc(0))) { salt=msg.salt; lastSeq=0 }
    assert(msg.seq>lastSeq);lastSeq=msg.seq
    const meta=parseUp(msg.plain)
    assert.equal(meta.op,kind)
    return {frame,meta}
  }
  assert.fail(`no ${kind} frame: ${await query()}`)
}
async function status (ack=true,step=701) {
  const {frame,meta}=await next('S',step)
  const reply=peer.receive(id,frame)
  if (ack) await input(reply)
  return meta
}
const issue=(request,op,config)=>peer.issue(id,{request,op,config,expiry:start+300}).frame
try {
  const initial=await status()
  assert.deepEqual(initial.board,{mV:12100,mA:-12})
  const cfg={...initial.config,sample_s:10,upload_min:1,minute:[0,480,960,1439],dark_s:50,brightness:10}
  const edit=issue('timing','C',cfg)
  assert.equal(edit.length,63)
  await input(edit.slice(0,12)+(edit[12]==='A'?'B':'A')+edit.slice(13))
  assert.match(await query(),/^1 0 0 0 0 /)
  await input(edit);await input(edit)
  const changed=await status()
  assert.equal(changed.code,2)
  assert.deepEqual(changed.config,{...cfg,version:2,brightness:80,dark_s:120})
  assert.equal(peer.request(id,'timing').state,'done')
  assert.match(await query(),/^2 0 0 1 1 /)
  const old=issue('stale','C',changed.config)
  await act('L55');await input(old)
  const conflict=await status()
  assert.equal(conflict.code,5);assert.equal(conflict.config.brightness,55)
  assert.equal(peer.request(id,'stale').state,'version-conflict')
  assert.match(await query(),/CONFLICT/)
  console.log('PASS C/Bridge 63-byte C, authenticated edit once, preserve screen, post-save report and version conflict')

  const expired=issue('expired','4');await act('T'+(start+301));await input(expired)
  assert.equal((await status()).code,6)
  await act('T'+start);await status(true,61000)
  const noClock=issue('no-clock','L');await act('T0');await input(noClock)
  assert.equal((await status()).code,6)
  await act('T'+start);await status(true,61000)
  const locate=issue('gps','L');await input(locate);await input(locate)
  const accepted=await status();assert.equal(accepted.code,1);assert(accepted.gpsTask)
  await act('G1');assert.equal((await status()).code,2)
  assert.equal(peer.request(id,'gps').state,'done')
  assert.match(await query(),/^3 0 0 1 1 1 0 /)
  const shoot=issue('photo','4');await input(shoot);await input(shoot)
  const pending=await status();assert.equal(pending.code,1);assert(pending.group)
  await act('P1000');const progress=await status();assert.equal(progress.group,pending.group)
  assert(progress.captured>0 && progress.captured<4)
  await input(shoot);await act('P4000');const complete=await status()
  assert.equal(complete.code,2);assert.equal(complete.captured,4)
  assert.equal(peer.request(id,'photo').state,'done')
  assert.match(await query(),/^3 0 0 1 1 1 4 /)
  await act('M0');await status();await input(shoot);await act('P1000')
  assert.match(await query(),/^3 0 0 1 2 1 4 /)
  const single=issue('single','1');await input(single);assert.equal((await status()).code,1)
  await act('M0');await status();await input(single);await act('P1500')
  assert.equal(peer.request(id,'single').state,'interrupted')
  assert.match(await query(),/^3 0 0 1 3 1 5 /)
  console.log('PASS expiry, unset clock, GNSS admission/result, 4 unique slots, single shot resumes once after reboot')

  await act('M1');await status();await act('J0')
  let sent=0, lost
  async function chunk () {
    for (let tries=0; tries<180; ++tries) {
      const frame=await call(tries?'N1':'N701')
      if (frame==='-') continue
      const msg=open(id,key,frame)
      assert(msg.salt.equals(salt) && msg.seq>lastSeq && frame.length<=320)
      lastSeq=msg.seq
      const meta=parseUp(msg.plain)
      if (meta.op==='J') return {frame,meta}
      assert.equal(meta.op,'S')
      await input(peer.receive(id,frame))
    }
    assert.fail('no photo offered')
  }
  for (let i=0;i<3;i++) {
    const {frame,meta}=await chunk()
    assert.equal(meta.offset,i*168);assert.equal(meta.data.length,168)
    assert(original.subarray(meta.offset,meta.offset+168).equals(meta.data))
    sent+=meta.data.length;const ack=peer.receive(id,frame)
    if (i<2) await input(ack);else lost=ack
  }
  assert.equal(peer.photo(id,1),null)
  await act('R');await status();await input(lost)
  const probe=await chunk();assert.equal(probe.meta.offset,0)
  await input(peer.receive(id,probe.frame))
  let tail
  while (sent<original.length) {
    const {frame,meta}=await chunk()
    assert.equal(meta.offset,sent)
    sent+=meta.data.length
    const ack=peer.receive(id,frame)
    if (sent<original.length) await input(ack);else tail=meta.offset
  }
  assert.deepEqual(peer.photo(id,1),original)
  assert.match(await query(),/^1 0 /)
  await act('M0');await status()
  const replay=await chunk();assert.equal(replay.meta.offset,0)
  await input(peer.receive(id,replay.frame))
  assert.match(await query(),/^1 0 /)
  const end=await chunk();assert.equal(end.meta.offset,tail)
  const last=peer.receive(id,end.frame);await input(last);await input(last)
  assert.match(await query(),/^1 1 /)
  await act('M0');await status();assert.equal(await call('N701'),'-')
  assert.equal(peer.list(id).length,1)
  console.log(`PASS 1280x960 JPEG ${sent} bytes, prefix resume, lost final P, tail replay, durable cursor, exact gallery bytes`)

  for (const damage of [1,2]) {
    await act('M1');await status();await act('J'+damage)
    assert.equal(await call('N701'),'-');assert.match(await query(),/INDEX ERR/)
  }
  await act('M1');await status();await act('H0');assert.equal(await call('N701'),'-')
  await act('D0');await act('H1');assert.equal(await call('N701'),'-')
  await act('D1');await act('R');await status()
  const bad=seal(id,key,salt,20,encodeDown({op:'1',expiry:start+200}))
  await act('B0');await input(bad);await act('B1');assert.equal((await next('S')).meta.code,4)
  await act('R');const restored=await status()
  const failing=issue('fail','C',{...restored.config,sample_s:60})
  await act('E');await input(failing);assert.match(await query(),/^1 0 0 1 3 1 5 0 30 /)
  assert.equal(await call('N701'),'-');assert.equal(peer.request(id,'fail').state,'pending')
  console.log('PASS strict missing/short photo barrier, RNG failure, non-demo disabled, I/O guard, failed sync not reported applied')
} finally {
  child.stdin.end()
  const [result]=await finished
  db.close();rmSync(dir,{recursive:true,force:true})
  assert.equal(result,0)
}

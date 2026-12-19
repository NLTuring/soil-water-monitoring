// Cloud rc1 draft, sections 10.2–10.5. No real account or network.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { open, seal } from '../Bridge/codec.mjs'

const id='ws_dev_demo', start=1797341476
const bytes=(base,n)=>Buffer.from(Array.from({length:n},(_,i)=>i+base))
const key=bytes(0,32), epoch=bytes(96,16), challenge=bytes(64,16)
const known=[
  'A3.ICEiIyQlJicoKSorLC0uLwEAAACuzbPiTDujnSm_iBuhEw_aDF0PhkiFWrgdhfN27qEQzJ5toudazxXlsDgtD1dclfMDa6AL5WpB3dT_B1GfBLsBvnpObU5aWL65Wcgwo9gwjoQ4J0AmyYNcceWtA1MsmvTqwQ_TO-JPAPomplc2eFKwcgPduw',
  'A3.AQAAABQlGlIJ55R1KERAABJcXYiunB4aLSqPE-JwtE3MaZBrZhxh32F_',
  'A3.AgAAABgFx7_NZeNg2GnV2pV7RTgxz52XdLrZIxc2yV54',
  'A3.AwAAABCCxhv3Q_vNa0ruLhu7ntKQYLc3Jcbqde9A2zjnNFBx_6Xt-slKCSqc',
  'A3.BAAAACbIaJ_ygLcd5zYd3tWLuuyPuQfpRc08OHpjkq5m'
]
const child=spawn(process.argv[2],[],{stdio:['pipe','pipe','inherit']})
const exit=once(child,'exit')
const lines=createInterface({input:child.stdout,crlfDelay:Infinity})[Symbol.asyncIterator]()
async function call(cmd) {
  child.stdin.write(cmd+'\n')
  const result=await lines.next()
  assert(!result.done,cmd[0]);return result.value
}
async function act(cmd) {assert.equal(await call(cmd),'OK')}
const num=n=>{const b=Buffer.alloc(4);b.writeUInt32LE(n);return b}
const op=(c,...args)=>Buffer.concat([Buffer.from(c),...args.map(n=>typeof n==='number'?num(n):n)])
function config(command,base,minutes=[480,960,65535,65535]) {
  const payload=Buffer.alloc(12)
  ;[10,1,...minutes].forEach((n,i)=>payload.writeUInt16LE(n,i*2))
  return op('C',start+300,command,base,payload)
}
let salt,up=0,down=0,time=start
const wire=b=>seal(id,key,salt,++down,b)
async function send(b,index) {
  const frame=wire(b)
  if(index) assert.equal(frame,known[index])
  await act('I'+frame);return frame
}
async function status(step=701) {
  const frame=await call('N'+step)
  assert.notEqual(frame,'-');assert.equal(frame.length,185)
  const msg=open(id,key,frame),b=msg.plain
  if(!salt?.equals(msg.salt)) {salt=msg.salt;up=down=0}
  assert.equal(msg.seq,++up);assert.equal(b.length,100);assert.equal(b.toString('ascii',0,1),'S')
  assert.equal(b[1],1);assert.equal(b.readUInt16LE(2),15);assert.equal(b.readUInt32LE(96),0)
  return {frame,b,seq:up,version:b.readUInt32LE(30),command:b.readUInt32LE(50),code:b[55],
    task:b.readUInt32LE(57),mask:b[66],progress:b[67],highest:b.readUInt32LE(88)}
}
const ack=(s,idx)=>send(op('K',s.seq,s.version,s.command),idx)
async function connect(first=false) {
  const s=await status()
  assert(s.b.subarray(72,88).equals(Buffer.alloc(16)))
  if(first){assert.equal(s.frame,known[0]);assert(s.b.subarray(14,30).equals(epoch))}
  await send(op('B',Buffer.of(1),challenge,time),first?1:0)
  const challenged=await status();assert(challenged.b.subarray(72,88).equals(challenge))
  await ack(challenged,first?2:0);return challenged
}
async function receive(b,code,confirm=true) {
  await send(b)
  const s=await status(); assert.equal(s.code,code,`command ${s.command} code`)
  if(confirm) await ack(s)
  return s
}
const query=(cmd,code)=>receive(op('Q',cmd),code)
const counts=async()=> (await call('Q')).split(' ').map(Number)
try {
  await connect(true)
  const edit=config(101,7)
  const c=await send(edit,3);await act('I'+c)
  let s=await status();assert.equal(s.seq,3);assert.equal(s.command,101);assert.equal(s.version,8)
  assert.equal(s.code,2);assert.equal(s.b.readUInt32LE(61),8);assert.equal(s.highest,101)
  assert.equal(s.b.subarray(34,50).toString('hex'),'0a00010078005002e001c00300000000')
  await ack(s,4)
  console.log('PASS all 5 published rc1 vectors S, B, K, C, K; 185/59/47/63/47 bytes; A3S1 migration')
  await act('M0'); s=await connect();assert(s.b.subarray(14,30).equals(epoch))
  await act('I'+c);assert.equal(await call('N701'),'-')
  s=await receive(edit,2);assert.equal(s.version,8);assert.equal((await counts())[1],1)
  await act('L55');s=await receive(config(102,8),5);assert.equal(s.version,9);assert.equal(s.b[40],55)
  await receive(config(103,9,[0,65535,60,65535]),6)
  s=await receive(config(104,9,[0,65535,65535,65535]),2,false)
  assert.equal(s.version,10);assert.equal(s.b[41],1);assert.equal(s.b[40],55)
  await send(op('K',s.seq-1,s.version,s.command))
  await receive(op('1',start+300,105),4)
  s=await status();assert.equal(s.command,104);assert.equal(s.code,2);await ack(s)
  await receive(op('1',start,105),9)
  await act('T0');await receive(op('L',start+300,106),10);await act('T'+start)
  console.log('PASS old session, idempotent C, local conflict, midnight, invalid padding, wrong K, terminal lock, expiry and unset')

  const four=op('4',start+300,107)
  s=await receive(four,1);const group=s.task;assert(group);assert.equal(s.b[65],4)
  for(let i=0;i<30 && s.mask!==3;i++) {
    await act('P100');const n=await call('Q');assert(Number(n.split(' ')[3])<=2)
    if(Number(n.split(' ')[3])===2) {
      await act('P220');s=await query(107,8);break
    }
  }
  assert.equal(s.mask,3);await act('M0');s=await connect();assert.equal(s.task,group);assert.equal(s.mask,3)
  s=await receive(four,8);assert.equal(s.task,group)
  await act('P2500');s=await status();assert.equal(s.code,2);assert.equal(s.mask,15)
  await act('M0');s=await connect();assert.equal(s.task,group);assert.equal(s.code,2);assert.equal(s.mask,15)
  s=await receive(four,2);assert.equal(s.task,group)
  assert.equal((await counts())[3],4)
  await receive(op('1',start+300,107),6);assert.equal((await counts())[3],4)
  s=await receive(op('1',start+300,108),1);assert.notEqual(s.task,group)
  await act('P1200');s=await status();assert.equal(s.mask,1);assert.equal(s.code,2);await ack(s)
  await receive(op('1',start+300,107),12)
  const prior=await query(107,2);assert.equal(prior.task,group);assert.equal(prior.mask,15)
  await receive(config(104,9,[60,65535,65535,65535]),12)
  const savedCfg=await query(104,2);assert.equal(savedCfg.b.readUInt32LE(61),10)
  await query(999,12)
  console.log('PASS older command with changed action or body is never re-executed, original results via Q only')
  console.log('PASS actual group mapping, power loss after 2/4, restore mask 3 -> 15, lost terminal K, single, Q known and unknown')

  const gps=op('L',start+300,109)
  s=await receive(gps,1);const task=s.task
  await act('G5');s=await query(109,8);assert.equal(s.progress,5)
  await act('M0');s=await connect();assert.equal(s.code,7);assert.equal(s.task,task)
  await receive(gps,7);assert.equal((await counts())[2],1)
  s=await receive(op('L',start+300,110),1);assert.notEqual(s.task,task)
  await act('G12');s=await status();assert.equal(s.code,2);assert.equal(s.progress,12);await ack(s)
  for(let i=111;i<=127;i++)await receive(op('1',start,i),9)
  await query(112,9);await query(111,12);await receive(four,12);assert.equal((await counts())[3],5)
  console.log('PASS GNSS interrupted on reboot, new task maps independently, 16 retained results, watermark prevents replay')
  await act('T'+(start-5));await receive(op('1',start+300,128),10)
  await act('H0');assert.equal(await call('N701'),'-')
  await act('T'+start);await act('H1');await connect()
  await act('E');await send(config(129,10));assert.equal((await counts())[5],0)
  await act('X');await act('M0');assert.equal((await counts())[5],0)
  assert.equal(await call('N701'),'-')
  console.log('PASS backward clock, missing RNG, write failure, broken latest state blocks control without re-execution')
} finally {
  child.stdin.end();const [rc]=await exit;assert.equal(rc,0)
}

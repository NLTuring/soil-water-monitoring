/* Deterministic test-only identity. Never use it on a live station. */
import { open, seal, parseUp, encodeDown, check } from './codec.mjs'
const key = Buffer.from(Array.from({length:32}, (_,i) => i))
const id = 'ws_dev_demo'
const [mode,...args] = process.argv.slice(2)
function hex (s) {
  check(typeof s === 'string' && /^(?:[0-9a-fA-F]{2})+$/.test(s))
  return Buffer.from(s,'hex')
}
if (mode === 'decode') {
  const {salt,seq,plain}=open(id,key,args[0],args[1] ? hex(args[1]) : null)
  const out={salt:salt.toString('hex'), seq, plain:plain.toString('hex')}
  if (!args[1]) {
    try { out.meta = parseUp(plain) } catch { out.meta = null }
  }
  console.log(JSON.stringify(out))
} else if (mode === 'up' || mode === 'raw') {
  console.log(seal(id,key,hex(args[0]),Number(args[1]),hex(args[2]),mode==='up'))
} else {
  check(mode==='send')
  const [salt,seq,op,expiry,...s] = args
  const [a,b,c,d,e,...minute] = s.map(Number)
  const plain = encodeDown({op, expiry:Number(expiry), version:a,
    config:{version:a, sample_s:b, upload_min:c, dark_s:d, brightness:e, minute},
    id:a, crc:b, offset:c})
  console.log(seal(id,key,hex(salt),Number(seq),plain))
}

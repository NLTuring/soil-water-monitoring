import { crc32 } from 'node:zlib'
import jpeg from 'jpeg-js'
import { check } from './codec.mjs'

export const photoSchema = 'CREATE TABLE IF NOT EXISTS a3_photos (' +
  'device TEXT NOT NULL, id INTEGER NOT NULL, group_no INTEGER NOT NULL, slot INTEGER NOT NULL,' +
  'utc INTEGER NOT NULL, bytes INTEGER NOT NULL, crc INTEGER NOT NULL, received INTEGER NOT NULL DEFAULT 0,' +
  'jpeg BLOB, finished_at INTEGER, PRIMARY KEY(device,id), UNIQUE(device,group_no,slot));' +
  'CREATE TABLE IF NOT EXISTS a3_chunks (device TEXT NOT NULL, id INTEGER NOT NULL, off INTEGER NOT NULL,' +
  ' data BLOB NOT NULL, PRIMARY KEY(device,id,off), FOREIGN KEY(device,id) REFERENCES a3_photos(device,id));'

function verify (b, p) {
  check(b.length === p.bytes && crc32(b) === p.crc, 'crc')
  check(b.length >= 30 && b.readUInt16BE() === 0xffd8 && b.readUInt16BE(b.length - 2) === 0xffd9,'jpeg')
  // OV5640 profile: a single 8-bit three-component baseline frame, one scan.
  let pos = 2, frame = false, scan = false
  while (pos + 4 <= b.length && b[pos++] === 255) {
    while (b[pos] === 255) ++pos
    check(pos + 3 <= b.length,'jpeg')
    const marker = b[pos++]
    const len = b.readUInt16BE(pos)
    check(len >= 2 && pos+len <= b.length-2,'jpeg')
    if (marker === 0xc0) {
      check(!frame && len === 17 && b[pos+2] === 8 && b[pos+7] === 3 &&
        b.readUInt16BE(pos+3) === 960 && b.readUInt16BE(pos+5) === 1280,'resolution')
      frame = true
    } else if (marker === 0xda) {
      check(frame && len === 12 && b[pos+2] === 3,'jpeg')
      pos += len
      scan = true
      break
    } else check([0xc4,0xdb,0xdd,0xfe].includes(marker) || (marker>=0xe0 && marker<=0xef),'jpeg')
    pos += len
  }
  check(scan && pos < b.length-2,'jpeg')
  // No second image, foreign marker, or trailing content after EOI.
  for (;pos < b.length-2; ++pos) {
    if (b[pos] !== 255) continue
    while (b[pos+1] === 255 && pos+1 < b.length-2) ++pos
    const c = b[++pos]
    check(c === 0 || (c >= 0xd0 && c <= 0xd7),'jpeg')
  }
  let decoded
  try {
    decoded = jpeg.decode(b, {tolerantDecoding:false, formatAsRGBA:false, useTArray:true,
      maxMemoryUsageInMB:64, maxResolutionInMP:2})
  } catch {
    check(false,'jpeg')
  }
  check(decoded.width === 1280 && decoded.height === 960, 'resolution')
}

// Caller owns the transaction. One compact immutable row per accepted block,
// then one verified BLOB for the gallery instead of rewriting the whole prefix
// for each of up to 659 chunks. A failed final block rolls back completely.
export function receiveChunk (db, device, p, now) {
  const key = [device,p.id]
  const meta = db.prepare('SELECT group_no,slot,utc,bytes,crc,received FROM a3_photos WHERE device=? AND id=?').get(...key)
  if (!meta) {
    if (p.offset !== 0) return 0
    check(!db.prepare('SELECT 1 FROM a3_photos WHERE device=? AND group_no=? AND slot=?').get(device,p.group,p.slot),'conflict')
    db.prepare('INSERT INTO a3_photos(device,id,group_no,slot,utc,bytes,crc) VALUES(?,?,?,?,?,?,?)')
      .run(...key,p.group,p.slot,p.utc,p.bytes,p.crc)
  } else {
    check(meta.group_no === p.group && meta.slot === p.slot && meta.utc === p.utc &&
      meta.bytes === p.bytes && meta.crc === p.crc, 'conflict')
  }
  const received = meta?.received ?? 0
  if (p.offset > received) return received
  if (p.offset < received) {
    // Repeated first block after a reboot can report any committed prefix.
    const prior = received === p.bytes
      ? db.prepare('SELECT substr(jpeg,?,?) AS data FROM a3_photos WHERE device=? AND id=?')
        .get(p.offset+1,p.data.length,...key)
      : db.prepare('SELECT data FROM a3_chunks WHERE device=? AND id=? AND off=?').get(...key,p.offset)
    check(prior && p.data.equals(prior.data), 'conflict')
    return received
  }
  const next = received+p.data.length
  db.prepare('INSERT INTO a3_chunks(device,id,off,data) VALUES(?,?,?,?)').run(...key,p.offset,p.data)
  if (next === p.bytes) {
    const parts = db.prepare('SELECT data FROM a3_chunks WHERE device=? AND id=? ORDER BY off').all(...key)
    const jpegBytes = Buffer.concat(parts.map(row=>row.data))
    verify(jpegBytes,p)
    db.prepare('UPDATE a3_photos SET received=?,jpeg=?,finished_at=? WHERE device=? AND id=?')
      .run(next,jpegBytes,now,...key)
    db.prepare('DELETE FROM a3_chunks WHERE device=? AND id=?').run(...key)
  } else {
    db.prepare('UPDATE a3_photos SET received=? WHERE device=? AND id=?').run(next,...key)
  }
  return next
}

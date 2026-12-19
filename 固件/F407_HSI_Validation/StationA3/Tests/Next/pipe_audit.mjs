// Read-only audit of the public, synthetic sixth-round pipe trace. No cloud imports.
// node --permission '--allow-fs-read=*' .../pipe_audit.mjs [验证记录/.../pipe.json]
import { hash } from 'node:crypto'
import { lstatSync, readFileSync } from 'node:fs'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { configBytes, open, seal } from '../../Bridge/codec.mjs'
import { observation } from '../gnss_observation.mjs'

function requireThat (ok, message) { if (!ok) throw new Error(message) }
requireThat(process.permission && ['net', 'fs.write', 'child', 'worker'].every(p => !process.permission.has(p)),
  "use node --permission '--allow-fs-read=*' without other grants")

// Report the first field, frame and, for binary payloads, zero-based byte offset.
function same (actual, expected, label) {
  if (actual === expected) return
  if (typeof actual === 'string' && typeof expected === 'string' && Math.max(actual.length, expected.length) > 100) {
    return same(Buffer.from(actual), Buffer.from(expected), `${label} UTF-8 byte`)
  }
  if (Buffer.isBuffer(expected) && Buffer.isBuffer(actual)) {
    let i = 0
    while (i < expected.length && expected[i] === actual[i]) i++
    if (i === expected.length && i === actual.length) return
    const byte = b => i < b.length ? '0x' + b[i].toString(16).padStart(2, '0') : 'EOF'
    throw new Error(`${label}[${i}] expected ${byte(expected)}, got ${byte(actual)}`)
  }
  if (actual && expected && typeof actual === 'object' && typeof expected === 'object' && Array.isArray(actual) === Array.isArray(expected)) {
    for (const key of Object.keys(expected)) same(actual[key], expected[key], `${label}.${key}`)
    for (const key of Object.keys(actual)) requireThat(Object.hasOwn(expected, key), `${label}.${key} unexpected field`)
    return
  }
  const show = x => String(JSON.stringify(x)).slice(0, 120)
  throw new Error(`${label} expected ${show(expected)}, got ${show(actual)}`)
}

const records = fileURLToPath(new URL('../../../../../验证记录/', import.meta.url))
const run = join(records, '云端_R2_第六次联调_20261216/run')
const original = join(run, 'pipe.json')
const digest = data => hash('sha256', data)
const sourceHash = 'b02f7a9399d4af95b1a50e6907ba9ec56c7c6b2e050e3a7bc40a6961c9626750'
const pipeHash = '55ee8b4b61f88b068f4806fae652a6d72db9455566ca11c44a9496852f17f5b8'
function pinned (path, expected) {
  const data = readFileSync(path)
  same(digest(data), expected, `${basename(path)} SHA-256`)
  return data.toString('utf8')
}
function inputPath (arg) {
  if (arg === undefined) return original
  // Reject network/device paths before any filesystem lookup. Walk only local,
  // non-link components below the project records directory (including junctions).
  requireThat(!/^[\\/]{2}/.test(arg) && !arg.replace(/^[A-Za-z]:[\\/]/, '').includes(':'), 'local paths only')
  const path = resolve(arg), sub = relative(records, path)
  requireThat(!isAbsolute(sub) && !sub.split(sep).includes('..') && basename(path) === 'pipe.json',
    'expected 验证记录/.../pipe.json inside this project')
  let part = records
  for (const name of ['', ...sub.split(sep)]) {
    part = join(part, name)
    requireThat(!lstatSync(part).isSymbolicLink(), 'links or junctions are not allowed')
  }
  const stat = lstatSync(path)
  requireThat(stat.isFile() && stat.size <= 1024 * 1024, 'expected a regular synthetic pipe.json up to 1 MiB')
  return path
}

const station = 'ws_dev_demo', key = Buffer.from(Array.from({ length: 32 }, (_, i) => i))
const challenge = Buffer.from(Array.from({ length: 16 }, (_, i) => 64 + i)), epoch = Buffer.alloc(16, 0x11)
const config = configBytes({ version: 7, sample_s: 30, upload_min: 20, dark_s: 120, brightness: 80, minute: [480, 960] })
const utc = 1797383000, cmd = 105, probe = 0xffffffff, local = 459, n = 464
const cases = { // control frames, service reopens (distinct from boot or salt changes)
  baseline: [41, 1], beforeFirstG: [36, 1], lostOriginalQueryK: [39, 1], lostProbeK: [36, 0],
  lostReservationAndReset: [36, 1], lostBinding: [28, 0], lostBindingAndReset: [36, 1], serviceOnly: [36, 1],
  intentCut: [25, 1], lostTerminalK: [26, 0], lostTerminalKAndReset: [27, 1], expiry: [21, 0],
  localWait: [15, 0], lostMapping: [29, 2], capture: [23, 1]
}
const errorLossCases = ['firstErrorLostNumberMismatch', 'firstErrorLostReview']
function packet (...parts) {
  return Buffer.concat(parts.map(p => {
    if (typeof p !== 'number') return Buffer.from(p)
    const word = Buffer.alloc(4)
    word.writeUInt32LE(p)
    return word
  }))
}

function baseline (frames, active35) {
  const old = JSON.parse(pinned(join(records, '云端_R2_第五次联调_20261216/gnss-selection-vectors.json'), sourceHash))
  const control = pinned(join(records, 'A3_R2_第六次联调_20261216/control.log'),
    'f78930a6f45b065afd8ec4c86faed6c9e9a734f4733cf513d62ca201c0bcbd41')
  same(old.frames.length, 41, 'fifth round frame count')
  same(active35, /^S35 active fixture wire=(A3\.[\w-]+)$/m.exec(control)?.[1], 'S35 device control.log')
  for (const [i, f] of frames.entries()) {
    const ref = old.frames[i], label = `baseline #${i + 1} vs fifth round`
    if (i !== 34) { same(f, ref, label); continue }
    const prev = open(station, key, ref.wire), current = open(station, key, f.wire)
    same(prev.plain.toString('hex'), ref.plain_hex, `${label} old plaintext`)
    same(seal(station, key, prev.salt, prev.seq, prev.plain, true), ref.wire, `${label} old reseal`)
    same(prev.salt, current.salt, `${label} salt`)
    same(prev.seq, current.seq, `${label} seq`)
    same(prev.plain[5], 3, `${label} old S[5]`)
    const busy = Buffer.from(prev.plain)
    busy[5] |= 8
    same(current.plain, busy, `${label} busy S`)
    same(f, { ...ref, plain_hex: busy.toString('hex'), wire: active35 }, label)
  }
}

// Rebuild the G2.1 fixture, then feed the original records (not the reconstruction)
// into the device A3O1 encoder. A lost receipt commits one record but moves no cursor.
function capture (obs, task) {
  const event = task.toString(16).padStart(8, '0') + '-1', samples = []
  let final, cursor = 1
  same(obs.records.length, 14, 'capture transmissions')
  for (const [i, item] of obs.records.entries()) {
    const end = cursor === 13, slot = end ? 6 : cursor, lost = i === 6
    const label = `capture record #${i + 1} ${end ? 'final' : 'slot ' + cursor}`
    const expected = { v: 1, type: end ? 'location' : 'location_sample', device_id: station, event_id: event,
      ...(end ? {} : { index: slot, elapsed_s: 10 * slot }), status: 'fix', utc: '202612160100' + String(slot).padStart(2, '0'),
      lat_e6: 30123000 + slot, lon_e6: 120456000 + slot, hdop_x100: 100, sats_used: 8 }
    const receipt = end ? `saved:${station}:${event}` : `sample_saved:${station}:${event}:${slot}`
    if (i === 7) same(item.wire, obs.records[6].wire, `${label} byte-identical retry`)
    same(item, { wire: JSON.stringify(expected), receipt, lost }, label)
    const { v, type, device_id, event_id, ...point } = JSON.parse(item.wire)
    if (end) final = point
    else if (i !== 7) samples.push(point)
    if (!item.lost) cursor++
  }
  same(cursor, 14, 'capture next receipt cursor')
  const preimage = observation({ samples, final }), actual = digest(preimage)
  same(preimage.length, 368, 'capture A3O1 bytes')
  same(actual, '1ecd97aad739c530b684074e11264967aee7715905e1a2622c9aa406aee1c2d0', 'capture A3O1 SHA-256')
  same(obs.deviceDigest, actual, 'capture device OBS')
  const common = { sampleCount: samples.length, hasFinal: true, missing: [], actual, event_id: event, status: final.status, final_reason: null }
  same(obs.waiting, { ...common, state: 'waiting', reason: 'RESULT_REFERENCE' }, 'capture before reference')
  same(obs.verified, { ...common, state: 'verified', reason: null }, 'capture after reference')
  return { stored: samples.length + 1, receipts: cursor - 1, actual }
}

// Each scenario generates the expected plaintext and ledger transitions in order.
// Sender sequence and committed operations advance even when a downlink is lost.
function auditCase (g, salts, extended = false) {
  const { name } = g, remote = name !== 'localWait'
  const [length, reopens] = cases[name]
  same(g.serviceReopens, reopens, `${name} serviceReopens`)
  same(g.frames.length, length, `${name} frames`)
  same(Object.hasOwn(g, 'observations'), name === 'capture', `${name} observations`)
  const counts = { sent: 0, numbers: 0, reserved: 0, bound: 0, accepted: 0, confirmed: 0, review: 0 }
  const dev = { starts: 0, invoked: 0, local, n: 0, high: cmd - 1, unconfirmed: 0, busy: 0, checked: 0,
    permit_ok: 0, review: 0, generation: 2, nextId: local + 1 }
  const audit = [], losses = [], totals = { up: 0, down: 0 }
  let row = 0, cp = 0, ms = 0, revision = 1, command, session, boundSaved = false, result, terminalK = null
  const clock = () => utc + Math.floor(ms / 1000)
  function event (event, detail = null) {
    audit.push({ at: utc * 1000 + ms, event, detail: detail && typeof detail === 'object' ? JSON.stringify(detail) : detail })
  }
  function checkpoint (step) {
    const status = counts.bound ? 'bound' : counts.reserved ? 'reserved' : 'absent'
    const permit = { local: counts.numbers ? local : null, n: counts.numbers ? n : null, status,
      review: counts.review ? 'NUMBER_MISMATCH' : null }
    const expected = { step, frame: row, ms, ...dev, ...(remote ? { command, pending: !counts.confirmed, permit } : {}), counts,
      ...(Object.hasOwn(g.checkpoints[cp] ?? {}, 'replays') ? { replays: [] } : {}), revision }
    same(g.checkpoints[cp++], expected, `${name} checkpoint #${cp} ${step} at frame ${row}`)
  }
  function frame (plain, lost = false) {
    const op = String.fromCharCode(plain[0]), up = 'SVG'.includes(op), direction = up ? 'up' : 'down'
    const seq = ++session[direction], f = g.frames[row++]
    const label = `${name} frame #${row} ${op} ${direction} seq=${seq}`
    for (const [k, v] of Object.entries({ op, direction, seq, lost, elapsed_ms: ms, salt: session.salt.toString('hex') })) {
      same(f?.[k], v, `${label}.${k}`)
    }
    let decoded
    try { decoded = open(station, key, f.wire, up ? null : session.salt) } catch (err) {
      throw new Error(`${label} authentication/format failed (${err.message})`)
    }
    same(decoded.salt, session.salt, `${label} authenticated salt`)
    same(decoded.seq, seq, `${label} authenticated seq`)
    same(decoded.plain, plain, `${label} protocol plaintext`)
    same(Buffer.from(f.plain_hex, 'hex'), decoded.plain, `${label}.plain_hex`)
    same(f.plain_hex, decoded.plain.toString('hex'), `${label} canonical hex`)
    same(f.bytes, Buffer.byteLength(f.wire), `${label}.bytes`)
    same(seal(station, key, decoded.salt, decoded.seq, decoded.plain, up), f.wire, `${label} reseal`)
    if (lost) losses.push(row)
    if (up || op === 'Q' || op === 'L') revision++
    totals[direction]++
    return seq
  }
  function status (id = 0, code = 0, dropK = false, hello = false) {
    const task = [1, 2, 7].includes(code) ? dev.n : 0, reason = code === 7 ? 10 : 0, progress = code === 2 ? 12 : 0
    const s = packet('S', [1, 15, 0, 1, dev.busy ? 11 : 3], clock(), session.boot, epoch, config, id,
      [id === cmd && code !== 12 ? 76 : 0, code, reason], task, 0, [0, 0, progress], 0,
      hello ? Buffer.alloc(16) : challenge, dev.high, 90, 0)
    const up = frame(s)
    if (hello) return // first S gets B, never K or a business transition
    if (id === probe) event('action_ready')
    if (id === cmd) {
      const next = { 1: 'accepted', 2: 'done', 7: 'interrupted', 9: 'expired', 12: 'unknown' }[code]
      if (command !== next) {
        command = next
        if (code === 1) counts.accepted++
        event(next, { code, reason, task_id: task, applied_version: 0, photo_count: 0, saved_mask: 0, gps_progress: progress })
      }
    } else if (!id && dev.high === cmd) {
      requireThat(!dev.unconfirmed && session.idleQuery, `${name} missing terminal K or Q(0) before idle S`)
      counts.confirmed++
      const detail = extended
        ? { terminal_up_seq: terminalK.terminal_up_seq, terminal_down_seq: terminalK.terminal_down_seq,
            release_up_seq: up, state_epoch: epoch.toString('hex'), last_command_id: cmd }
        : null
      event('confirmed', detail)
    }
    const terminalDown = frame(packet('K', up, s.readUInt32LE(30), s.readUInt32LE(50)), dropK)
    if (extended && [2, 7, 9].includes(code)) {
      terminalK = { terminal_up_seq: up, terminal_down_seq: terminalDown, salt: session.salt.toString('hex') }
      event('terminal_k', terminalK)
    }
    if (dropK) return
    if (code === 12) dev.checked = 1
    if (dev.unconfirmed) { dev.unconfirmed = 0; dev.generation++ }
  }
  function handshake (boot, terminal = false) {
    const hex = g.frames[row]?.salt
    requireThat(typeof hex === 'string' && /^[0-9a-f]{32}$/.test(hex) && !salts.has(hex), `${name} frame #${row + 1} invalid/reused salt`)
    salts.add(hex)
    session = { boot, salt: Buffer.from(hex, 'hex'), up: 0, down: 0 }
    dev.checked = dev.permit_ok = 0
    const id = terminal ? cmd : 0, code = terminal ? 7 : 0
    status(id, code, false, true)
    frame(packet('B', [1], challenge, clock()))
    event('hello')
    status(id, code)
  }
  function query (id, dropK = false) {
    frame(packet('Q', id))
    if (id !== probe) event('query')
    if (id === 0) session.idleQuery = true
    if (id) status(id, 12, dropK)
    else if (dev.unconfirmed) status(cmd, 7)
    else status()
  }
  function offer () {
    session.offer = frame(packet('V', [1, 1, 3], epoch))
    session.selection = frame(packet('v', [1, 1, 3], epoch, session.offer))
    session.since = ms
  }
  function proof (lost = false) {
    const { offer, selection, since } = session
    requireThat(ms - since >= 0 && ms - since < 10000, `${name} selection window`)
    const proof = frame(packet('V', [1, 1, 3], epoch, offer, selection))
    frame(packet('v', [1, 1, 3], epoch, proof), lost)
    if (!session.proof) event('selection_confirmed', { generation: 7, offer, selection, proof, mask: 3 })
    session.proof = proof
    session.selected = !lost
  }
  function permit (op, lost = false) {
    requireThat(session.selected && dev.checked, `${name} G before delivered selection and exact Q/K`)
    const id = remote ? cmd : 0
    const up = frame(packet('G', [1, op, 0, remote ? 3 : 1], epoch, local, id, dev.n, utc, 0, Buffer.alloc(32)))
    if (op === 1) {
      counts.numbers++; counts.reserved++
      event('permit_reserved', { local, n })
    } else if (op === 3) {
      same(dev.n, n, `${name} confirmation n`)
      counts.bound++
      event('permit_bound', { local, n })
    } else if (dev.n && !counts.numbers) {
      frame(packet('e', [1, op, 3], local, id, dev.n, up))
      event('permit_review', 'NUMBER_MISMATCH')
      counts.review++; dev.review = 3; dev.generation++
      return
    }
    const state = counts.bound ? 2 : counts.reserved ? 1 : 0
    frame(packet('g', [1, op, state], local, id, state ? n : 0, up), lost)
    if (lost) return
    if (state && !dev.n) { dev.n = n; dev.generation++ }
    if (state === 2) {
      if (!boundSaved) dev.generation++
      boundSaved = true
      dev.permit_ok = 1
    }
  }
  function start () {
    requireThat(dev.permit_ok && !dev.review && !dev.starts && clock() < utc + 30, `${name} invalid start`)
    dev.starts++; dev.invoked++; dev.generation++; dev.busy = 1; dev.permit_ok = 0
    if (remote) { dev.high = cmd; status(cmd, 1); checkpoint('accepted') }
    else checkpoint('local start, remote high unchanged')
  }
  function terminal (code, dropK = false) {
    dev.generation++; dev.unconfirmed = 1; dev.high = cmd; dev.permit_ok = 0
    dev.busy = +(code === 2) // capture still has pending observation records
    if (name === 'intentCut') handshake(2, true)
    else status(cmd, code, dropK)
  }
  function finish () {
    checkpoint('bound, not accepted')
    start()
    const lost = name === 'lostTerminalK' || name === 'lostTerminalKAndReset'
    terminal(7, lost)
    if (lost) {
      checkpoint('terminal K lost')
      if (name === 'lostTerminalKAndReset') handshake(2, true)
      else { ms += 800; query(0) }
      checkpoint('terminal repeated, exact K delivered')
    } else if (name !== 'intentCut') checkpoint('terminal K delivered')
    ms += 800; query(0); checkpoint('idle S, last=105')
  }

  event('permit_enrolled', { generation: 7, mask: 3, high: 104, highestN: 463 })
  handshake(1)
  if (remote) { event('queued', { op: 'L', ttl_s: 30 }); revision++ }
  offer()
  if (name === 'lostProbeK') { proof(); query(probe, true) }
  else { query(probe); proof(name === 'baseline') }
  if (remote) {
    frame(packet('L', utc + 30, cmd))
    command = 'sent'; counts.sent++; event(command)
    checkpoint(name === 'lostProbeK' ? 'probe K lost, L saved and new salt' : 'L stored')
  }
  switch (name) {
    case 'baseline':
      ms += 701; proof(); permit(1); permit(3)
      ms += 10000; query(cmd); handshake(2); query(cmd); offer(); proof(); permit(2)
      finish()
      break
    case 'beforeFirstG': case 'lostOriginalQueryK': case 'lostProbeK':
    case 'lostReservationAndReset': case 'lostBindingAndReset': case 'serviceOnly': {
      const sameBoot = name === 'serviceOnly' || name === 'lostProbeK'
      if (name === 'lostReservationAndReset') permit(1, true)
      if (name === 'lostBindingAndReset' || name === 'serviceOnly') { permit(1); permit(3, !sameBoot) }
      if (!sameBoot) checkpoint('before reset')
      handshake(sameBoot ? 1 : 2)
      if (name === 'lostOriginalQueryK') { query(cmd, true); checkpoint('Q(105) K lost'); ms += 10000 }
      query(cmd); offer(); proof(); permit(2)
      checkpoint('QUERY ' + (counts.bound ? 'bound' : counts.reserved ? 'reserved' : 'absent'))
      if (!counts.reserved) permit(1)
      if (!counts.bound) permit(3)
      finish()
      break
    }
    case 'lostBinding':
      permit(1); permit(3, true); ms += 10000; query(cmd); permit(2); finish()
      break
    case 'intentCut': case 'lostTerminalK': case 'lostTerminalKAndReset':
      permit(1); permit(3); finish()
      break
    case 'expiry':
      permit(1); permit(3); ms += 30000; terminal(9)
      ms += 800; query(0); checkpoint('idle S, last=105')
      break
    case 'localWait':
      permit(1); permit(3); start()
      break
    case 'lostMapping': {
      // Only the cloud rolls back. Keep the two authenticated g frames, device
      // generation and n=464, but discard the matching cloud audit and counts.
      const snapshot = { length: audit.length, revision, counts: { ...counts } }
      permit(1); permit(3); checkpoint('bound before simultaneous rollback')
      audit.length = snapshot.length; revision = snapshot.revision; Object.assign(counts, snapshot.counts)
      handshake(2); query(cmd); offer(); proof(); permit(2)
      checkpoint('known n missing, both ends stopped')
      break
    }
    case 'capture':
      permit(1); permit(3); checkpoint('bound, not accepted'); start()
      ms += 120000; dev.generation += 12; terminal(2)
      result = capture(g.observations, dev.n)
      // Only the interval between the terminal K and the saved checkpoint is timed.
      ms += 10000; revision += result.stored; dev.generation += result.receipts; dev.busy = 0
      checkpoint('G2.1 saved, still awaiting idle S')
      same(g.observations.referenceRevision, revision, 'capture referenceRevision')
      event('result_reference', { n, revision }); revision++
      query(0); checkpoint('idle S after independent reference')
      break
  }
  same(row, length, `${name} consumed frames`)
  same(g.checkpoints.length, cp, `${name} checkpoint count`)
  same(g.audit, audit, `${name} audit (zero-based)`)
  same(g.counts, counts, `${name} retained counts`)
  return { name, length, counts, losses, ...totals, cp, events: audit.length, starts: dev.starts, result }
}

function auditErrorLoss (g) {
  const reason = g.name === 'firstErrorLostNumberMismatch' ? 3 : 8
  const frames = g.frames
  same(frames.length, 31, `${g.name} frame count`)
  same(g.serviceReopens, 2, `${g.name} service reopens`)
  const ops = ['S', 'B', 'S', 'K', 'V', 'v', 'Q', 'S', 'K', 'V', 'v', 'L', 'G', 'g', 'G', 'g',
    'S', 'B', 'S', 'K', 'Q', 'S', 'K', 'V', 'v', 'V', 'v', 'G', 'e', 'G', 'e']
  const directions = ['up', 'down', 'up', 'down', 'up', 'down', 'down', 'up', 'down', 'up', 'down', 'down',
    'up', 'down', 'up', 'down', 'up', 'down', 'up', 'down', 'down', 'up', 'down', 'up', 'down', 'up', 'down',
    'up', 'down', 'up', 'down']
  const salts = [Buffer.from(frames[0].salt, 'hex'), Buffer.from(frames[16].salt, 'hex')]
  requireThat(!salts[0].equals(salts[1]), `${g.name} cold remount reused salt`)
  let up = 0; let downSeq = 0
  for (const [i, f] of frames.entries()) {
    const session = i < 16 ? 0 : 1
    if (i === 16) { up = 0; downSeq = 0 }
    const isUp = directions[i] === 'up', seq = isUp ? ++up : ++downSeq
    same(f.op, ops[i], `${g.name} frame #${i + 1} op`)
    same(f.direction, directions[i], `${g.name} frame #${i + 1} direction`)
    same(f.seq, seq, `${g.name} frame #${i + 1} seq`)
    same(f.salt, salts[session].toString('hex'), `${g.name} frame #${i + 1} salt`)
    same(f.lost, i === 28, `${g.name} frame #${i + 1} lost`)
    const decoded = open(station, key, f.wire, isUp ? null : salts[session])
    same(decoded.salt, salts[session], `${g.name} frame #${i + 1} authenticated salt`)
    same(decoded.seq, seq, `${g.name} frame #${i + 1} authenticated sequence`)
    same(decoded.plain.toString('hex'), f.plain_hex, `${g.name} frame #${i + 1} plaintext`)
    same(seal(station, key, decoded.salt, seq, decoded.plain, isUp), f.wire, `${g.name} frame #${i + 1} reseal`)
  }

  const originalG = Buffer.from(frames[27].plain_hex, 'hex')
  const lostE = Buffer.from(frames[28].plain_hex, 'hex')
  const retryG = Buffer.from(frames[29].plain_hex, 'hex')
  const retryE = Buffer.from(frames[30].plain_hex, 'hex')
  same(originalG, retryG, `${g.name} same QUERY body on new sequence`)
  for (const [label, e, ack] of [['first lost e', lostE, 6], ['new-sequence e', retryE, 7]]) {
    same([e[0], e[1], e[2], e[3], e.readUInt32LE(4), e.readUInt32LE(8), e.readUInt32LE(12), e.readUInt32LE(16)],
      [0x65, 1, 2, reason, local, cmd, n, ack], `${g.name} ${label} fields`)
  }
  const replay = g.checkpoints[0].replays
  same(replay.length, 2, `${g.name} replay evidence count`)
  same(replay[0], { kind: 'same-uplink-frame', uplink: frames[27].wire, firstReply: frames[28].wire,
    replayReply: frames[28].wire, identical: true }, `${g.name} original-frame e cache replay`)
  same(replay[1], { kind: 'new-uplink-sequence', uplink: frames[29].wire, reason, ack_up_seq: 7, down_seq: 8,
    cipher: frames[30].wire }, `${g.name} new-sequence lookup`)

  const expectedCounts = reason === 3
    ? { sent: 1, numbers: 0, reserved: 0, bound: 0, accepted: 0, confirmed: 0, review: 1 }
    : { sent: 1, numbers: 1, reserved: 1, bound: 1, accepted: 0, confirmed: 0, review: 1 }
  same(g.counts, expectedCounts, `${g.name} retained counts`)
  same(g.audit.at(-1), { at: utc * 1000, event: 'permit_review', detail: reason === 3 ? 'NUMBER_MISMATCH' : 'REVIEW' },
    `${g.name} persistent conflict audit`)
  for (const cp of g.checkpoints.slice(1)) {
    same([cp.n, cp.high, cp.local, cp.nextId, cp.starts, cp.invoked, cp.review, cp.command, cp.pending],
      [n, cmd - 1, local, local + 1, 0, 0, reason,
        'unknown', true], `${g.name} stopped state ${cp.step}`)
  }
  const cold = g.checkpoints.at(-1)
  same([cold.checked, cold.permit_ok], [0, 0], `${g.name} cold remount proof/admission reset`)
  return { name: g.name, frames: frames.length, up: 14, down: 17, lost: 1, salts: salts.length,
    checkpoints: g.checkpoints.length, events: g.audit.length, starts: cold.starts, reason }
}

export function audit (trace) {
  same(trace.station, station, 'synthetic station')
  same(trace.timing, 'logical ms', 'timing')
  same(trace.transport, 'pipes + in-memory queue', 'transport')
  same(trace.sourceHash, sourceHash, 'sourceHash')
  const names = trace.results.map(g => g.name)
  const expanded = errorLossCases.every(name => names.includes(name))
  const expectedNames = [...Object.keys(cases).slice(0, -1), ...(expanded ? errorLossCases : []), 'capture']
  same(names, expectedNames, 'scenario order')
  const legacy = trace.results.filter(g => Object.hasOwn(cases, g.name))
  same(legacy.map(g => g.name), Object.keys(cases), 'legacy scenario subset')
  const log = pinned(join(run, 'pipe.log'), '21d929370751accf2a85841c17c7641946882f7b532570c64ced149f1f7259cc')
  const lines = log.trimEnd().split(/\r?\n/), pass = lines.filter(s => s.startsWith('PASS '))
  same(lines.at(-1), 'exit 0', 'archived pipe.log exit')
  same(pass.length, Object.keys(cases).length, 'archived pipe.log PASS count')
  const salts = new Set()
  const groups = legacy.map((g, i) => {
    const stats = auditCase(g, salts, expanded)
    if (g.name === 'baseline') baseline(g.frames, trace.active35)
    same(pass[i], `PASS ${g.name} ${stats.length} frames ${JSON.stringify(stats.counts)}`, `archived pipe.log ${g.name}`)
    return stats
  })
  const errors = expanded ? errorLossCases.map(name => auditErrorLoss(trace.results.find(g => g.name === name))) : []
  const sum = field => groups.reduce((total, group) => total + group[field], 0)
  const extras = field => errors.reduce((total, group) => total + group[field], 0)
  same([salts.size + extras('salts'), sum('up') + extras('up'), sum('down') + extras('down'),
    sum('length') + extras('frames'), sum('events') + extras('events'), sum('cp') + extras('checkpoints'),
    sum('starts') + extras('starts'), groups.flatMap(g => g.losses).length + extras('lost')],
  expanded ? [29, 228, 288, 516, 249, 84, 13, 10] : [25, 200, 254, 454, 208, 78, 13, 8],
  'totals (sessions/up/down/frames/audit/checkpoints/starts/lost)')
  const byName = new Map([...groups, ...errors].map(g => [g.name, g]))
  return trace.results.map(g => byName.get(g.name))
}

if (import.meta.main) {
  try {
    requireThat(process.argv.length <= 3, 'expected at most one synthetic pipe.json path')
    const path = inputPath(process.argv[2]), data = readFileSync(path), groups = audit(JSON.parse(data))
    if (!relative(original, path)) same(digest(data), pipeHash, 'archived pipe.json SHA-256')
    console.log('PASS', path, 'SHA-256', digest(data))
    for (const g of groups) {
      if (g.counts) {
        const c = g.counts
        console.log(`PASS ${g.name} frames=${g.length} lost=${g.losses.join(',') || '-'} audit=${g.events} checkpoints=${g.cp} retained L/number/bound/accepted/starts/released=${[c.sent, c.numbers, c.bound, c.accepted, g.starts, c.confirmed].join('/')}`)
      } else {
        console.log(`PASS ${g.name} frames=${g.frames} first_e_lost=${g.lost} reason=${g.reason} audit=${g.events} checkpoints=${g.checkpoints} cold_starts=${g.starts}`)
      }
    }
    console.log('PASS archived pipe baseline 15/15; 25 sessions, 454 authenticated/resealed and correlated (200 up, 254 down incl. 8 lost), 208 events, 78 checkpoints')
    if (groups.some(g => errorLossCases.includes(g.name))) {
      console.log('PASS live first-error-loss scenarios 2/2; NUMBER_MISMATCH and REVIEW each authenticated same-frame cached replay, new-sequence same reason, then cold remount locked')
      console.log('PASS live combined pipe 17/17; 29 sessions, 516 authenticated/resealed frames (228 up, 288 down incl. 10 lost), 234 events, 84 checkpoints')
    }
    console.log('PASS baseline 40/41 original (23/23 down incl. lost #11, 17/18 up); S35 only S[5] 03->0B matches device control.log')
    const capture = groups.find(g => g.name === 'capture')
    console.log('PASS capture 000001d0-1 slot 7 exact retry, 12 slots + final UTC 20261216010006, 13 receipt advances, A3O1 368 B SHA-256', capture.result.actual)
    console.log('PASS capture K #20, saved still pending, reference r26 waiting->verified, Q(0)/idle S #22 releases, K #23')
    console.log('LIMIT Archive and synthetic C-pipe consistency only. No hardware, real storage or network. No individual observation timestamps for retry latency.')
  } catch (err) {
    console.error('FAIL pipe audit:', err.message)
    process.exitCode = 1
  }
}

// Shared A3O1 draft, for the isolated device models only.
const check = (ok, reason) => { if (!ok) throw new Error(reason) }
const integer = (n, lo, hi) => Number.isSafeInteger(n) && n >= lo && n <= hi
const fixKeys = ['utc', 'lat_e6', 'lon_e6', 'hdop_x100', 'sats_used']
const failure = { timeout: 3, gnss_error: 4, insufficient_samples: 5 }

// Mirror Core/Src/gnss_g2.c FinishWindow for the consistency check only.
// The hash uses the actual final G2.1 record, never a computed median or float.
function representative (fixes) {
  const turn = 360000000, n = fixes.length
  const sorted = key => fixes.map(s => s[key]).sort((a, b) => a - b)
  const lat = sorted('lat_e6'), lon = sorted('lon_e6')
  let cut = 0, gap = turn - (lon.at(-1) - lon[0])
  for (let i = 1; i < n; ++i) {
    const d = lon[i] - lon[i - 1]
    if (d > gap) { gap = d; cut = i }
  }
  const lo = (n - 1) >> 1, hi = n >> 1
  const unwrap = i => lon[i % n] + (i >= n ? turn : 0)
  const y = (lat[lo] + lat[hi]) / 2
  let x = (unwrap(cut + lo) + unwrap(cut + hi)) / 2
  if (x > turn / 2) x -= turn
  const scale = Math.abs(y) === 90000000 ? 0 : Math.cos(y * (Math.PI / 180000000))
  let best, nearest = -1
  for (const f of fixes) {
    let dx = f.lon_e6 - x
    if (dx > turn / 2) dx -= turn
    if (dx < -turn / 2) dx += turn
    const d = (dx * scale) ** 2 + (f.lat_e6 - y) ** 2
    const eps = (d + Math.abs(nearest)) * (4 * Number.EPSILON)
    if (!best || nearest - d > eps || (Math.abs(d - nearest) <= eps && f.hdop_x100 < best.hdop_x100)) {
      best = f; nearest = d
    }
  }
  return best
}

function validFix (f) {
  const u = f.utc
  check(typeof u === 'string' && u.length === 14 && /^\d{14}$/.test(u) && !u.startsWith('0000'), 'UTC')
  const iso = `${u.slice(0, 4)}-${u.slice(4, 6)}-${u.slice(6, 8)}T${u.slice(8, 10)}:${u.slice(10, 12)}:${u.slice(12)}.000Z`
  const t = Date.parse(iso)
  check(Number.isFinite(t) && new Date(t).toISOString() === iso, 'UTC')
  check(integer(f.lat_e6, -90000000, 90000000) && integer(f.lon_e6, -180000000, 180000000) &&
    integer(f.hdop_x100, 1, 9990) && integer(f.sats_used, 4, 99), 'FIX_RANGE')
}

// A3O1 preimage = ASCII magic + 12 ordered slots + one final, 4 + 13*28 = 368 B.
// Record: u8 index, u8 elapsed_s, u8 tag, ASCII[14] UTC (no NUL), i32le lat_e6,
// i32le lon_e6, u16le hdop_x100, u8 sats_used. Non-fix tails are 25 binary zeros.
// 0 absent (window never opened), 1 closed no_fix, 2 fix, 3..5 final reasons.
// No station/event/local/n, headers, application times, retry or receive metadata.
function observation ({ samples, final }) {
  check(Array.isArray(samples) && [0, 12].includes(samples.length) && final, 'INCOMPLETE')
  const out = Buffer.alloc(368), fixes = []
  out.write('A3O1', 0, 'ascii')
  for (let i = 1; i <= 13; i++) {
    const end = i === 13, p = 4 + (i - 1) * 28
    const f = end ? final : samples[i - 1]
    out[p] = end ? 0 : i; out[p + 1] = end ? 0 : 10 * i
    if (!end && !samples.length) continue // implicit absent, never a G2.1 sample
    check(f && (end || (f.index === i && f.elapsed_s === 10 * i)), 'SLOT')
    const fix = f.status === 'fix'
    check(fix || f.status === 'no_fix', 'STATUS')
    const keys = ['status', ...(end ? [] : ['index', 'elapsed_s']), ...(fix ? fixKeys : end ? ['reason'] : [])]
    check(Object.keys(f).length === keys.length && keys.every(k => Object.hasOwn(f, k)), 'FIELDS')
    if (!fix) {
      if (end) {
        check(typeof f.reason === 'string' && Object.hasOwn(failure, f.reason) && fixes.length < 6 &&
          (f.reason === 'insufficient_samples') === (samples.length === 12), 'FINAL_REASON')
      }
      out[p + 2] = end ? failure[f.reason] : 1
      continue
    }
    validFix(f)
    if (end) {
      check(fixes.length >= 6, 'TOO_FEW')
      const best = representative(fixes)
      check(fixKeys.every(k => f[k] === best[k]), 'FINAL_POINT')
    } else {
      check(!fixes.length || fixes.at(-1).utc < f.utc, 'UTC_ORDER')
      fixes.push(f)
    }
    out[p + 2] = 2
    out.write(f.utc, p + 3, 14, 'ascii')
    out.writeInt32LE(f.lat_e6, p + 17); out.writeInt32LE(f.lon_e6, p + 21)
    out.writeUInt16LE(f.hdop_x100, p + 25); out[p + 27] = f.sats_used
  }
  return out
}

export { observation, fixKeys, integer }

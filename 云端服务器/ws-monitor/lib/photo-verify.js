// A3-Photo rc1. Only the short-lived worker imports the codec or sees pixels.
import { Worker, parentPort, workerData } from 'node:worker_threads'

function check (condition) {
  if (!condition) throw new Error('Invalid baseline JPEG')
}

// jpeg-js can skip extra entropy bytes, stop at an early marker or accept an
// overflowing AC run even with tolerantDecoding:false. Walk the actual MCU
// stream first, including byte stuffing, restart sequence and end padding.
function checkScan (data, pos, components, interval) {
  const cols = Math.ceil(160 / Math.max(...components.map(c => c.h)))
  const rows = Math.ceil(120 / Math.max(...components.map(c => c.v)))
  let bits = 0, value = 0, restart = 0
  function bit () {
    if (!bits) {
      value = data[pos++]
      check(value !== undefined && (value !== 255 || data[pos++] === 0))
      bits = 8
    }
    return (value >> --bits) & 1
  }
  function symbol (table) {
    let code = 0
    for (let n = 1; n <= 16; n++) {
      code = code * 2 + bit()
      const s = table.get((1 << n) + code)
      if (s !== undefined) return s
    }
    check(false)
  }
  function align () {
    while (bits) check(bit() === 1)
  }
  for (let i = 0; i < cols * rows; i++) {
    if (interval && i && i % interval === 0) {
      align()
      check(data[pos++] === 255 && data[pos++] === 0xd0 + (restart++ % 8))
    }
    for (const c of components) {
      for (let j = 0; j < c.h * c.v; j++) {
        for (let n = symbol(c.dc); n; n--) bit()
        let k = 1
        while (k < 64) {
          const ac = symbol(c.ac)
          if (!ac) break
          k += (ac >> 4) + 1
          check(k <= 64)
          for (let n = ac & 15; n; n--) bit()
        }
      }
    }
  }
  const aligned = !bits
  align()
  // jpeg-js 0.4.4 emits one stuffed all-ones fill byte on byte boundaries.
  if (aligned && data[pos] === 255 && data[pos + 1] === 0) pos += 2
  check(pos + 2 === data.length && data.readUInt16BE(pos) === 0xffd9)
}

function checkBaseline (data) {
  check(data.length <= 110528 && data.readUInt16BE(0) === 0xffd8)
  const components = new Map(), quant = new Set(), huffman = new Map()
  let pos = 2, interval = 0
  while (pos < data.length) {
    check(data[pos++] === 255)
    while (data[pos] === 255) pos++
    const marker = data[pos++]
    const size = data.readUInt16BE(pos)
    const end = pos + size
    pos += 2
    check(size >= 2 && end <= data.length)
    if ((marker >= 0xe0 && marker <= 0xef) || marker === 0xfe) {
      pos = end // APPn / COM payloads may themselves contain marker bytes.
    } else if (marker === 0xdb) {
      check(size > 2 && (size - 2) % 65 === 0)
      while (pos < end) {
        const id = data[pos++]
        check(id <= 3 && !data.subarray(pos, pos + 64).includes(0))
        quant.add(id)
        pos += 64
      }
    } else if (marker === 0xc4) {
      check(size > 2)
      while (pos < end) {
        const id = data[pos++]
        check([0, 1, 16, 17].includes(id) && pos + 16 <= end)
        const counts = data.subarray(pos, pos + 16)
        pos += 16
        const table = new Map()
        let code = 0
        for (let n = 1; n <= 16; n++) {
          code *= 2
          const count = counts[n - 1]
          check(code + count < (1 << n) && pos + count <= end)
          for (let i = 0; i < count; i++) {
            const s = data[pos++]
            check(id < 16 ? s <= 11 : s === 0 || s === 0xf0 || ((s & 15) >= 1 && (s & 15) <= 10))
            table.set((1 << n) + code++, s)
          }
        }
        check(table.size > 0 && table.size <= 256)
        huffman.set(id, table)
      }
    } else if (marker === 0xc0) {
      check(!components.size && data[pos++] === 8 && data.readUInt16BE(pos) === 960 && data.readUInt16BE(pos + 2) === 1280)
      pos += 4
      const count = data[pos++]
      check((count === 1 || count === 3) && size === 8 + 3 * count)
      let blocks = 0
      for (let i = 0; i < count; i++) {
        const id = data[pos++], sampling = data[pos++], q = data[pos++]
        const h = sampling >> 4, v = sampling & 15
        check(!components.has(id) && h >= 1 && h <= 4 && v >= 1 && v <= 4 && q <= 3)
        check(count !== 1 || sampling === 0x11)
        components.set(id, { h, v, q })
        blocks += h * v
      }
      check(blocks <= 10)
    } else if (marker === 0xdd) {
      check(size === 4)
      interval = data.readUInt16BE(pos)
      pos += 2
    } else if (marker === 0xda) {
      const count = data[pos++]
      check(count > 0 && count === components.size && size === 6 + 2 * count)
      const scan = []
      for (let i = 0; i < count; i++) {
        const c = components.get(data[pos++]), tables = data[pos++]
        check(c && !c.dc && quant.has(c.q))
        c.dc = huffman.get(tables >> 4)
        c.ac = huffman.get(16 + (tables & 15))
        check(c.dc && c.ac)
        scan.push(c)
      }
      check(data[pos++] === 0 && data[pos++] === 63 && data[pos++] === 0 && pos === end)
      return checkScan(data, pos, scan, interval)
    } else check(false)
    check(pos === end)
  }
  check(false)
}

function thumbnail (jpeg, original) {
  checkBaseline(original)
  const image = jpeg.decode(original, {
    tolerantDecoding: false, maxResolutionInMP: 1.23, maxMemoryUsageInMB: 64, formatAsRGBA: true
  })
  check(image.width === 1280 && image.height === 960 && image.data.length === 1280 * 960 * 4)
  const data = Buffer.alloc(320 * 240 * 4, 255)
  for (let y = 0; y < 960; y += 4) {
    for (let x = 0; x < 1280; x += 4) {
      for (let c = 0; c < 3; c++) {
        let sum = 0
        for (let dy = 0; dy < 4; dy++) {
          const p = ((y + dy) * 1280 + x) * 4 + c
          sum += image.data[p] + image.data[p + 4] + image.data[p + 8] + image.data[p + 12]
        }
        data[y * 320 + x + c] = Math.round(sum / 16)
      }
    }
  }
  return jpeg.encode({ width: 320, height: 240, data }, 80).data
}

if (parentPort && workerData?.task === 'a3-photo-verify') {
  const { default: jpeg } = await import('jpeg-js')
  try {
    parentPort.postMessage(thumbnail(jpeg, Buffer.from(workerData.data)))
  } catch {
    parentPort.postMessage(null)
  }
}

let active = 0
export async function verifyPhoto (data) {
  if (active >= 2) throw Object.assign(new Error('verify_busy'), { statusCode: 429, code: 'verify_busy' })
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { task: 'a3-photo-verify', data }, execArgv: [],
    resourceLimits: { maxOldGenerationSizeMb: 80, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 }
  })
  active++
  let timer
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('verify_timeout')), 10000)
      worker.once('error', reject)
      worker.once('exit', () => reject(new Error('verify_exit')))
      worker.once('message', result => result
        ? resolve(Buffer.from(result))
        : reject(Object.assign(new Error('invalid_jpeg'), { statusCode: 422, code: 'invalid_jpeg' })))
    })
  } finally {
    clearTimeout(timer)
    await worker.terminate()
    active--
  }
}

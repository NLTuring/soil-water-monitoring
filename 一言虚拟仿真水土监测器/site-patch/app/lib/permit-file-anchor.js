// The lab authority is a separate, pre-created file. A missing or malformed
// witness is a hard stop; startup never repairs it from the SQLite database.
import { openSync, closeSync, readFileSync, renameSync, unlinkSync, writeFileSync, lstatSync, chmodSync, fsyncSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { requireField as check } from './a3-codec.js'

function parse (text) {
  const value = JSON.parse(text)
  check(value?.version === 1 && value.tips && typeof value.tips === 'object' && !Array.isArray(value.tips), 'ANCHOR_FILE')
  for (const [id, tip] of Object.entries(value.tips)) {
    check(/^[A-Za-z0-9_-]{1,23}$/.test(id) && tip && Number.isSafeInteger(tip.revision) && tip.revision > 0 &&
      /^[a-f0-9]{64}$/.test(tip.digest), 'ANCHOR_FILE')
  }
  return value
}

export function createEmptyPermitAuthority (path) {
  const target = resolve(path)
  writeFileSync(target, '{"version":1,"tips":{}}\n', { flag: 'wx', mode: 0o600 })
  if (process.platform !== 'win32') chmodSync(target, 0o600)
  if (process.platform !== 'win32') {
    const fd = openSync(target, 'r')
    try { fsyncSync(fd) } finally { closeSync(fd) }
    syncDirectory(dirname(target))
  }
}

function syncDirectory (path) {
  if (process.platform === 'win32') return
  const fd = openSync(path, 'r')
  try { fsyncSync(fd) } finally { closeSync(fd) }
}

export class PermitFileAnchor {
  constructor (path) {
    this.path = resolve(path)
    this.lock = `${this.path}.lock`
    this.checkFile()
    parse(readFileSync(this.path, 'utf8'))
  }
  checkFile () {
    const stat = lstatSync(this.path)
    check(stat.isFile() && !stat.isSymbolicLink(), 'ANCHOR_FILE_TYPE')
    if (process.platform !== 'win32') check((stat.mode & 0o077) === 0, 'ANCHOR_FILE_MODE')
  }
  read (site) {
    this.checkFile()
    return structuredClone(parse(readFileSync(this.path, 'utf8')).tips[site] ?? null)
  }
  compareAndSet (site, prior, current) {
    let lockFd
    try { lockFd = openSync(this.lock, 'wx', 0o600) } catch (error) {
      if (error.code === 'EEXIST') return false
      throw error
    }
    const temporary = `${this.path}.${process.pid}.${randomUUID()}.tmp`
    let fileFd
    try {
      this.checkFile()
      const doc = parse(readFileSync(this.path, 'utf8'))
      if (JSON.stringify(doc.tips[site] ?? null) !== JSON.stringify(prior)) return false
      const next = { version: 1, tips: { ...doc.tips, [site]: structuredClone(current) } }
      writeFileSync(temporary, JSON.stringify(next) + '\n', { flag: 'wx', mode: 0o600 })
      if (process.platform !== 'win32') chmodSync(temporary, 0o600)
      if (process.platform !== 'win32') {
        fileFd = openSync(temporary, 'r')
        // Flush the new witness before atomically replacing the old one.
        fsyncSync(fileFd)
        closeSync(fileFd); fileFd = undefined
      }
      renameSync(temporary, this.path)
      syncDirectory(dirname(this.path))
      return true
    } catch (error) {
      if (fileFd !== undefined) closeSync(fileFd)
      try { unlinkSync(temporary) } catch {}
      throw error
    } finally {
      try { closeSync(lockFd) } catch {}
      try { unlinkSync(this.lock) } catch {}
    }
  }
}

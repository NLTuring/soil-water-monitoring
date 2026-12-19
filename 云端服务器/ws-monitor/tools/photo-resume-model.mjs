// Offline policy fixture. The real card and upload identity providers are not
// connected. A server-side completion and a device cursor commit are separate.
import { isDeepStrictEqual } from 'node:util'
import { photoSuccess } from '../lib/photo-response.js'

const check = (ok, why) => { if (!ok) throw new Error(why) }
const positiveId = n => Number.isInteger(n) && n > 0 && n <= 0xffffffff

function authorize (grant, meta, now) {
  check(grant?.allowed === true && grant.paused === false && !grant.revoked && positiveId(grant.generation) &&
    [now, grant.from, grant.until].every(Number.isSafeInteger) && grant.from >= 0 &&
    now >= grant.from && now < grant.until, 'MEDIA_HOLD')
  check(grant.site === meta.device_id && grant.media === meta.media_epoch && grant.quotaOK === true &&
    positiveId(grant.first) && positiveId(grant.last) && meta.photo_id >= grant.first &&
    meta.photo_id <= grant.last, 'MEDIA_SCOPE')
}

function canRead (card, meta) {
  check(card.writable && card.markersOK && card.cursorTrusted && card.originOK && card.originalOK &&
    card.site === meta.device_id && card.media === meta.media_epoch && card.next === meta.photo_id &&
    isDeepStrictEqual(card.index, meta), 'RECHECK_MEDIA')
  return card.exactK && card.synced && !card.active && !card.unconfirmed && !card.s1Pending &&
    card.remainingMs > 2000 && card.remainingMs < 0x80000000
}

export class PhotoResumeLab {
  constructor (photos, meta, clock) {
    this.photos = photos
    this.meta = structuredClone(meta)
    this.clock = clock
    this.connected = true
    this.deniedThrough = 0
    this.latest = null
    this.reset()
  }
  reset () {
    this.pending = null
    this.upload = null
    this.offset = 0
    this.recheckEnd = null
  }
  // grant contains only locally known updates. An unseen remote revocation
  // cannot be inferred from a 200. Only a new binding can extend this window.
  bind (session, grant) {
    this.reset()
    this.session = session
    this.grant = grant
    this.claim = { ...grant }
  }
  disconnect () {
    // A second loss during status must preserve the original uncertainty.
    this.recheckEnd ??= this.pending?.end ?? this.offset
    this.pending = null
    this.connected = false
  }
  // The caller has established a clean transport, not a new authorization.
  reconnected () { this.connected = true }
  allowed (card) {
    try {
      const now = this.clock(), g = this.grant
      // Retain a known revocation even across a new binding. A stale grant for
      // another volume cannot change this volume's authorization watermark.
      if (g?.revoked === true && g.site === this.meta.device_id && g.media === this.meta.media_epoch && positiveId(g.generation)) {
        this.deniedThrough = Math.max(this.deniedThrough, g.generation)
      }
      authorize(g, this.meta, now)
      check(this.claim?.generation === g.generation && this.session === card.session, 'OLD_SESSION')
      authorize(this.claim, this.meta, now)
      check(g.generation > this.deniedThrough && (!this.latest || g.generation >= this.latest.generation), 'STALE_GRANT')
      const prior = this.latest?.generation === g.generation ? this.latest : this.claim
      // Rebinding an existing generation can only narrow the original grant.
      this.latest = { generation: g.generation, until: Math.min(prior.until, g.until, this.claim.until),
        from: Math.max(prior.from, g.from, this.claim.from), first: Math.max(prior.first, g.first, this.claim.first),
        last: Math.min(prior.last, g.last, this.claim.last) }
      Object.assign(this.claim, this.latest)
      authorize(this.claim, this.meta, now)
      return canRead(card, this.meta)
    } catch (err) {
      if (err.message !== 'RECHECK_MEDIA') this.claim = null
      this.reset()
      throw err
    }
  }
  async request (card, op, block, digest) {
    const ready = this.allowed(card)
    check(!this.pending, 'PENDING')
    check(this.connected, 'CLEAN_CONNECTION_REQUIRED')
    if (!ready) return null
    if (this.recheckEnd !== null) check(op === (this.upload ? 'status' : 'init'), 'RECHECK_REQUIRED')
    check(['init', 'status', 'chunk', 'complete'].includes(op) && (op === 'init' || this.upload), 'INIT_REQUIRED')
    const end = op === 'chunk' ? Math.min(this.meta.bytes, this.offset + this.meta.chunk_bytes) : this.offset
    const ticket = { op, session: this.session, generation: this.claim.generation, upload: this.upload, end }
    this.pending = ticket
    try {
      const m = this.meta, args = op === 'init' ? [m] : op === 'chunk' ? [this.upload, this.offset, block, digest] : [this.upload]
      const reply = await this.photos[op](m.device_id, ...args)
      check(this.pending === ticket, 'STALE_TICKET')
      this.allowed(card)
      ticket.reply = reply
      return ticket
    } catch (err) {
      if (this.pending === ticket) {
        if (err.statusCode) this.reset()
        else this.disconnect()
      }
      throw err
    }
  }
  receive (card, ticket) {
    check(ticket && ticket === this.pending && ticket.session === this.session &&
      ticket.generation === this.claim.generation, 'STALE_TICKET')
    if (!this.allowed(card)) return 'defer'
    const { op, reply, upload, end } = ticket
    const m = this.meta
    const result = photoSuccess(op, reply, m.device_id, upload)
    if (![200, 202].includes(result.status) || reply.bytes !== m.bytes) {
      this.disconnect(); throw new Error('BAD_RECEIPT')
    }
    this.pending = null
    if (op !== 'init' && reply.next_offset !== end && reply.next_offset !== this.recheckEnd) {
      this.recheckEnd ??= end
      throw new Error('OFFSET_RECHECK')
    }
    this.recheckEnd = null
    if (reply.state === 'complete') {
      if (!isDeepStrictEqual(reply, { ...m, upload_id: reply.upload_id, next_offset: m.bytes, state: 'complete' })) {
        this.reset(); throw new Error('IDENTITY_CONFLICT')
      }
      card.commit(m.photo_id)
      this.reset()
    } else {
      this.upload = reply.upload_id
      this.offset = reply.next_offset
    }
    return reply.state
  }
}

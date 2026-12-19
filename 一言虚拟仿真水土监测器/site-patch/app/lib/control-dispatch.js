import { ActionControl } from './action-control.js'
import { PermitControl } from './permit-control.js'

// Reopening a migrated database without the enrollment or its authority must
// not silently select the legacy controller. No production configuration switch.
export function createControl (store, options, now = Date.now) {
  const migrated = store.db.prepare("SELECT 1 FROM sqlite_schema WHERE name='r2_permit_station'").get()
  const Controller = options.permits || migrated ? PermitControl : ActionControl
  const control = new Controller(store.db, { keyFor: options.keyFor, challenge: options.challenge, now,
    monotonic: options.monotonic, permits: options.permits })
  if (control.ledger) store.permitLedger = control.ledger
  return control
}

// Only dedicated R2 entry points pass these options. server.js
// cannot activate the candidate by setting a property in a JSON file.
export function controlDispatch (aedes, stations, store, options, now, log) {
  const control = options.preparedControl ?? createControl(store, options, now)
  if (control.db !== store.db) throw new Error("R2 store mismatch")
  if (control.ledger) {
    for (const id of control.ledger.sites) {
      if (!control.ledger.station(id)) {
        const enrollment = options.permits?.enrollments?.[id]
        if (!enrollment) throw new Error(`missing initial R2 enrollment for ${id}`)
        control.ledger.enroll(id, enrollment)
      }
    }
  }
  const queue = controlQueue(control, (packet, done) => aedes.publish(packet, done), log)
  aedes.on('clientReady', client => {
    const account = client.wsAccount
    if (account?.kind !== 'device') return
    const id = account.publish.values().next().value
    const station = stations.list().find(s => s.id === id)
    if (!station || !options.keyFor(id)) return
    try { queue.attach(id, client, station.down) } catch { log('R2 control disabled for connection') }
  })
  aedes.on('clientDisconnect', queue.detach)
  const timer = setInterval(() => queue.tick(now()), 500).unref()
  return {
    control, photos: options.photos, kick: queue.kick, receive: queue.receive,
    close () { clearInterval(timer); queue.close() }
  }
}

// The queue itself owns neither a listener nor a timer. A completion callback
// only advances the current peer, never a replacement for the same station.
export function controlQueue (control, publish, log) {
  const peers = new Map()
  let closed = false
  function drop (peer) {
    if (peers.get(peer.id) !== peer) return
    peers.delete(peer.id)
    try { control.disconnect(peer.id, peer.client) } catch { log('R2 disconnect failed') }
  }
  function pump (p) {
    if (closed || peers.get(p.id) !== p || p.sending) return
    let frame
    try {
      while (p.replies.length) {
        const item = p.replies.shift()
        const link = control.session(p.id)
        if (!link || item.salt !== link.salt) continue
        // A prior publish can finish after this station was quarantined.
        if (control.canPublishReply && !control.canPublishReply(link, item.frame)) continue
        frame = item.frame
        break
      }
      if (!frame) frame = control.next(p.id)
    } catch { log('R2 scheduler unavailable'); return }
    if (!frame) return
    p.sending = true
    publish({ topic: p.down, qos: 1, retain: false, payload: Buffer.from(frame) }, err => {
      p.sending = false
      if (err) log('R2 delivery uncertain')
      else pump(p)
    })
  }
  function kick (id) { const p = peers.get(id); if (p) pump(p) }
  return {
    kick,
    attach (id, client, down) {
      if (closed) return
      control.connect(id, client)
      peers.set(id, { id, client, down, replies: [], sending: false })
    },
    detach (client) {
      for (const peer of peers.values()) if (peer.client === client) drop(peer)
    },
    tick (now) {
      for (const p of peers.values()) {
        try {
          const probe = control.proof(p.id)
          if (p.replies.length || control.active(p.id) || (probe && probe.verified == null && now - probe.issued >= 10000)) pump(p)
        } catch { log('R2 schedule failed') }
      }
    },
    receive (client, id, packet) {
      const p = peers.get(id)
      if (!p || p.client !== client || packet.retain || packet.qos !== 1 || p.replies.length >= 8) return
      const old = control.session(id)?.salt
      const result = control.receive(id, packet.payload.toString('utf8'), client)
      const salt = control.session(id)?.salt
      if (old !== salt) p.replies.length = 0
      if (result) p.replies.push({ salt, frame: result })
      pump(p)
    },
    close () {
      closed = true
      for (const p of peers.values()) drop(p)
    }
  }
}

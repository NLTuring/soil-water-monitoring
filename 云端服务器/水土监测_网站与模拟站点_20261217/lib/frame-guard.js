// Sits between the TCP socket and aedes. mqtt-packet buffers a whole packet
// before parsing it, so a peer that announces a 256 MB packet could grow the
// heap until systemd kills the service. This duplex follows the MQTT fixed
// header (type byte + 1..4 byte remaining length) and destroys the connection
// as soon as a packet announces more than maxPacket bytes. Bytes are passed
// through unchanged.
import { Duplex } from 'node:stream'

export class FrameGuard extends Duplex {
  constructor (socket, maxPacket) {
    super({ allowHalfOpen: false })
    this.socket = socket
    this.maxPacket = maxPacket
    this.remoteAddress = socket.remoteAddress
    this.remotePort = socket.remotePort
    this._state = 'header' // header | length | body
    this._length = 0
    this._multiplier = 1
    this._lengthBytes = 0
    this._left = 0

    socket.on('data', (chunk) => {
      const err = this._scan(chunk)
      if (err) {
        this.emit('oversize', err)
        this.destroy()
        return
      }
      if (!this.push(chunk)) socket.pause()
    })
    socket.on('end', () => this.push(null))
    socket.on('error', (err) => this.destroy(err))
    socket.on('close', () => this.destroy())
  }

  _scan (chunk) {
    let i = 0
    while (i < chunk.length) {
      if (this._state === 'header') {
        i++
        this._state = 'length'
        this._length = 0
        this._multiplier = 1
        this._lengthBytes = 0
      } else if (this._state === 'length') {
        const b = chunk[i++]
        this._length += (b & 0x7f) * this._multiplier
        this._multiplier *= 128
        this._lengthBytes++
        if (b & 0x80) {
          if (this._lengthBytes >= 4) return new Error('malformed remaining length')
          continue
        }
        if (this._length + 1 + this._lengthBytes > this.maxPacket) {
          return new Error(`packet of ${this._length} bytes exceeds ${this.maxPacket}`)
        }
        this._left = this._length
        this._state = this._left > 0 ? 'body' : 'header'
      } else {
        const take = Math.min(this._left, chunk.length - i)
        i += take
        this._left -= take
        if (this._left === 0) this._state = 'header'
      }
    }
    return null
  }

  _read () {
    this.socket.resume()
  }

  _write (chunk, encoding, callback) {
    if (this.socket.destroyed) return callback(new Error('socket closed'))
    this.socket.write(chunk, encoding, callback)
  }

  _final (callback) {
    this.socket.end(callback)
  }

  _destroy (err, callback) {
    this.socket.destroy()
    callback(err)
  }
}

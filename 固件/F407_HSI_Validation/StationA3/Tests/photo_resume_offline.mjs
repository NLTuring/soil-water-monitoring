// This exact file suite needs fsync and worker threads. It exercises the
// in-memory handler only. Any attempt to start a service must fail the run.
import { Server, Socket } from 'node:net'
import { Socket as UDP } from 'node:dgram'
import { syncBuiltinESMExports } from 'node:module'

const denied = () => {
  process.exitCode = 1
  throw new Error('network disabled in offline file test')
}
Server.prototype.listen = denied
Socket.prototype.connect = denied
UDP.prototype.bind = denied
UDP.prototype.send = denied
globalThis.fetch = denied
syncBuiltinESMExports()
await import('../../../../云端服务器/ws-monitor/test/photo-resume-model.test.js')

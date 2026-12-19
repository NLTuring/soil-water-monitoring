import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { hashPassword, verifyPassword } from '../lib/auth.js'
import { webRole } from '../lib/config.js'
import { createEmptyPermitAuthority, PermitFileAnchor } from '../lib/permit-file-anchor.js'
import { buildPublicConfig, preflightPublic, registerFreshSite, openRegisteredStore } from '../tools/r2-public-candidate.mjs'

const random = n => randomBytes(n).toString('hex')
const approved = { approved: true }
function fixture (t) {
  const root = mkdtempSync(join(tmpdir(), 'r2-password-rotation-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }))
  const path = name => join(root, name)
  const databaseDirectory = path('r2-public-data'), authorityDirectory = path('r2-authority-data')
  for (const directory of [databaseDirectory, authorityDirectory]) mkdirSync(directory, { mode: 0o700 })
  const hostName = 'mqtt.fixture.invalid'
  const openssl = (...args) => execFileSync('openssl', args, { cwd: root, stdio: 'pipe' })
  openssl('req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-days', '1',
    '-subj', '/CN=Fixture CA', '-addext', 'basicConstraints=critical,CA:TRUE', '-keyout', 'ca.key', '-out', 'ca.pem')
  openssl('req', '-new', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes', '-subj', `/CN=${hostName}`,
    '-keyout', 'server.key', '-out', 'server.csr')
  writeFileSync(path('extensions'), `subjectAltName=DNS:${hostName}\nextendedKeyUsage=serverAuth\n`)
  openssl('x509', '-req', '-days', '1', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial',
    '-extfile', 'extensions', '-out', 'server.pem')
  if (process.platform !== 'win32') for (const file of ['ca.pem', 'server.pem', 'server.key']) chmodSync(path(file), 0o600)
  const input = { enabled: true, transport: 'public-tls', offlineOnly: true, freshSiteConfirmed: true,
    suffix: 'fieldtest', deviceId: 'ws_dev_fieldtest', hostName, bindAddress: '0.0.0.0', mqttPort: 8883, webPort: 13381,
    databaseDirectory, authorityDirectory, serverCertFile: path('server.pem'), serverKeyFile: path('server.key'), deviceCaFile: path('ca.pem'),
    epoch: random(16), generation: 7, mask: 3, commandHigh: 0, permitHigh: 0, controlKey: random(32),
    devicePassword: random(16), webUser: 'operator', webPassword: random(16),
    simulationDb: path('simulation-data/simulation.sqlite') }
  return { path, input }
}

test('password rotation preserves original station binding, ledger, authority and watermarks across reopen', async t => {
  const { path, input } = fixture(t), config = buildPublicConfig(input), id = input.deviceId
  registerFreshSite(config, approved)
  const originalBinding = new DatabaseSync(config.db, { readOnly: true })
  const binding = originalBinding.prepare("SELECT detail FROM r2_audit WHERE device=? AND event='public_identity'").get(id).detail
  const before = originalBinding.prepare('SELECT revision,digest,epoch,generation,mask,command_floor,cursor FROM r2_permit_station WHERE device=?').get(id)
  originalBinding.close()
  const tip = new PermitFileAnchor(config.publicR2.authorityFile).read(id)
  const dbBefore = readFileSync(config.db), authorityBefore = readFileSync(config.publicR2.authorityFile)
  const oldPassword = input.devicePassword, newPassword = random(24)
  config.devices[0].passwordHash = hashPassword(newPassword)
  config.publicR2.credentialBinding = binding
  const directory = path('private-packages')
  mkdirSync(directory, { mode: 0o700 })
  const packageFile = join(directory, 'device.json')
  writeFileSync(packageFile, JSON.stringify({ device_id: id, client_id: config.devices[0].clientId, password: oldPassword }), { mode: 0o600 })
  const device = JSON.parse(readFileSync(packageFile, 'utf8'))
  device.password = newPassword
  writeFileSync(packageFile, JSON.stringify(device), { mode: 0o600 })
  assert.equal(preflightPublic(config).databaseState, 'registered')
  assert.equal(await verifyPassword(newPassword, config.devices[0].passwordHash), true)
  assert.equal(await verifyPassword(oldPassword, config.devices[0].passwordHash), false)
  assert.deepEqual(new PermitFileAnchor(config.publicR2.authorityFile).read(id), tip)
  assert.deepEqual(readFileSync(config.db), dbBefore)
  assert.deepEqual(readFileSync(config.publicR2.authorityFile), authorityBefore)
  const dbAfter = new DatabaseSync(config.db, { readOnly: true })
  const after = dbAfter.prepare('SELECT revision,digest,epoch,generation,mask,command_floor,cursor FROM r2_permit_station WHERE device=?').get(id)
  assert.deepEqual(after, before)
  dbAfter.close()
  const reopened = openRegisteredStore(config)
  assert.equal(reopened.publicTls.control.preparedControl.ledger.station(id).revision, before.revision)
  reopened.store.close()
})

test('R2 candidate config preserves exact station rights for a simulator-only account', t => {
  const { input } = fixture(t), config = buildPublicConfig(input)
  assert.equal(config.web.unifiedUi, true)
  assert.equal(config.web.simulationDb, input.simulationDb)
  assert.deepEqual(config.web.users.map(u => [u.username, u.role]), [['operator', 'simulator']])
  assert.deepEqual(config.web.users[0].r2, { [input.deviceId]: ['view', 'control', 'configure'] })
  assert.equal(webRole(config.web.users[0]), 'viewer')
  assert.equal(JSON.stringify(config).includes(input.webPassword), false)
  assert.equal(config.web.users.some(u => u.role === 'admin'), false)
})

test('edited immutable identity binding still fails closed', t => {
  const { input } = fixture(t), config = buildPublicConfig(input)
  registerFreshSite(config, approved)
  config.publicR2.credentialBinding = '00'.repeat(32)
  assert.throws(() => preflightPublic(config), /registration or authority mismatch/)
})

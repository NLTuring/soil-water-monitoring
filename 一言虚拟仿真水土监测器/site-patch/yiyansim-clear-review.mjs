// 清除某个站点的许可复核标记（review），通过账本事务写入并同步独立锚点，保留审计。
// 用法：node tools/yiyansim-clear-review.mjs <配置> <站点ID> <原因>
import { readFileSync } from 'node:fs'
import { Store } from '../lib/store.js'
import { createControl } from '../lib/control-dispatch.js'
import { PermitFileAnchor } from '../lib/permit-file-anchor.js'

const [configPath, id, reason] = process.argv.slice(2)
if (!configPath || !id || !reason) { console.error('usage: <config> <siteId> <reason>'); process.exit(2) }
const config = JSON.parse(readFileSync(configPath, 'utf8'))
const p = config.publicR2
const sites = p.sites || [{ id: p.id, controlKey: p.controlKey }]
const keys = new Map(sites.map(s => [s.id, Buffer.from(s.controlKey, 'hex')]))
const control = { keyFor: x => keys.get(x) ?? null, permits: { sites: sites.map(s => s.id) } }
control.permits.anchor = new PermitFileAnchor(p.authorityFile)
const store = new Store(config.db)
try {
  const c = createControl(store, control)
  c.ledger.verify(id)
  const before = c.ledger.station(id)
  if (!before.review) { console.log('no review to clear'); process.exit(0) }
  c.ledger.transact(id, () => {
    c.run('UPDATE r2_permit_station SET review=NULL WHERE device=?', id)
    c.audit(id, 'server', null, 'review_cleared', reason)
  })
  c.ledger.verify(id)
  console.log(`cleared review=${before.review}; revision ${before.revision} -> ${c.ledger.station(id).revision}`)
} finally {
  store.close()
}

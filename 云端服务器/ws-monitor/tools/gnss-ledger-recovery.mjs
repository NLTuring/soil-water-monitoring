// Synthetic in-memory recovery only. The caller supplies an independently
// retained digest of the *latest* trusted image, not a sidecar from an old copy.
import { DatabaseSync } from 'node:sqlite'
import { hash } from 'node:crypto'

function requireReview (condition) {
  if (!condition) throw new Error('REVIEW')
}

export function checkLedger (db) {
  requireReview(db.prepare('PRAGMA database_list').all().every(r => !r.file))
  requireReview(db.prepare('PRAGMA integrity_check').get().integrity_check === 'ok')
  requireReview(!db.prepare('PRAGMA foreign_key_check').get())
  const invalid = sql => db.prepare(`SELECT 1 FROM ${sql} LIMIT 1`).get()
  requireReview(!invalid(`station WHERE reviewed IS NOT 1 OR typeof(cursor)!='integer' OR cursor NOT BETWEEN 1 AND 4294967296`))
  requireReview(!invalid(`numbers n LEFT JOIN station s ON s.id=n.site
    WHERE s.id IS NULL OR typeof(n.n)!='integer' OR n.n NOT BETWEEN 1 AND 4294967295`))
  requireReview(!invalid(`orders o LEFT JOIN station s ON s.id=o.site WHERE s.id IS NULL OR
    typeof(o.cmd)!='integer' OR o.cmd NOT BETWEEN 1 AND 4294967295 OR
    typeof(o.expiry)!='integer' OR o.expiry NOT BETWEEN 1 AND 4294967295`))
  requireReview(!invalid(`grants g LEFT JOIN station s ON s.id=g.site
    LEFT JOIN numbers h ON h.site=g.site AND h.n=g.n
    LEFT JOIN orders o ON o.site=g.site AND o.epoch=g.epoch AND o.cmd=g.cmd
    WHERE s.id IS NULL OR g.status IS NULL OR g.status NOT IN (1,2,3)
      OR typeof(g.local)!='integer' OR g.local NOT BETWEEN 1 AND 4294967294
      OR (g.n IS NULL AND g.status!=3) OR (g.n IS NOT NULL AND (h.n IS NULL OR s.cursor<=g.n))
      OR (g.cmd IS NOT NULL AND o.cmd IS NULL)`))
  for (const { epoch } of db.prepare('SELECT epoch FROM station UNION SELECT epoch FROM grants UNION SELECT epoch FROM orders').iterate()) {
    requireReview(typeof epoch === 'string' && /^[a-f0-9]{32}$/.test(epoch) && !/^0+$/.test(epoch))
  }
  for (const { fingerprint } of db.prepare('SELECT fingerprint FROM grants').iterate()) {
    requireReview(typeof fingerprint === 'string' && /^[a-f0-9]{64}$/.test(fingerprint))
  }
  // An image from the integrated lab must keep the sent L and its original
  // expiry together with the permit. Check both directions before retirement.
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='r2_command'").get()) {
    requireReview(!invalid(`orders o LEFT JOIN r2_command c ON c.device=o.site AND c.epoch=o.epoch AND c.command_id=o.cmd
      WHERE c.sent_at IS NULL OR c.expiry IS NOT o.expiry OR json_extract(c.params,'$.op') IS NOT 'L'
        OR NOT EXISTS (SELECT 1 FROM r2_audit a WHERE a.device=c.device AND a.request=c.request AND a.event='sent')`))
    requireReview(!invalid(`r2_command c JOIN station s ON s.id=c.device AND s.epoch=c.epoch
      LEFT JOIN orders o ON o.site=c.device AND o.epoch=c.epoch AND o.cmd=c.command_id
      LEFT JOIN grants g ON g.site=c.device AND g.epoch=c.epoch AND g.cmd=c.command_id
      WHERE c.sent_at IS NOT NULL AND json_extract(c.params,'$.op')='L' AND
        (o.cmd IS NULL OR (c.event_id IS NOT NULL AND
          (g.status IS NOT 2 OR c.event_id!=printf('%08x-1',g.n))))`))
  }
}

export function ledgerSnapshot (db) {
  requireReview(!db.isTransaction)
  checkLedger(db)
  const image = db.serialize()
  return { image, witness: hash('sha256', image) }
}

export function restoreLedger (image, latestWitness) {
  requireReview(image instanceof Uint8Array && hash('sha256', image) === latestWitness)
  const db = new DatabaseSync(':memory:')
  try {
    db.deserialize(image)
    db.exec('PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL')
    checkLedger(db)
    return db
  } catch {
    db.close()
    throw new Error('REVIEW')
  }
}

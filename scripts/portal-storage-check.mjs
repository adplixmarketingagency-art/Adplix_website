import assert from 'node:assert/strict'

// A preview or an unrelated origin must never trigger a production D1 query.
export const productionOrigins = new Set([
  'https://adplixmedia.in',
  'https://withered-pine-ee0b.adplixmarketingagency.workers.dev',
])

// Return schema flags and migration filenames only, even on the legacy database.
export const storageCheckSql = `SELECT
  EXISTS (SELECT 1 FROM portal_state WHERE id = 1 AND json_extract(document, '$.schema') = 2) AS schema_ready,
  EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'portal_records') AS records_ready,
  EXISTS (SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = 'portal_records'
          AND name = 'portal_attendance_day' AND sql LIKE 'CREATE UNIQUE INDEX %') AS attendance_ready,
  (SELECT json_group_array(name) FROM d1_migrations) AS applied`

export function assertPortalStorage(row, migrationFiles) {
  assert.ok(row, 'D1 returned no storage metadata.')
  const applied = new Set(JSON.parse(row.applied))
  const pending = migrationFiles.filter((name) => name.endsWith('.sql') && !applied.has(name))
  assert.ok(!pending.length, `Pending D1 migrations include ${pending.join(', ')}. Review the portal upgrade guide.`)
  assert.equal(row.schema_ready, 1, 'The portal requires schema 2. Never bootstrap an existing portal.')
  assert.equal(row.records_ready, 1, 'Missing portal_records table.')
  assert.equal(row.attendance_ready, 1, 'Missing unique daily attendance index.')
}

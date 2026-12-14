// Offline operator command. Requires PORTAL_ADMIN_NAME, PORTAL_ADMIN_EMPLOYEE_ID,
// PORTAL_ADMIN_EMAIL and PORTAL_ADMIN_PASSWORD in the process environment.
// Apply migrations first, then execute the generated SQL with wrangler d1 execute.
import { mkdir, writeFile } from 'node:fs/promises'
import { hashPassword, normalizeEmail } from '../src/portal/auth.mjs'

const {
  PORTAL_ADMIN_NAME: name,
  PORTAL_ADMIN_EMPLOYEE_ID: employeeId,
  PORTAL_ADMIN_EMAIL: rawEmail,
  PORTAL_ADMIN_PASSWORD: password,
} = process.env
const email = normalizeEmail(rawEmail)
if (
  !name?.trim() ||
  name.length > 120 ||
  !employeeId?.trim() ||
  employeeId.length > 80 ||
  !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
  email.length > 254 ||
  !password
) {
  throw new Error(
    'Provide valid PORTAL_ADMIN_NAME, PORTAL_ADMIN_EMPLOYEE_ID, PORTAL_ADMIN_EMAIL, PORTAL_ADMIN_PASSWORD environment variables.',
  )
}
const account = {
  id: crypto.randomUUID(),
  name: name.trim(),
  employeeId: employeeId.trim(),
  email,
  role: 'Admin',
  jobFunctions: [],
  profile: {},
  passwordHash: await hashPassword(password),
  mustChangePassword: true,
  active: true,
  credentialVersion: 0,
  createdAt: new Date().toISOString(),
  deactivatedAt: null,
}
// The initial schema-2 revision is one. Seed the account and audit entry in
// one statement only if this is still a completely empty database.
const audit = {
  id: crypto.randomUUID(),
  actorId: account.id,
  action: 'admin.bootstrap',
  at: account.createdAt,
  subjectId: account.id,
}
const literal = (value) => `'${JSON.stringify(value).replaceAll("'", "''")}'`
const sql = `-- Private one-time bootstrap. Require exactly two inserted rows.
INSERT INTO portal_records(collection, body)
SELECT collection, body FROM (SELECT 'users' AS collection, ${literal(account)} AS body UNION ALL SELECT 'audit', ${literal(audit)})
WHERE EXISTS (SELECT 1 FROM portal_state WHERE id = 1 AND revision = 1 AND json_extract(document, '$.schema') = 2)
AND NOT EXISTS (SELECT 1 FROM portal_records);\n`
await mkdir('.portal-local', { recursive: true, mode: 0o700 })
await writeFile('.portal-local/admin-bootstrap.sql', sql, { flag: 'wx', mode: 0o600 })
console.info(
  'Private bootstrap SQL created at .portal-local/admin-bootstrap.sql. Apply only to the intended migrated D1 database.',
)

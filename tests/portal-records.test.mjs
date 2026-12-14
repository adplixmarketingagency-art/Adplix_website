import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { execFileSync } from 'node:child_process'
import { strFromU8, unzipSync } from 'fflate'
import { Miniflare, convertV4MiniflareOptions } from 'miniflare'
import { assertPortalStorage, storageCheckSql } from '../scripts/portal-storage-check.mjs'
import { handlePortalApi, sendTaskDeadlineReminders } from '../src/portal/api.mjs'
import { buildLiveAttendance } from '../src/portal/analytics.mjs'
import { hashPassword, tokenHash } from '../src/portal/auth.mjs'
import { businessDate } from '../src/portal/domain.mjs'
import { commitRecords, readRecords } from '../src/portal/records.mjs'
import { issueSession, mutate, readState } from '../src/portal/store.mjs'
import { fakePortalPasswords } from './support/portal-passwords.mjs'

const password = 'Synthetic-migration-123!'
const passwordHash = await hashPassword(password)
const employee = {
  id: 'employee',
  employeeId: 'E1',
  role: 'Employee',
  name: 'Synthetic',
  email: 'member@example.test',
  active: true,
  credentialVersion: 0,
  passwordHash,
}
const admin = { ...employee, id: 'admin', employeeId: 'A1', email: 'admin@example.test', role: 'Admin', name: 'Admin' }
const migration = async (db, name) => {
  const sql = await readFile(new URL(`../migrations/${name}.sql`, import.meta.url), 'utf8')
  const statements = sql
    .replace(/^--.*$/gm, '')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean)
  return db.batch(statements.map((statement) => db.prepare(statement)))
}
async function fixture(t) {
  const mf = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          name: 'records',
          modules: true,
          script: 'export default {fetch(){return new Response()}}',
          compatibilityDate: '2026-09-12',
          d1Databases: ['PORTAL_DB'],
        },
      ],
    }),
  )
  t.after(() => mf.dispose())
  const db = await mf.getD1Database('PORTAL_DB')
  await migration(db, '0001_portal')
  const env = { PORTAL_DB: db, PORTAL_PASSWORDS: fakePortalPasswords() }
  const origin = 'https://portal.test'
  const call = (path, body, headers) =>
    handlePortalApi(
      new Request(`${origin}/api/portal/${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { Origin: origin, ...headers },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
      env,
    )
  const login = (headers) => call('login', { email: employee.email, password }, headers)
  const seed = (state) =>
    db.prepare('UPDATE portal_state SET revision = 42, document = ? WHERE id = 1').bind(JSON.stringify(state)).run()
  const migrate = () => migration(db, '0002_portal_records')
  const saved = async () => (await readRecords(db, { view: 'full' })).state
  const metadata = () => db.prepare('SELECT revision, document FROM portal_state WHERE id = 1').first()
  return { db, env, call, login, seed, migrate, saved, metadata }
}

function largeState() {
  const rows = (count, callback) => Array.from({ length: count }, (_, i) => ({ id: `record-${i}`, ...callback(i) }))
  const state = {
    schema: 1,
    users: [
      employee,
      ...rows(10, (i) => ({ name: `Person ${i}`, role: 'Admin', active: true, email: `person${i}@example.test` })),
    ],
    registrations: rows(4, (i) => ({ status: 'Pending', email: `pending${i}@example.test`, passwordHash })),
    clients: rows(18, (i) => ({ name: `Client ${i}`, active: true })),
    targets: rows(9, () => ({ month: '2026-12' })),
    calendarEvents: rows(4, () => ({ date: '2026-12-14' })),
    tasks: rows(305, (i) => ({
      state: i < 6 ? 'Assigned' : 'Approved',
      title: `Task ${i}`,
      assigneeId: 'employee',
      description: 'x'.repeat(1120),
      deadline: '2020-01-01T00:00:00Z',
      createdAt: '2019-01-01T00:00:00Z',
      intervals: [],
      events: [],
    })),
    updates: [],
    absences: rows(6, () => ({
      employeeId: 'other',
      kind: 'leave',
      start: '2021-01-01',
      end: '2021-01-02',
      status: 'Approved',
    })),
    notes: [],
    notifications: rows(1736, (i) => ({
      employeeId: i === 0 ? 'employee' : 'other',
      title: `Message ${i}`,
      text: 'x'.repeat(281),
    })),
    audit: rows(1925, () => ({ action: 'test', text: 'x'.repeat(145) })),
    loginRecords: rows(314, (i) => ({
      employeeId: 'employee',
      date: businessDate(Date.UTC(2020, 0, i + 1)),
      firstLoginAt: new Date(Date.UTC(2020, 0, i + 1)).toISOString(),
    })),
    subscriptions: Array.from({ length: 6 }, (_, i) => ({
      employeeId: i === 1 ? 'employee' : 'other',
      deviceHash: tokenHash(i < 2 ? 'a'.repeat(32) : String(i)),
      subscription: { endpoint: `test-${i}` },
    })),
  }
  state.audit[0].padding = ''
  state.audit[0].padding = 'x'.repeat(1_499_869 - Buffer.byteLength(JSON.stringify(state)))
  return state
}

test('deployment verification rejects old or incomplete portal storage without changing it', async (t) => {
  const { db, migrate, metadata } = await fixture(t)
  const files = ['0001_portal.sql', '0002_portal_records.sql']
  const check = async () => assertPortalStorage(await db.prepare(storageCheckSql).first(), files)
  await db.prepare('CREATE TABLE d1_migrations (name TEXT PRIMARY KEY)').run()
  await db.prepare("INSERT INTO d1_migrations VALUES ('0001_portal.sql')").run()
  const before = await metadata()
  await assert.rejects(check, /0002_portal_records.sql/)
  assert.deepEqual(await metadata(), before)
  await migrate()
  await assert.rejects(check, /0002_portal_records.sql/)
  await db.prepare("INSERT INTO d1_migrations VALUES ('0002_portal_records.sql')").run()
  const migrated = await metadata()
  await check()
  assert.deepEqual(await metadata(), migrated)
  const row = await db.prepare(storageCheckSql).first()
  assert.throws(() => assertPortalStorage(row, [...files, '0003_future.sql']), /0003_future.sql/)
  assert.throws(() => assertPortalStorage({ ...row, schema_ready: 0 }, files), /schema 2/)
  await db.prepare('DROP INDEX portal_attendance_day').run()
  await assert.rejects(check, /unique daily attendance index/)
  await db.prepare('DROP TABLE portal_records').run()
  await assert.rejects(check, /portal_records table/)
})

test('D1 migrates a full portal without loss, then accepts concurrent logins and keeps the inbox private', async (t) => {
  const f = await fixture(t),
    state = largeState()
  await f.seed(state)
  const oldSession = await issueSession(f.db, employee)
  const rejected = await f.login()
  assert.equal(rejected.status, 409)
  assert.equal((await rejected.json()).error, 'Portal storage limit reached.')
  const results = await f.migrate()
  t.diagnostic(
    `Local migration wrote ${results.reduce((sum, r) => sum + r.meta.rows_written, 0)} rows including indexes`,
  )
  assert.deepEqual(await f.metadata(), { revision: 43, document: '{"schema":2}' })
  assert.deepEqual(await f.saved(), { ...state, schema: 2 })
  assert.equal((await f.call('session', undefined, { Cookie: `portal_session=${oldSession.token}` })).status, 200)
  const reads = []
  const measured = {
    prepare: (sql) => f.db.prepare(sql),
    batch: async (statements) => {
      const results = await f.db.batch(statements)
      reads.push(results.reduce((sum, r) => sum + r.meta.rows_read, 0))
      return results
    },
  }
  f.env.PORTAL_DB = measured
  const headers = { Cookie: `portal_push_device=${'a'.repeat(32)}` }
  const logins = await Promise.all([f.login(headers), f.login(headers)])
  for (const result of logins) assert.equal(result.status, 200, await result.clone().text())
  assert.ok(
    reads.every((n) => n < 50),
    `Unexpected login scans ${reads}`,
  )
  const after = await f.saved()
  const first = after.loginRecords.at(-1)
  assert.equal(first.date, businessDate())
  assert.equal(first.employeeId, employee.id)
  assert.deepEqual(after, {
    ...state,
    schema: 2,
    subscriptions: state.subscriptions.slice(1),
    loginRecords: [...state.loginRecords, first],
  })
  const auth = { Cookie: logins[0].headers.get('set-cookie').split(';')[0] }
  const snapshot = await (await f.call('snapshot', undefined, auth)).json()
  assert.equal(snapshot.tasks.length, 305)
  assert.deepEqual(
    snapshot.notifications.map((row) => row.id),
    ['record-0'],
  )
  assert.equal(snapshot.revision, 44)
  const poll = await (
    await f.call('snapshot', undefined, { ...auth, 'X-Portal-Revision': `${snapshot.revision}:${employee.id}` })
  ).json()
  assert.equal(poll.partial, true)
  assert.equal(poll.tasks.length, 6)
  assert.deepEqual(poll.employees, [])
  assert.equal(poll.notifications, undefined)
  assert.ok(reads.at(-1) < 60, `Polling scanned ${reads.at(-1)} rows`)
  t.diagnostic(`Unchanged workspace poll read ${reads.at(-1)} rows in the records batch`)
  await sendTaskDeadlineReminders(f.env)
  assert.ok(reads.at(-1) < 60)
  assert.equal((await f.metadata()).revision, 44, 'an idle cron tick does not invalidate snapshots')
  await mutate(f.db, (s) => s.audit.push({ id: 'new', action: 'test', text: 'y'.repeat(2000) }))
  const refreshed = await (
    await f.call('snapshot', undefined, { ...auth, 'X-Portal-Revision': `44:${employee.id}` })
  ).json()
  assert.equal(refreshed.revision, 45)
  assert.equal(refreshed.tasks.length, 305)
})

test('a failed migration rolls back the schema, records and revision together', async (t) => {
  const f = await fixture(t)
  const record = { id: 'one', employeeId: employee.id, date: '2025-06-10' }
  await f.seed({ schema: 1, users: [employee], loginRecords: [record, { ...record, id: 'duplicate' }] })
  const before = await f.metadata()
  await assert.rejects(f.migrate(), /UNIQUE constraint failed/)
  assert.deepEqual(await f.metadata(), before)
  assert.equal(await f.db.prepare("SELECT name FROM sqlite_master WHERE name = 'portal_records'").first(), null)
  await f.seed({ schema: 1, users: [employee], loginRecords: [record], extension: { enabled: true } })
  await f.migrate()
  assert.deepEqual(JSON.parse((await f.metadata()).document), { schema: 2, extension: { enabled: true } })
})

test('the offline bootstrap seeds a fresh migrated database exactly once', async (t) => {
  const f = await fixture(t)
  await f.migrate()
  const cwd = await mkdtemp(join(tmpdir(), 'adplix-records-'))
  t.after(() => rm(cwd, { recursive: true, force: true }))
  const name = "Test O'Brien"
  execFileSync(process.execPath, [resolve('scripts/portal-bootstrap.mjs')], {
    cwd,
    env: {
      ...process.env,
      PORTAL_ADMIN_NAME: name,
      PORTAL_ADMIN_EMPLOYEE_ID: admin.employeeId,
      PORTAL_ADMIN_EMAIL: admin.email,
      PORTAL_ADMIN_PASSWORD: password,
    },
  })
  const sql = await readFile(join(cwd, '.portal-local/admin-bootstrap.sql'), 'utf8')
  const bootstrap = () => f.db.prepare(sql).run()
  assert.equal((await bootstrap()).meta.changes, 2)
  const first = await f.saved()
  assert.equal(first.users[0].name, name)
  assert.equal(first.users[0].mustChangePassword, true)
  assert.equal(first.audit[0].actorId, first.users[0].id)
  assert.equal(first.audit[0].action, 'admin.bootstrap')
  assert.equal((await bootstrap()).meta.changes, 0)
  assert.deepEqual(await f.saved(), first)
})

test('record commits are revision guarded and stale writes do not overwrite newer data', async (t) => {
  const f = await fixture(t)
  await f.seed({ schema: 1, users: [employee], notes: [{ id: 'note' }] })
  await f.migrate()
  const first = await readRecords(f.db, { view: 'full', write: true })
  const second = await readRecords(f.db, { view: 'full', write: true })
  first.state.audit.push({ id: 'first', action: 'test' })
  second.state.audit.push({ id: 'second', action: 'test' })
  second.state.users[0].name = 'Stale name'
  second.state.notes = []
  assert.equal(await commitRecords(f.db, first), true)
  assert.equal(await commitRecords(f.db, second), false)
  const saved = await f.saved()
  assert.deepEqual(saved.users, [employee])
  assert.deepEqual(saved.notes, [{ id: 'note' }])
  assert.deepEqual(
    saved.audit.map((row) => row.id),
    ['first'],
  )
})

test('a write crossing the schema cutover retries against the migrated state', async (t) => {
  const f = await fixture(t)
  await f.seed({ schema: 1, users: [employee], audit: [{ id: 'original' }] })
  const attempts = []
  await mutate(f.db, async (state) => {
    attempts.push(state.schema)
    if (state.schema === 1) await f.migrate()
    state.audit.push({ id: 'new' })
  })
  assert.deepEqual(attempts, [1, 2])
  assert.deepEqual((await f.saved()).audit, [{ id: 'original' }, { id: 'new' }])
  assert.equal((await f.metadata()).revision, 44)
})

test('a credential change during password verification prevents attendance and session creation', async (t) => {
  const f = await fixture(t)
  await f.seed({ schema: 1, users: [employee] })
  await f.migrate()
  const passwords = f.env.PORTAL_PASSWORDS
  const get = passwords.get.bind(passwords)
  passwords.get = (id) => ({
    async fetch(...args) {
      const result = await get(id).fetch(...args)
      await mutate(f.db, (s) => s.users[0].credentialVersion++)
      return result
    },
  })
  const response = await f.login()
  assert.equal(response.status, 401)
  assert.equal(response.headers.get('set-cookie'), null)
  assert.deepEqual((await f.saved()).loginRecords, [])
  assert.equal(await f.db.prepare('SELECT user_id FROM portal_sessions').first(), null)
})

test('concurrent reminder ticks commit a single inbox message with its task marker', async (t) => {
  const f = await fixture(t)
  const task = {
    id: 'task',
    title: 'Due soon',
    state: 'Assigned',
    assigneeId: employee.id,
    deadline: '2025-06-10T12:00:00Z',
  }
  await f.seed({ schema: 1, users: [employee], tasks: [task] })
  await f.migrate()
  const tick = () => sendTaskDeadlineReminders(f.env, new Date('2025-06-10T11:00:00Z'))
  await Promise.all([tick(), tick()])
  const saved = await f.saved()
  assert.deepEqual(saved.tasks[0].deadlineReminders.sentHours, [2])
  assert.equal(saved.notifications.length, 1)
  assert.equal(saved.notifications[0].taskId, task.id)
  assert.equal(saved.notifications[0].employeeId, employee.id)
  assert.equal((await f.metadata()).revision, 44)
})

test('live D1 reads include completed intervals, personal absences and both IST caps', async (t) => {
  const f = await fixture(t)
  const day = '2025-06-10'
  const at = (time) => new Date(`${day}T${time}:00+05:30`).toISOString()
  const users = [employee, admin, { ...employee, id: 'away', name: 'On leave' }]
  await f.seed({
    schema: 1,
    users,
    tasks: [
      {
        id: 'morning',
        assigneeId: employee.id,
        state: 'Approved',
        intervals: [{ start: at('10:00'), end: at('13:00') }],
      },
      { id: 'active', assigneeId: employee.id, state: 'In-progress', intervals: [{ start: at('14:00'), end: null }] },
      {
        id: 'finished',
        assigneeId: admin.id,
        state: 'Completed',
        intervals: [{ start: at('10:00'), end: at('18:30') }],
      },
      { id: 'away', assigneeId: 'away', state: 'In-progress', intervals: [{ start: at('10:00'), end: null }] },
      {
        id: 'past',
        assigneeId: employee.id,
        state: 'Approved',
        intervals: [{ start: '2025-06-09T04:30:00Z', end: '2025-06-09T05:30:00Z' }],
      },
    ],
    absences: [
      {
        id: 'permission',
        employeeId: employee.id,
        status: 'Approved',
        kind: 'permission',
        start: at('10:00'),
        end: at('11:00'),
      },
      { id: 'leave', employeeId: 'away', status: 'Approved', kind: 'leave', start: '2025-06-09', end: day },
      { id: 'pending', employeeId: admin.id, status: 'Pending', kind: 'leave', start: day, end: day },
    ],
    loginRecords: users.map(({ id }) => ({ id, employeeId: id, date: day, firstLoginAt: at('10:00') })),
  })
  await f.migrate()
  const { state } = await readState(f.db, 'liveAttendance', admin.id, { day })
  assert.equal(state.tasks.length, 4)
  assert.equal(state.absences.length, 2)
  const actual = buildLiveAttendance({ ...state, employees: state.users }, at('20:00'))
  assert.deepEqual(
    actual.map((p) => [p.id, p.todayLoginCapHour, p.todayLoginSeconds, p.todayWorkSeconds]),
    [
      [employee.id, 19, 9 * 3600, 7 * 3600],
      [admin.id, 17.5, 7.5 * 3600, 6.5 * 3600],
      ['away', 19, 9 * 3600, 0],
    ],
  )
})

test('live attendance is Admin-only and filtered historical metrics reach the workbook', async (t) => {
  const f = await fixture(t)
  const firstLoginAt = '2025-06-10T04:30:00.000Z'
  const past = {
    id: 'past',
    title: 'Past assignment',
    assigneeId: employee.id,
    state: 'Approved',
    createdAt: firstLoginAt,
    intervals: [],
  }
  await f.seed({
    schema: 1,
    users: [employee, admin],
    tasks: [past, { ...past, id: 'later', title: 'Later assignment', createdAt: '2025-07-10T04:30:00.000Z' }],
    loginRecords: [{ id: 'past', employeeId: employee.id, date: '2025-06-10', firstLoginAt }],
  })
  await f.migrate()
  const adminLogin = await f.call('login', { email: 'admin@example.test', password })
  assert.equal(adminLogin.status, 200)
  const adminCookie = { Cookie: adminLogin.headers.get('set-cookie').split(';')[0] }
  const employeeLogin = await f.login()
  const employeeCookie = { Cookie: employeeLogin.headers.get('set-cookie').split(';')[0] }
  assert.equal((await f.call('analytics', undefined, { ...employeeCookie, 'X-Portal-Live': 'attendance' })).status, 403)
  const filters = '?employeeId=employee&month=2025-06'
  const report = await (await f.call(`analytics${filters}`, undefined, adminCookie)).json()
  assert.equal(report.employees.length, 1)
  assert.equal(report.employees[0].loginDays, 1)
  assert.equal(report.employees[0].loginSeconds, 27000)
  assert.equal(report.employees[0].firstLoginAt, firstLoginAt)
  assert.equal(report.employees[0].approved, 1)
  const exported = await f.call(`export${filters}`, undefined, adminCookie)
  assert.equal(exported.status, 200)
  const workbook = unzipSync(new Uint8Array(await exported.arrayBuffer()))
  const team = strFromU8(workbook['xl/worksheets/sheet2.xml'])
  assert.ok(team.includes(firstLoginAt))
  assert.match(team, /<c r="F2"><v>27000<\/v><\/c>/)
  const tasks = strFromU8(workbook['xl/worksheets/sheet3.xml'])
  assert.match(tasks, /Past assignment/)
  assert.doesNotMatch(tasks, /Later assignment/)
  const live = await (await f.call('analytics', undefined, { ...adminCookie, 'X-Portal-Live': 'attendance' })).json()
  assert.equal(live.liveOnly, true)
  assert.deepEqual(
    Object.keys(live.employees[0]).sort(),
    [
      'id',
      'name',
      'online',
      'role',
      'todayFirstLoginAt',
      'todayLoginCapHour',
      'todayLoginSeconds',
      'todayWorkSeconds',
    ].sort(),
  )
})

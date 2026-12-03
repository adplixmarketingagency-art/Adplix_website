import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { handlePortalApi } from '../src/portal/api.mjs'
import { hashPassword, tokenHash } from '../src/portal/auth.mjs'
import { businessDate } from '../src/portal/domain.mjs'
import { fakePortalPasswords } from './support/portal-passwords.mjs'

const origin = 'https://portal.test'
const password = 'Synthetic-login-load-123!'
const passwordHash = await hashPassword(password)
const migration = await readFile(new URL('../migrations/0001_portal.sql', import.meta.url), 'utf8')

function fixture(t) {
  const sql = new DatabaseSync(':memory:')
  t.after(() => sql.close())
  sql.exec(migration)
  const state = () => JSON.parse(sql.prepare('SELECT document FROM portal_state WHERE id=1').get().document)
  const save = (value) =>
    sql.prepare('UPDATE portal_state SET document=?, revision=revision+1 WHERE id=1').run(JSON.stringify(value))
  const initial = state()
  initial.users.push({
    id: 'employee',
    employeeId: 'TEST-1',
    name: 'Synthetic Employee',
    email: 'employee@example.test',
    role: 'Employee',
    passwordHash,
    active: true,
    credentialVersion: 0,
    profile: {},
    jobFunctions: ['Scripting'],
  })
  initial.audit.push({ id: 'history', action: 'synthetic.history', padding: 'x'.repeat(1_000_000) })
  initial.notifications.push({ id: 'private-inbox', employeeId: 'other', text: 'PRIVATE-INBOX'.repeat(15_000) })
  initial.tasks.push({
    id: 'assignment',
    title: 'Preserved assignment',
    assigneeId: 'employee',
    jobFunction: 'Scripting',
    state: 'Assigned',
    deadline: '2026-12-31T12:00:00.000Z',
    intervals: [],
    events: [],
  })
  save(initial)
  const reads = []
  const writes = []
  let beforeRun = () => {}
  const db = {
    prepare(statement) {
      let values = []
      return {
        bind(...args) {
          values = args
          return this
        },
        async first() {
          const row = sql.prepare(statement).get(...values) ?? null
          reads.push({ statement, bytes: Buffer.byteLength(JSON.stringify(row)) })
          return row
        },
        async run() {
          beforeRun(statement)
          writes.push({ statement, bytes: Buffer.byteLength(JSON.stringify(values)) })
          return { meta: { changes: Number(sql.prepare(statement).run(...values).changes) } }
        },
      }
    },
  }
  const passwords = fakePortalPasswords()
  const env = { PORTAL_DB: db, PORTAL_PASSWORDS: passwords }
  const call = (path, body, cookie = '') =>
    handlePortalApi(
      new Request(`${origin}/api/portal/${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { Origin: origin, 'CF-Connecting-IP': '192.0.2.200', Cookie: cookie },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      env,
    )
  const login = (email = 'employee@example.test', pass = password, cookie) =>
    call('login', { email, password: pass }, cookie)
  return { sql, state, save, reads, writes, env, call, login, beforeRun: (hook) => (beforeRun = hook) }
}

test('large business history stays in D1 during login and session restoration; workspace reads it once', async (t) => {
  const f = fixture(t)
  const before = f.state()
  const response = await f.login()
  assert.equal(response.status, 200, await response.clone().text())
  const cookie = response.headers.get('set-cookie').split(';')[0]
  const result = await response.json()
  assert.equal(result.user.id, 'employee')
  assert.equal('passwordHash' in result.user, false)
  assert.ok(
    f.reads.every((read) => read.bytes < 100_000),
    'login must not fetch full business history',
  )
  assert.ok(
    f.writes.every((write) => write.bytes < 100_000),
    'login must not serialize full business history',
  )
  assert.deepEqual(f.state().audit, before.audit)
  assert.deepEqual(f.state().tasks, before.tasks)
  const first = f.state().loginRecords[0]
  assert.equal(first.employeeId, 'employee')
  assert.equal(first.date, businessDate())
  f.reads.length = 0
  const restored = await f.call('session', undefined, cookie)
  assert.equal(restored.status, 200)
  assert.equal((await restored.json()).csrfToken, result.csrfToken)
  assert.ok(
    f.reads.every((read) => read.bytes < 100_000),
    'session restoration must read only authentication data',
  )
  f.reads.length = 0
  const workspace = await f.call('snapshot', undefined, cookie)
  assert.equal(workspace.status, 200)
  const data = await workspace.json()
  assert.equal(data.tasks[0].id, 'assignment')
  assert.deepEqual(data.notifications, [])
  assert.equal('audit' in data, false)
  assert.equal(f.reads.filter((read) => read.statement.includes('FROM portal_state')).length, 1)
  assert.ok(
    f.reads.every((read) => read.bytes < 100_000),
    'workspace must omit unrelated audit and push history',
  )
  const repeated = await Promise.all([f.login(), f.login()])
  assert.deepEqual(
    repeated.map((entry) => entry.status),
    [200, 200],
  )
  assert.deepEqual(f.state().loginRecords, [first], 'concurrent logins preserve the original first login')
})

test('login only removes the previous owner of the shared browser push device', async (t) => {
  const f = fixture(t)
  const device = 'a'.repeat(32)
  const state = f.state()
  state.subscriptions = [
    { employeeId: 'other', deviceHash: tokenHash(device), subscription: { endpoint: 'shared' } },
    { employeeId: 'other', deviceHash: tokenHash('b'.repeat(32)), subscription: { endpoint: 'desktop' } },
    { employeeId: 'employee', deviceHash: tokenHash(device), subscription: { endpoint: 'owned' } },
    { employeeId: 'legacy', subscription: { endpoint: 'unbound' } },
  ]
  f.save(state)
  const response = await f.login(undefined, undefined, `portal_push_device=${device}`)
  assert.equal(response.status, 200, await response.clone().text())
  assert.deepEqual(f.state().subscriptions, state.subscriptions.slice(1))
  assert.deepEqual(f.state().audit, state.audit)
})

test('unknown accounts and pending registrations stay private without loading business history', async (t) => {
  const f = fixture(t)
  const state = f.state()
  state.registrations = [{ id: 'pending', email: 'pending@example.test', passwordHash, status: 'Pending' }]
  f.save(state)
  for (const [email, pass, expected] of [
    ['unknown@example.test', password, 401],
    ['employee@example.test', 'Incorrect-synthetic-123!', 401],
    ['pending@example.test', 'Incorrect-synthetic-123!', 401],
    ['pending@example.test', password, 403],
  ]) {
    const response = await f.login(email, pass)
    assert.equal(response.status, expected, await response.clone().text())
    assert.equal(response.headers.get('set-cookie'), null)
  }
  assert.equal(f.sql.prepare('SELECT COUNT(*) AS count FROM portal_sessions').get().count, 0)
  assert.ok(f.reads.every((read) => read.bytes < 100_000))
  assert.deepEqual(f.state(), state)
})

test('a credential change before attendance commit cannot issue a session or restore a revoked device', async (t) => {
  const f = fixture(t)
  let changed = false
  f.beforeRun((statement) => {
    if (changed || !statement.startsWith('UPDATE portal_state')) return
    changed = true
    const state = f.state()
    state.users[0].credentialVersion++
    state.subscriptions = [{ employeeId: 'other', deviceHash: 'preserve-concurrent-subscription' }]
    f.save(state)
  })
  const response = await f.login()
  assert.equal(response.status, 401, await response.clone().text())
  assert.equal(response.headers.get('set-cookie'), null)
  assert.equal(f.sql.prepare('SELECT COUNT(*) AS count FROM portal_sessions').get().count, 0)
  assert.equal(f.state().loginRecords?.length || 0, 0)
  assert.deepEqual(f.state().subscriptions, [{ employeeId: 'other', deviceHash: 'preserve-concurrent-subscription' }])
})

test('targeted login writes enforce the storage byte cap without changing the document', async (t) => {
  const f = fixture(t)
  const state = f.state()
  state.audit[0].padding = ''
  state.audit[0].padding = 'x'.repeat(1_499_990 - Buffer.byteLength(JSON.stringify(state)))
  f.save(state)
  const before = f.sql.prepare('SELECT document, revision FROM portal_state WHERE id=1').get()
  const response = await f.login()
  assert.equal(response.status, 409)
  assert.equal((await response.json()).error, 'Portal storage limit reached.')
  assert.equal(response.headers.get('set-cookie'), null)
  assert.deepEqual(f.sql.prepare('SELECT document, revision FROM portal_state WHERE id=1').get(), before)
})

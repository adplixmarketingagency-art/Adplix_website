import { readRecords, commitRecords } from './records.mjs'
import { businessDate, dateStart } from './domain.mjs'

export function database(env) {
  const db = env.PORTAL_DB || env.DB
  if (!db?.prepare) throw Object.assign(new Error('Portal database unavailable.'), { status: 503 })
  return db
}
function stateRow(row) {
  if (!row) throw Object.assign(new Error('Portal migration required.'), { status: 503 })
  const state = JSON.parse(row.document)
  if (![1, 2].includes(state.schema)) throw Object.assign(new Error('Unsupported portal state.'), { status: 503 })
  return { revision: row.revision, state }
}
// While the Worker rolls out, schema 1 is still live. The migration bumps the
// revision, so even a write started in the old format must retry after cutover.
async function readDocument(db, view, userId) {
  if (view === 'user')
    return stateRow(
      await db
        .prepare(
          `SELECT revision, json_object('schema', json_extract(document, '$.schema'),
            'users', json((SELECT json_group_array(json(value)) FROM json_each(document, '$.users')
              WHERE json_extract(value, '$.id') = ?))) AS document FROM portal_state WHERE id = 1`,
        )
        .bind(userId)
        .first(),
    )
  if (view === 'snapshot')
    return stateRow(
      await db
        .prepare(
          `SELECT revision, json_set(json_remove(document, '$.audit', '$.subscriptions', '$.loginRecords'),
            '$.notifications', json((SELECT json_group_array(json(value)) FROM json_each(document, '$.notifications')
              WHERE json_extract(value, '$.employeeId') = ?))) AS document FROM portal_state WHERE id = 1`,
        )
        .bind(userId)
        .first(),
    )
  return stateRow(await db.prepare('SELECT revision, document FROM portal_state WHERE id = 1').first())
}
async function loginDocument(db, email, includeHistory) {
  // D1 projects the account before returning data; large task/audit history stays in the database.
  return stateRow(
    await db
      .prepare(
        `SELECT revision, json_object('schema', json_extract(document, '$.schema'),
          'users', json((SELECT json_group_array(json(value)) FROM json_each(document, '$.users')
            WHERE json_extract(value, '$.email') = ?1)),
          'registrations', json((SELECT json_group_array(json(value)) FROM json_each(document, '$.registrations')
            WHERE json_extract(value, '$.email') = ?1))
          ${includeHistory ? ", 'loginRecords', json(COALESCE(json_extract(document, '$.loginRecords'), '[]')), 'subscriptions', json(COALESCE(json_extract(document, '$.subscriptions'), '[]'))" : ''}
        ) AS document FROM portal_state WHERE id = 1`,
      )
      .bind(email)
      .first(),
  )
}
export async function readState(db, view = 'account', userId = null, options = {}) {
  const current = await readDocument(db, view, userId)
  if (current.state.schema === 1) return current
  if (view === 'snapshot' && options.since === `${current.revision}:${userId}`) {
    const poll = await readRecords(db, { view: 'poll', day: options.day || businessDate() })
    if (poll.revision === current.revision) return { ...poll, partial: true }
  }
  if (view === 'liveAttendance') {
    const today = options.day || businessDate()
    return readRecords(db, {
      ...options,
      view,
      day: today,
      dayStart: new Date(dateStart(today)).toISOString(),
      dayEnd: new Date(dateStart(today) + 86_400_000).toISOString(),
    })
  }
  return readRecords(db, { ...options, view, userId })
}
export async function readLoginState(db, email, options) {
  const current = await loginDocument(db, email, !!options)
  if (current.state.schema === 1) return current
  return readRecords(db, { ...options, view: 'login', email, write: !!options })
}
const LOGIN_PATCH =
  "json_set(document, '$.loginRecords', json_extract(?1, '$.loginRecords'), '$.subscriptions', json_extract(?1, '$.subscriptions'))"
export async function mutate(db, callback, options = {}) {
  const { loginEmail, view = 'account', userId } = options
  for (let retry = 0; retry < 5; retry++) {
    const now = new Date()
    const current =
      loginEmail === undefined
        ? await readState(db, view, userId, { ...options, write: true })
        : await readLoginState(db, loginEmail, { userId, day: businessDate(now), device: options.device })
    const { revision, state } = current
    const result = await callback(state, now)
    if (state.schema === 2) {
      if (await commitRecords(db, current)) return result
      continue
    }
    const document = JSON.stringify(state)
    // D1's per-row practical ceiling is 2 MiB; leave headroom for row encoding and metadata.
    if (new TextEncoder().encode(document).byteLength > 1_500_000)
      throw Object.assign(new Error('Portal storage limit reached.'), { status: 409 })
    const update = await db
      .prepare(
        loginEmail === undefined
          ? 'UPDATE portal_state SET revision = revision + 1, document = ? WHERE id = 1 AND revision = ?'
          : `UPDATE portal_state SET revision = revision + 1, document = ${LOGIN_PATCH}
            WHERE id = 1 AND revision = ?2 AND length(CAST(${LOGIN_PATCH} AS BLOB)) <= 1500000`,
      )
      .bind(document, revision)
      .run()
    if (update.meta.changes === 1) return result
    if (
      loginEmail !== undefined &&
      (await db.prepare('SELECT revision FROM portal_state WHERE id = 1').first())?.revision === revision
    )
      throw Object.assign(new Error('Portal storage limit reached.'), { status: 409 })
  }
  throw Object.assign(new Error('Concurrent change; please retry.'), { status: 409 })
}
export async function revokeUser(db, id) {
  await db.prepare('DELETE FROM portal_sessions WHERE user_id = ?').bind(id).run()
}
export async function activeSessionUserIds(db, now = Date.now()) {
  const query = db.prepare('SELECT user_id, created_at FROM portal_sessions WHERE expires_at > ?').bind(now)
  if (typeof query.all !== 'function') return new Set()
  const { sessionExpiryAt } = await import('./auth.mjs')
  const result = await query.all()
  return new Set(
    (result.results || [])
      .filter((row) => now < sessionExpiryAt(row.created_at))
      .map((row) => row.user_id)
      .filter((id) => typeof id === 'string'),
  )
}
export async function session(db, request, now = Date.now(), view = 'user') {
  const token = /(?:^|;\s*)portal_session=([a-f0-9]{64})(?:;|$)/.exec(request.headers.get('Cookie') || '')?.[1]
  if (!token) return null
  const { sessionExpiryAt, tokenHash } = await import('./auth.mjs')
  const row = await db
    .prepare('SELECT * FROM portal_sessions WHERE token_hash = ? AND expires_at > ?')
    .bind(tokenHash(token), now)
    .first()
  if (!row) return null
  // Session rows created before the daily-expiry rollout may still carry their
  // original seven-day expires_at. Apply the day boundary from created_at too,
  // so no existing Admin or Employee session survives the first midnight.
  if (now >= sessionExpiryAt(row.created_at)) return null
  const { state, revision, partial } = await readState(db, view, row.user_id, {
    since: request.headers.get('X-Portal-Revision'),
    day: businessDate(now),
  })
  const user = state.users.find(
    (u) => u.id === row.user_id && u.active && (u.credentialVersion || 0) === row.credential_version,
  )
  return user ? { user, row, token, state, revision, partial } : null
}
export async function issueSession(db, user) {
  const { randomToken, sessionExpiryAt, tokenHash } = await import('./auth.mjs')
  const createdAt = Date.now()
  const token = randomToken(),
    csrfToken = tokenHash('csrf:' + token)
  await db
    .prepare(
      'INSERT INTO portal_sessions (token_hash,user_id,csrf_hash,expires_at,created_at,credential_version) VALUES (?,?,?,?,?,?)',
    )
    .bind(
      tokenHash(token),
      user.id,
      tokenHash(csrfToken),
      sessionExpiryAt(createdAt),
      createdAt,
      user.credentialVersion || 0,
    )
    .run()
  return { token, csrfToken, expiresAt: sessionExpiryAt(createdAt) }
}
export async function throttle(db, bucket) {
  const now = Date.now(),
    window = 15 * 60_000
  await db
    .prepare(
      `INSERT INTO portal_login_limits (bucket,attempts,window_start,blocked_until) VALUES (?,1,?,0)
    ON CONFLICT(bucket) DO UPDATE SET attempts = CASE WHEN window_start < ? THEN 1 ELSE attempts + 1 END,
    window_start = CASE WHEN window_start < ? THEN ? ELSE window_start END,
    blocked_until = CASE WHEN window_start >= ? AND attempts >= 7 THEN ? ELSE blocked_until END`,
    )
    .bind(bucket, now, now - window, now - window, now, now - window, now + window)
    .run()
  const row = await db
    .prepare('SELECT attempts, blocked_until FROM portal_login_limits WHERE bucket=?')
    .bind(bucket)
    .first()
  return row.blocked_until > now || row.attempts > 8
}

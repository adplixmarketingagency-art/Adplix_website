// Unloaded collections start empty so actions can append without fetching their history.
const collections = [
  'users',
  'registrations',
  'subscriptions',
  'clients',
  'targets',
  'calendarEvents',
  'tasks',
  'updates',
  'absences',
  'notes',
  'notifications',
  'audit',
  'loginRecords',
]
const activeTasks = "json_extract(body, '$.state') IN ('Assigned','In-progress')"
const attendanceEnd = "json_extract(body, '$.intervals[#-1].end') >= ?"
const approvedToday =
  "json_extract(body, '$.status') = 'Approved' AND ((json_extract(body, '$.kind') = 'leave' AND json_extract(body, '$.start') <= ? AND json_extract(body, '$.end') >= ?) OR (json_extract(body, '$.kind') = 'permission' AND json_extract(body, '$.start') < ? AND json_extract(body, '$.end') > ?))"
const byId = "json_extract(body, '$.id') = ?"
const byOwner = "json_extract(body, '$.employeeId') = ?"
const byDay = "json_extract(body, '$.date') = ?"

function projection(db, { view, userId, email, day, action, device, dayStart, dayEnd }) {
  const queries = []
  // Only fixed collection names and SQL predicates are interpolated here.
  const add = (collection, condition = '', ...params) => {
    const index =
      condition === activeTasks
        ? ' INDEXED BY portal_active_tasks'
        : condition === attendanceEnd
          ? ' INDEXED BY portal_last_interval'
          : condition === approvedToday
            ? ' INDEXED BY portal_absence_status'
            : ''
    const query = db.prepare(
      `SELECT seq, collection, body FROM portal_records${index} WHERE collection = '${collection}'${condition ? ` AND ${condition}` : ''} ORDER BY seq`,
    )
    queries.push(params.length ? query.bind(...params) : query)
  }
  if (view === 'login') {
    for (const name of ['users', 'registrations']) add(name, "json_extract(body, '$.email') = ?", email)
    if (day) add('loginRecords', `${byOwner} AND ${byDay}`, userId, day)
    if (device) add('subscriptions')
  } else if (view === 'user') add('users', byId, userId)
  else if (view === 'snapshot') {
    for (const name of [
      'users',
      'registrations',
      'clients',
      'targets',
      'calendarEvents',
      'tasks',
      'updates',
      'absences',
      'notes',
    ])
      add(name)
    add('notifications', byOwner, userId)
  } else if (view === 'poll') {
    add('users')
    add('tasks', activeTasks)
    add('updates', byDay, day)
    add('absences', "json_extract(body, '$.status') = 'Approved'")
  } else if (view === 'liveAttendance') {
    add('users')
    add('tasks', activeTasks)
    add('tasks', attendanceEnd, dayStart)
    add('absences', approvedToday, day, day, dayEnd, dayStart)
    add('loginRecords', byDay, day)
  } else if (view === 'analytics') {
    for (const name of ['users', 'clients', 'tasks', 'updates', 'absences', 'loginRecords']) add(name)
  } else if (view === 'reminders') {
    add('users')
    add('subscriptions')
    add('tasks', activeTasks)
  } else if (view === 'account') {
    add('users')
    add('registrations')
    add('subscriptions')
  } else if (view === 'action') {
    add('users')
    add('subscriptions')
    const id = typeof action.id === 'string' ? action.id.trim() : ''
    switch (action.type) {
      case 'registration.approve':
      case 'registration.reject':
        add('registrations', byId, id)
        break
      case 'client.target.upsert':
        add('targets')
        add('clients')
        break
      case 'client.update':
      case 'client.archive':
      case 'task.create':
        add('clients')
        break
      case 'event.update':
      case 'event.delete':
        add('calendarEvents', byId, id)
        break
      case 'task.transition':
        add('notifications', "json_extract(body, '$.taskId') = ?", id)
        add('tasks', byId, id)
        break
      case 'task.deadline':
      case 'task.delete':
        add('tasks', byId, id)
        break
      case 'update.submit':
        add('updates', byOwner, userId)
        break
      case 'absence.decide':
        add('absences', byId, id)
        break
      case 'note.delete':
        add('notes', byId, id)
        break
      case 'notification.read':
      case 'notification.clear':
        add('notifications', `${byId} AND ${byOwner}`, id, userId)
        break
      case 'notification.clearAll':
        add('notifications', byOwner, userId)
        break
    }
  } else if (view === 'full') {
    for (const name of collections) add(name)
  } else throw new Error('Unknown portal projection')
  return queries
}

// Read the revision in the same transaction as the records so a concurrent
// commit cannot mix versions. Every result row holds a single business record.
export async function readRecords(db, options) {
  // D1 limits the number of terms in a compound SELECT. Batch individual indexed reads.
  const [metadata, ...records] = await db.batch([
    db.prepare('SELECT revision FROM portal_state WHERE id = 1'),
    ...projection(db, options),
  ])
  const state = { schema: 2 },
    originals = new Map()
  for (const name of collections) state[name] = []
  const seen = new Set()
  for (const result of records)
    for (const { seq, collection, body } of result.results) {
      const key = `${collection}:${seq}`
      if (seen.has(key)) continue
      seen.add(key)
      const row = JSON.parse(body)
      state[collection].push(row)
      if (options.write) {
        if (!originals.has(collection)) originals.set(collection, new Map())
        // Subscriptions have no legacy ID. They are filtered or replaced, never edited in place.
        originals.get(collection).set(collection === 'subscriptions' ? row : row.id, { seq, body: JSON.stringify(row) })
      }
    }
  return { revision: metadata.results[0].revision, state, originals }
}

// Guard every statement against the OLD revision. Only the last statement
// advances it. A stale batch (including one behind by exactly one) writes nothing.
const guard = 'EXISTS (SELECT 1 FROM portal_state WHERE id = 1 AND revision = ?)'
export async function commitRecords(db, { revision, state, originals }) {
  const removed = [],
    edited = [],
    added = []
  for (const collection of collections) {
    const before = originals.get(collection)
    for (const row of state[collection]) {
      const key = collection === 'subscriptions' ? row : row.id
      const previous = before?.get(key)
      if (!previous) added.push({ collection, body: row })
      else {
        if (previous.body !== JSON.stringify(row)) edited.push({ seq: previous.seq, body: row })
        before.delete(key)
      }
    }
    if (before) for (const { seq } of before.values()) removed.push(seq)
  }
  const statements = []
  if (removed.length)
    statements.push(
      db
        .prepare(`DELETE FROM portal_records WHERE seq IN (SELECT value FROM json_each(?)) AND ${guard}`)
        .bind(JSON.stringify(removed), revision),
    )
  if (edited.length)
    statements.push(
      db
        .prepare(
          `UPDATE portal_records SET body = json_extract(changeset.value, '$.body')
    FROM json_each(?) AS changeset WHERE seq = json_extract(changeset.value, '$.seq') AND ${guard}`,
        )
        .bind(JSON.stringify(edited), revision),
    )
  if (added.length)
    statements.push(
      db
        .prepare(
          `INSERT INTO portal_records(collection, body)
    SELECT json_extract(value, '$.collection'), json_extract(value, '$.body') FROM json_each(?) WHERE ${guard} ORDER BY key`,
        )
        .bind(JSON.stringify(added), revision),
    )
  if (!statements.length) return true
  statements.push(
    db.prepare('UPDATE portal_state SET revision = revision + 1 WHERE id = 1 AND revision = ?').bind(revision),
  )
  const results = await db.batch(statements)
  return results.at(-1).meta.changes === 1
}

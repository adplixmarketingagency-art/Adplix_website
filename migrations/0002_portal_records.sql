-- Deploy the dual-reader Worker first. Wrangler applies this file in one migration.
-- The sequence preserves array order even when a task or message is edited later.
CREATE TABLE portal_records (
  seq INTEGER PRIMARY KEY,
  collection TEXT NOT NULL,
  body TEXT NOT NULL CHECK (json_valid(body) AND json_type(body) = 'object'),
  CHECK (collection = 'subscriptions' OR coalesce(json_type(body, '$.id'), '') = 'text'),
  CHECK (collection != 'loginRecords' OR
    (coalesce(json_type(body, '$.employeeId'), '') = 'text' AND coalesce(json_type(body, '$.date'), '') = 'text'))
);
CREATE INDEX portal_collection ON portal_records(collection);
CREATE UNIQUE INDEX portal_record_id ON portal_records(collection, json_extract(body, '$.id'));
CREATE UNIQUE INDEX portal_attendance_day ON portal_records(json_extract(body, '$.employeeId'), json_extract(body, '$.date')) WHERE collection = 'loginRecords';
CREATE INDEX portal_attendance_date ON portal_records(json_extract(body, '$.date')) WHERE collection = 'loginRecords';
CREATE INDEX portal_inbox ON portal_records(json_extract(body, '$.employeeId')) WHERE collection = 'notifications';
CREATE INDEX portal_task_alerts ON portal_records(json_extract(body, '$.taskId')) WHERE collection = 'notifications';
CREATE INDEX portal_active_tasks ON portal_records(seq) WHERE collection = 'tasks' AND json_extract(body, '$.state') IN ('Assigned','In-progress');
CREATE INDEX portal_user_email ON portal_records(json_extract(body, '$.email')) WHERE collection = 'users';
CREATE INDEX portal_registration_email ON portal_records(json_extract(body, '$.email')) WHERE collection = 'registrations';
CREATE INDEX portal_update_day ON portal_records(json_extract(body, '$.date')) WHERE collection = 'updates';
CREATE INDEX portal_updates_owner ON portal_records(json_extract(body, '$.employeeId')) WHERE collection = 'updates';
CREATE INDEX portal_absence_status ON portal_records(json_extract(body, '$.status')) WHERE collection = 'absences';
CREATE INDEX portal_last_interval ON portal_records(json_extract(body, '$.intervals[#-1].end')) WHERE collection = 'tasks';
CREATE INDEX portal_session_expiry ON portal_sessions(expires_at);

-- Fail closed on an unexpected source schema or collection shape. Unknown fields stay in the document.
CREATE TABLE portal_migration_check (valid INTEGER NOT NULL CHECK (valid = 1));
INSERT INTO portal_migration_check SELECT count(*) FROM portal_state WHERE id = 1 AND json_extract(document, '$.schema') = 1;
INSERT INTO portal_migration_check
SELECT a.type = 'array' FROM portal_state s, json_each(s.document) a
WHERE a.key IN ('users','registrations','subscriptions','clients','targets','calendarEvents','tasks','updates','absences','notes','notifications','audit','loginRecords');

INSERT INTO portal_records(collection, body)
SELECT a.key, r.value FROM portal_state s, json_each(s.document) a, json_each(a.value) r
WHERE a.key IN ('users','registrations','subscriptions','clients','targets','calendarEvents','tasks','updates','absences','notes','notifications','audit','loginRecords')
ORDER BY a.key, r.key;

-- Check each collection before detaching it. No truncation, pruning, reset or credential rewrite.
INSERT INTO portal_migration_check
SELECT json_array_length(a.value) = (SELECT count(*) FROM portal_records WHERE collection = a.key)
FROM portal_state s, json_each(s.document) a
WHERE a.key IN ('users','registrations','subscriptions','clients','targets','calendarEvents','tasks','updates','absences','notes','notifications','audit','loginRecords');
UPDATE portal_state SET revision = revision + 1, document = json_set(json_remove(document,
  '$.users','$.registrations','$.subscriptions','$.clients','$.targets','$.calendarEvents','$.tasks','$.updates',
  '$.absences','$.notes','$.notifications','$.audit','$.loginRecords'), '$.schema', 2) WHERE id = 1;
DROP TABLE portal_migration_check;

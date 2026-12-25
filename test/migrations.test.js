import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';

const MIGRATIONS_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'server', 'migrations');

function applySingleMigration(db, filename) {
  db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  db.exec(readFileSync(join(MIGRATIONS_DIR, filename), 'utf8'));
  db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(filename, new Date().toISOString());
}

test('migration 004 backfills historical notes without overwriting populated content and is idempotent', async () => {
  const db = openDb(':memory:');

  // Simulate production before 003: apply 001 and 002, then insert historical notes.
  applySingleMigration(db, '001_init.sql');
  applySingleMigration(db, '002_notes.sql');

  db.prepare('INSERT INTO users (id, name, email, role, team) VALUES (?, ?, ?, ?, ?)').run(
    1,
    'Asha Rao',
    'asha@leaddesk.example',
    'admin',
    'sales',
  );
  const leadRes = db
    .prepare('INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)')
    .run('Test Lead', 'lead@mail.example', 'Hello', 'sales');
  const leadId = Number(leadRes.lastInsertRowid);

  db.prepare('INSERT INTO notes (lead_id, author_id, body) VALUES (?, ?, ?)').run(leadId, 1, 'Historical note 1');
  db.prepare('INSERT INTO notes (lead_id, author_id, body) VALUES (?, ?, ?)').run(leadId, 1, 'Historical note 2');

  // Simulate 003 already applied in production (leaves historical content NULL).
  applySingleMigration(db, '003_notes_content.sql');
  db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)').run(
    leadId,
    1,
    'Legacy body',
    'Preserved newer content',
  );

  // Confirm historical notes currently have NULL content before 004.
  const before = db.prepare('SELECT id, body, content FROM notes ORDER BY id').all();
  assert.equal(before[0].content, null);
  assert.equal(before[1].content, null);
  assert.equal(before[2].content, 'Preserved newer content');

  // Run remaining migrations (includes 004).
  const ran = migrate(db);
  assert.ok(ran.includes('004_backfill_note_content.sql'));

  const after = db.prepare('SELECT id, body, content FROM notes ORDER BY id').all();
  assert.equal(after[0].content, 'Historical note 1');
  assert.equal(after[1].content, 'Historical note 2');
  assert.equal(after[2].content, 'Preserved newer content');

  // Re-running migrate(db) is a no-op and does not overwrite existing notes.
  const ranAgain = migrate(db);
  assert.deepEqual(ranAgain, []);
  const afterSecondRun = db.prepare('SELECT id, body, content FROM notes ORDER BY id').all();
  assert.deepEqual(afterSecondRun, after);

  // Verify backfilled notes are returned through GET /api/leads/:id.
  const app = createApp({ db, mailer: createMailer(db, { delayMs: 0 }) });
  const server = await new Promise((r) => {
    const s = app.listen(0, () => r(s));
  });
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/leads/${leadId}`, {
    headers: { 'x-user-id': '1' },
  });
  const body = await res.json();
  await new Promise((r) => server.close(r));

  assert.equal(res.status, 200);
  assert.deepEqual(
    body.notes.map((n) => n.text),
    ['Historical note 1', 'Historical note 2', 'Preserved newer content'],
  );
});

test('migration 005 archives duplicate lead data, preserves notes, and enforces uniqueness', () => {
  const db = openDb(':memory:');
  applySingleMigration(db, '001_init.sql');
  applySingleMigration(db, '002_notes.sql');
  applySingleMigration(db, '003_notes_content.sql');
  applySingleMigration(db, '004_backfill_note_content.sql');

  db.prepare('INSERT INTO users (id, name, email, role, team) VALUES (?, ?, ?, ?, ?)').run(
    1,
    'Asha Rao',
    'asha@leaddesk.example',
    'admin',
    'sales',
  );

  const insertLead = db.prepare(
    'INSERT INTO leads (name, email, phone, message, source, team, owner_id, submission_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const firstId = Number(
    insertLead.run('Dup Lead', 'dup@mail.example', '111', 'First msg', 'website', 'sales', null, 'dup-sub-1', '2026-12-24T10:00:00.000Z')
      .lastInsertRowid,
  );
  const secondId = Number(
    insertLead.run('Dup Lead Updated', 'dup2@mail.example', '222', 'Second msg', 'landing', 'accounts', 1, 'dup-sub-1', '2026-12-24T10:01:00.000Z')
      .lastInsertRowid,
  );
  // NULL submission_ids must remain allowed even with multiple rows.
  insertLead.run('Null A', 'na@mail.example', null, 'Hi', 'website', 'sales', null, null, '2026-12-24T10:02:00.000Z');
  insertLead.run('Null B', 'nb@mail.example', null, 'Hi', 'website', 'sales', null, null, '2026-12-24T10:03:00.000Z');

  db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)').run(
    secondId,
    1,
    'Note on duplicate',
    'Note on duplicate',
  );

  const ran = migrate(db);
  assert.deepEqual(ran, ['005_unique_submission_id.sql']);

  const remainingDups = db.prepare('SELECT id FROM leads WHERE submission_id = ?').all('dup-sub-1');
  assert.deepEqual(remainingDups.map((r) => r.id), [firstId]);

  const archived = db.prepare('SELECT * FROM duplicate_leads_archive').all();
  assert.equal(archived.length, 1);
  assert.equal(archived[0].original_lead_id, secondId);
  assert.equal(archived[0].retained_lead_id, firstId);
  assert.equal(archived[0].name, 'Dup Lead Updated');
  assert.equal(archived[0].email, 'dup2@mail.example');
  assert.equal(archived[0].phone, '222');
  assert.equal(archived[0].message, 'Second msg');
  assert.equal(archived[0].source, 'landing');
  assert.equal(archived[0].team, 'accounts');
  assert.equal(archived[0].owner_id, 1);
  assert.equal(archived[0].submission_id, 'dup-sub-1');
  assert.equal(archived[0].created_at, '2026-12-24T10:01:00.000Z');

  const preservedNotes = db.prepare('SELECT lead_id, content FROM notes').all();
  assert.equal(preservedNotes.length, 1);
  assert.equal(preservedNotes[0].lead_id, firstId);
  assert.equal(preservedNotes[0].content, 'Note on duplicate');

  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads WHERE submission_id IS NULL').get().n, 2);

  assert.throws(() => {
    insertLead.run('Dup Lead', 'dup@mail.example', null, 'Hi', 'website', 'sales', null, 'dup-sub-1', '2026-12-24T10:04:00.000Z');
  });
});

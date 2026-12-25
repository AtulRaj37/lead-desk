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

  // Run remaining migrations (004).
  const ran = migrate(db);
  assert.deepEqual(ran, ['004_backfill_note_content.sql']);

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

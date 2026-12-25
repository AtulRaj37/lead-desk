import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';
import { startTestServer } from './helpers.js';

function insertLeadAt(db, name, createdAtIso) {
  db.prepare('INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)').run(
    name,
    `${name.toLowerCase().replace(/\s+/g, '.')}@mail.example`,
    'Hello',
    'sales',
    createdAtIso,
  );
}

test('GET /api/stats counts leads within today IST window and excludes boundary edges', async () => {
  // 2026-12-25 01:30:00 IST -> 2026-12-24T20:00:00.000Z
  // Today IST window: [2026-12-24T18:30:00.000Z, 2026-12-25T18:30:00.000Z)
  const clock = () => new Date('2026-12-24T20:00:00.000Z');
  const t = await startTestServer({ clock });

  insertLeadAt(t.db, 'Before Midnight', '2026-12-24T18:29:59.999Z');
  insertLeadAt(t.db, 'At Midnight', '2026-12-24T18:30:00.000Z');
  insertLeadAt(t.db, 'Midday IST', '2026-12-25T06:30:00.000Z');
  insertLeadAt(t.db, 'Next Midnight', '2026-12-25T18:30:00.000Z');

  const res = await t.request('/api/stats');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { leadsToday: 2 });
  assert.equal(typeof res.body.leadsToday, 'number');

  await t.close();
});

test('GET /api/stats returns correct IST count when host timezone differs from IST', () => {
  const script = `
    import assert from 'node:assert/strict';
    import { openDb, migrate } from './server/db.js';
    import { createApp } from './server/app.js';
    import { createMailer } from './server/lib/mailer.js';

    const db = openDb(':memory:');
    migrate(db);
    db.prepare('INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('Before', 'b@mail.example', 'Hi', 'sales', '2026-12-24T18:29:59.999Z');
    db.prepare('INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)')
      .run('Inside', 'i@mail.example', 'Hi', 'sales', '2026-12-24T18:30:00.000Z');

    const app = createApp({
      db,
      mailer: createMailer(db, { delayMs: 0 }),
      clock: () => new Date('2026-12-24T20:00:00.000Z'),
    });
    const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
    const res = await fetch(\`http://127.0.0.1:\${server.address().port}/api/stats\`);
    const body = await res.json();
    await new Promise((r) => server.close(r));
    assert.equal(new Date().getTimezoneOffset(), 0);
    assert.deepEqual(body, { leadsToday: 1 });
  `;

  execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TZ: 'UTC' },
    encoding: 'utf8',
  });
});

test('GET /api/stats persists across new app instances sharing the same database', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const clock = () => new Date('2026-12-25T05:00:00.000Z');

  const app1 = createApp({ db, mailer: createMailer(db, { delayMs: 0 }), clock });
  const server1 = await new Promise((r) => {
    const s = app1.listen(0, () => r(s));
  });
  const base1 = `http://127.0.0.1:${server1.address().port}`;
  const postRes = await fetch(`${base1}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Persisted Lead', email: 'p@mail.example', message: 'Hi' }),
  });
  assert.equal(postRes.status, 201);
  // Ensure the created lead timestamp falls within clock()'s IST day.
  db.prepare('UPDATE leads SET created_at = ?').run('2026-12-25T05:00:00.000Z');
  await new Promise((r) => server1.close(r));

  // Simulate a new Lambda cold start / fresh app instance on the same DB.
  const app2 = createApp({ db, mailer: createMailer(db, { delayMs: 0 }), clock });
  const server2 = await new Promise((r) => {
    const s = app2.listen(0, () => r(s));
  });
  const statsRes = await fetch(`http://127.0.0.1:${server2.address().port}/api/stats`);
  const body = await statsRes.json();
  await new Promise((r) => server2.close(r));

  assert.equal(statsRes.status, 200);
  assert.deepEqual(body, { leadsToday: 1 });
});

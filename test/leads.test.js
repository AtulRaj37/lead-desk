import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, addUser } from './helpers.js';

test('health check responds', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  await t.close();
});

test('enquiry form creates a lead and sends a thank-you email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Test Person', email: 'test@mail.example', message: 'Hello' },
  });
  assert.equal(res.status, 201);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  await t.close();
});

test('enquiry form rejects a missing email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', { method: 'POST', body: { name: 'A', message: 'Hi' } });
  assert.equal(res.status, 400);
  await t.close();
});

test('admin can list leads', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  await t.request('/api/leads', { method: 'POST', body: { name: 'A', email: 'a@mail.example', message: 'Hi' } });
  const res = await t.request('/api/leads', { userId: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 1);
  await t.close();
});

function seedLead(db, { name, team, ownerId = null }) {
  const res = db
    .prepare('INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)')
    .run(name, `${name.toLowerCase().replace(/\s+/g, '.')}@mail.example`, 'Hello', team, ownerId);
  return Number(res.lastInsertRowid);
}

test('sales manager cannot list accounts leads', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
  seedLead(t.db, { name: 'Sales Lead', team: 'sales' });
  seedLead(t.db, { name: 'Accounts Lead', team: 'accounts' });

  const res = await t.request('/api/leads', { userId: 2 });
  assert.equal(res.status, 200);
  assert.deepEqual(
    res.body.map((l) => l.name),
    ['Sales Lead'],
  );
  await t.close();
});

test('accounts manager cannot list sales leads', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 3, role: 'manager', team: 'accounts' });
  seedLead(t.db, { name: 'Sales Lead', team: 'sales' });
  seedLead(t.db, { name: 'Accounts Lead', team: 'accounts' });

  const res = await t.request('/api/leads', { userId: 3 });
  assert.equal(res.status, 200);
  assert.deepEqual(
    res.body.map((l) => l.name),
    ['Accounts Lead'],
  );
  await t.close();
});

test('admin can list leads from both teams', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  seedLead(t.db, { name: 'Sales Lead', team: 'sales' });
  seedLead(t.db, { name: 'Accounts Lead', team: 'accounts' });

  const res = await t.request('/api/leads', { userId: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 2);
  await t.close();
});

test('member sees own assigned and unassigned leads in their team, but not other members or other team', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 4, role: 'member', team: 'sales' });
  addUser(t.db, { id: 5, role: 'member', team: 'sales' });
  addUser(t.db, { id: 6, role: 'member', team: 'accounts' });

  seedLead(t.db, { name: 'Own Sales', team: 'sales', ownerId: 4 });
  seedLead(t.db, { name: 'Unassigned Sales', team: 'sales', ownerId: null });
  seedLead(t.db, { name: 'Other Member Sales', team: 'sales', ownerId: 5 });
  seedLead(t.db, { name: 'Unassigned Accounts', team: 'accounts', ownerId: null });
  seedLead(t.db, { name: 'Other Team Assigned', team: 'accounts', ownerId: 6 });

  const res = await t.request('/api/leads', { userId: 4 });
  assert.equal(res.status, 200);
  const names = res.body.map((l) => l.name).sort();
  assert.deepEqual(names, ['Own Sales', 'Unassigned Sales']);
  await t.close();
});

test('user cannot retrieve an individual lead outside their authorized scope', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
  addUser(t.db, { id: 4, role: 'member', team: 'sales' });
  addUser(t.db, { id: 5, role: 'member', team: 'sales' });

  const accountsLeadId = seedLead(t.db, { name: 'Accounts Lead', team: 'accounts' });
  const otherMemberLeadId = seedLead(t.db, { name: 'Other Sales Lead', team: 'sales', ownerId: 5 });

  const resManager = await t.request(`/api/leads/${accountsLeadId}`, { userId: 2 });
  assert.equal(resManager.status, 404);
  assert.deepEqual(resManager.body, { error: 'Lead not found' });

  const resMember = await t.request(`/api/leads/${otherMemberLeadId}`, { userId: 4 });
  assert.equal(resMember.status, 404);
  assert.deepEqual(resMember.body, { error: 'Lead not found' });

  await t.close();
});

test('user cannot add a note to a lead outside their authorized scope', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
  addUser(t.db, { id: 4, role: 'member', team: 'sales' });
  addUser(t.db, { id: 5, role: 'member', team: 'sales' });

  const accountsLeadId = seedLead(t.db, { name: 'Accounts Lead', team: 'accounts' });
  const otherMemberLeadId = seedLead(t.db, { name: 'Other Sales Lead', team: 'sales', ownerId: 5 });

  const resManager = await t.request(`/api/leads/${accountsLeadId}/notes`, {
    method: 'POST',
    userId: 2,
    body: { text: 'Unauthorized manager note' },
  });
  assert.equal(resManager.status, 404);
  assert.deepEqual(resManager.body, { error: 'Lead not found' });

  const resMember = await t.request(`/api/leads/${otherMemberLeadId}/notes`, {
    method: 'POST',
    userId: 4,
    body: { text: 'Unauthorized member note' },
  });
  assert.equal(resMember.status, 404);
  assert.deepEqual(resMember.body, { error: 'Lead not found' });

  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM notes').get().n, 0);
  await t.close();
});

test('authorized user can retrieve a lead and add a note successfully', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
  const salesLeadId = seedLead(t.db, { name: 'Sales Lead', team: 'sales' });

  const getRes = await t.request(`/api/leads/${salesLeadId}`, { userId: 2 });
  assert.equal(getRes.status, 200);
  assert.equal(getRes.body.name, 'Sales Lead');

  const noteRes = await t.request(`/api/leads/${salesLeadId}/notes`, {
    method: 'POST',
    userId: 2,
    body: { text: 'Followed up with client' },
  });
  assert.equal(noteRes.status, 201);
  assert.equal(typeof noteRes.body.id, 'number');

  const afterRes = await t.request(`/api/leads/${salesLeadId}`, { userId: 2 });
  assert.equal(afterRes.status, 200);
  assert.equal(afterRes.body.notes.length, 1);
  assert.equal(afterRes.body.notes[0].text, 'Followed up with client');

  await t.close();
});

test('GET /api/leads returns owner_name, accurate notes_count (0, 1, multiple), null owner, and no duplicates', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  addUser(t.db, { id: 4, role: 'member', team: 'sales' });

  const leadZeroId = seedLead(t.db, { name: 'Zero Notes Unassigned', team: 'sales', ownerId: null });
  const leadOneId = seedLead(t.db, { name: 'One Note Assigned', team: 'sales', ownerId: 4 });
  const leadMultiId = seedLead(t.db, { name: 'Multi Notes Assigned', team: 'sales', ownerId: 1 });

  const insertNote = t.db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)');
  insertNote.run(leadOneId, 1, 'First note', 'First note');
  insertNote.run(leadMultiId, 1, 'Note A', 'Note A');
  insertNote.run(leadMultiId, 4, 'Note B', 'Note B');
  insertNote.run(leadMultiId, 1, 'Note C', 'Note C');

  const res = await t.request('/api/leads', { userId: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 3);

  const byId = new Map(res.body.map((r) => [r.id, r]));
  assert.equal(byId.get(leadZeroId).owner_name, null);
  assert.equal(byId.get(leadZeroId).notes_count, 0);

  assert.equal(byId.get(leadOneId).owner_name, 'User 4');
  assert.equal(byId.get(leadOneId).notes_count, 1);

  assert.equal(byId.get(leadMultiId).owner_name, 'User 1');
  assert.equal(byId.get(leadMultiId).notes_count, 3);

  await t.close();
});

test('sequential duplicate submissions with same submission_id create one lead and one outbox email', async () => {
  const t = await startTestServer();
  const payload = {
    name: 'Mobile User',
    email: 'mobile@mail.example',
    message: 'Need a quote',
    submission_id: 'sub-seq-1',
  };

  const res1 = await t.request('/api/leads', { method: 'POST', body: payload });
  const res2 = await t.request('/api/leads', { method: 'POST', body: payload });

  assert.equal(res1.status, 201);
  assert.equal(res2.status, 200);
  assert.equal(res1.body.id, res2.body.id);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);

  await t.close();
});

test('concurrent duplicate submissions with Promise.all create one lead and one outbox email', async () => {
  const t = await startTestServer();
  const payload = {
    name: 'Double Tap',
    email: 'tap@mail.example',
    message: 'Slow network',
    submission_id: 'sub-conc-1',
  };

  const [res1, res2] = await Promise.all([
    t.request('/api/leads', { method: 'POST', body: payload }),
    t.request('/api/leads', { method: 'POST', body: payload }),
  ]);

  assert.equal(res1.body.id, res2.body.id);
  assert.deepEqual([res1.status, res2.status].sort(), [200, 201]);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);

  await t.close();
});

test('different submission_ids and omitted submission_ids create separate leads', async () => {
  const t = await startTestServer();

  const a = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'A', email: 'a@mail.example', message: 'Hi', submission_id: 'sub-a' },
  });
  const b = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'B', email: 'b@mail.example', message: 'Hi', submission_id: 'sub-b' },
  });
  const c = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'C', email: 'c@mail.example', message: 'Hi' },
  });
  const d = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'D', email: 'd@mail.example', message: 'Hi' },
  });

  assert.equal(a.status, 201);
  assert.equal(b.status, 201);
  assert.equal(c.status, 201);
  assert.equal(d.status, 201);
  assert.equal(new Set([a.body.id, b.body.id, c.body.id, d.body.id]).size, 4);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 4);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 4);

  await t.close();
});

test('outbox enqueue failure rolls back lead and outbox atomically, and retry succeeds', async () => {
  const { openDb, migrate } = await import('../server/db.js');
  const { createApp } = await import('../server/app.js');

  const db = openDb(':memory:');
  migrate(db);
  let shouldFail = true;
  const flakyMailer = {
    enqueue({ to, subject, body }) {
      if (shouldFail) throw new Error('Outbox write failed');
      db.prepare('INSERT INTO outbox (to_addr, subject, body) VALUES (?, ?, ?)').run(to, subject, body);
    },
  };

  const app = createApp({ db, mailer: flakyMailer });
  const server = await new Promise((r) => {
    const s = app.listen(0, () => r(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const payload = { name: 'Retry User', email: 'retry@mail.example', message: 'Hi', submission_id: 'sub-retry' };

  const failRes = await fetch(`${base}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  assert.equal(failRes.status, 500);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 0);

  shouldFail = false;
  const okRes = await fetch(`${base}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const okBody = await okRes.json();
  assert.equal(okRes.status, 201);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);

  const replayRes = await fetch(`${base}/api/leads`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const replayBody = await replayRes.json();
  assert.equal(replayRes.status, 200);
  assert.equal(replayBody.id, okBody.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);

  await new Promise((r) => server.close(r));
});

test('concurrent request cannot observe or return 200 for a failed lead/outbox transaction', async () => {
  const { openDb, migrate } = await import('../server/db.js');
  const { createApp } = await import('../server/app.js');

  const db = openDb(':memory:');
  migrate(db);
  let calls = 0;
  const failFirstMailer = {
    enqueue({ to, subject, body }) {
      calls += 1;
      // First request inserts lead, then fails during outbox enqueue.
      if (calls === 1) throw new Error('Simulated outbox failure');
      db.prepare('INSERT INTO outbox (to_addr, subject, body) VALUES (?, ?, ?)').run(to, subject, body);
    },
  };

  const app = createApp({ db, mailer: failFirstMailer });
  const server = await new Promise((r) => {
    const s = app.listen(0, () => r(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const payload = { name: 'Race User', email: 'race@mail.example', message: 'Hi', submission_id: 'sub-race-fail' };

  const [resA, resB] = await Promise.all([
    fetch(`${base}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }),
    fetch(`${base}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
    }),
  ]);

  // Request A fails (500) and rolls back atomically; Request B cannot return 200 for A's rolled-back lead,
  // so B inserts its own lead and outbox record cleanly (201).
  assert.deepEqual([resA.status, resB.status].sort(), [201, 500]);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);

  await new Promise((r) => server.close(r));
});

test('async/thenable mailer.enqueue and missing mailer.enqueue are rejected and roll back lead insert', async () => {
  const { openDb, migrate } = await import('../server/db.js');
  const { createApp } = await import('../server/app.js');

  for (const badMailer of [{}, { enqueue: async () => {} }]) {
    const db = openDb(':memory:');
    migrate(db);
    const app = createApp({ db, mailer: badMailer });
    const server = await new Promise((r) => {
      const s = app.listen(0, () => r(s));
    });

    const res = await fetch(`http://127.0.0.1:${server.address().port}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Bad Mailer', email: 'bad@mail.example', message: 'Hi', submission_id: 'sub-bad' }),
    });
    assert.equal(res.status, 500);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 0);

    await new Promise((r) => server.close(r));
  }
});

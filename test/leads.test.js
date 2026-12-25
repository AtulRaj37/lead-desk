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

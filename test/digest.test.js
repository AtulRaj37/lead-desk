import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { openDb, migrate } from '../server/db.js';
import { createMailer } from '../server/lib/mailer.js';
import { digestWindow, runDigest } from '../server/lib/digest.js';

function runInTimezone(tz, nowIso) {
  const script = `
    import { digestWindow } from './server/lib/digest.js';
    const w = digestWindow(new Date(${JSON.stringify(nowIso)}));
    console.log(JSON.stringify({
      ymd: w.ymd,
      start: w.start.toISOString(),
      end: w.end.toISOString(),
      localOffset: new Date().getTimezoneOffset()
    }));
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TZ: tz },
    encoding: 'utf8',
  });
  return JSON.parse(out.trim());
}

test('digestWindow computes correct IST reporting date and half-open boundaries', () => {
  // 2026-12-25 09:00:00 IST -> 2026-12-25T03:30:00.000Z
  const now = new Date('2026-12-25T03:30:00.000Z');
  const { ymd, start, end } = digestWindow(now);

  assert.equal(ymd, '2026-12-24');
  assert.equal(start.toISOString(), '2026-12-23T18:30:00.000Z');
  assert.equal(end.toISOString(), '2026-12-24T18:30:00.000Z');
});

test('digestWindow produces identical IST window under TZ=UTC and TZ=Asia/Kolkata', () => {
  const nowIso = '2026-12-25T03:30:00.000Z';

  const utcResult = runInTimezone('UTC', nowIso);
  assert.equal(utcResult.localOffset, 0);
  assert.equal(utcResult.ymd, '2026-12-24');
  assert.equal(utcResult.start, '2026-12-23T18:30:00.000Z');
  assert.equal(utcResult.end, '2026-12-24T18:30:00.000Z');

  const istResult = runInTimezone('Asia/Kolkata', nowIso);
  assert.equal(istResult.localOffset, -330);
  assert.equal(istResult.ymd, '2026-12-24');
  assert.equal(istResult.start, '2026-12-23T18:30:00.000Z');
  assert.equal(istResult.end, '2026-12-24T18:30:00.000Z');
});

test('runDigest includes/excludes exact IST midnight boundaries and writes accurate outbox email', async () => {
  const db = openDb(':memory:');
  migrate(db);
  const mailer = createMailer(db, { delayMs: 0 });

  const insertLead = db.prepare(
    'INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)',
  );

  // Immediately before IST midnight (2026-12-23 23:59:59.999 IST) -> excluded
  insertLead.run('Before Midnight', 'before@mail.example', 'Hi', 'sales', '2026-12-23T18:29:59.999Z');
  // Exactly at IST midnight (2026-12-24 00:00:00.000 IST) -> included
  insertLead.run('At Midnight', 'at@mail.example', 'Hi', 'sales', '2026-12-23T18:30:00.000Z');
  // Immediately before next IST midnight (2026-12-24 23:59:59.999 IST) -> included
  insertLead.run('Late Night', 'late@mail.example', 'Hi', 'accounts', '2026-12-24T18:29:59.999Z');
  // Exactly at next IST midnight (2026-12-25 00:00:00.000 IST) -> excluded
  insertLead.run('Next Midnight', 'next@mail.example', 'Hi', 'sales', '2026-12-24T18:30:00.000Z');

  const now = new Date('2026-12-25T03:30:00.000Z');
  const result = await runDigest(db, mailer, now);

  assert.equal(result.date, '2026-12-24');
  assert.equal(result.count, 2);
  assert.deepEqual(
    result.leads.map((l) => l.name),
    ['At Midnight', 'Late Night'],
  );

  const outbox = db.prepare('SELECT * FROM outbox').all();
  assert.equal(outbox.length, 1);
  assert.equal(outbox[0].to_addr, 'sales-head@leaddesk.example');
  assert.equal(outbox[0].subject, 'Lead summary for 2026-12-24');
  assert.match(outbox[0].body, /^2 new leads on 2026-12-24:/);
  assert.match(outbox[0].body, /At Midnight/);
  assert.match(outbox[0].body, /Late Night/);
  assert.doesNotMatch(outbox[0].body, /Before Midnight/);
  assert.doesNotMatch(outbox[0].body, /Next Midnight/);
});

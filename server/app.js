import express from 'express';
import { createMailer } from './lib/mailer.js';
import { leadScope } from './lib/access.js';
import { runDigest } from './lib/digest.js';

const TEAMS = ['sales', 'accounts'];
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

function istDayWindow(now) {
  const istNow = new Date(now.getTime() + IST_OFFSET_MS);
  const ymd = istNow.toISOString().slice(0, 10);
  const start = new Date(`${ymd}T00:00:00.000+05:30`);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  return { start: start.toISOString(), end: end.toISOString() };
}

export function createApp({ db, mailer = createMailer(db), clock = () => new Date() } = {}) {
  const app = express();
  app.use(express.json());

  function currentUser(req) {
    const id = Number(req.get('x-user-id'));
    if (!id) return null;
    return db.prepare('SELECT * FROM users WHERE id = ?').get(id) ?? null;
  }

  function requireUser(req, res, next) {
    const user = currentUser(req);
    if (!user) return res.status(401).json({ error: 'Not signed in' });
    req.user = user;
    next();
  }

  app.get('/api/health', (req, res) => res.json({ ok: true }));

  app.get('/api/users', (req, res) => {
    res.json(db.prepare('SELECT id, name, role, team FROM users ORDER BY id').all());
  });

  // Public enquiry form.
  app.post('/api/leads', (req, res) => {
    const { name, email, phone, message, team, submission_id } = req.body ?? {};
    if (!name?.trim() || !email?.includes('@') || !message?.trim()) {
      return res.status(400).json({ error: 'Name, a valid email and a message are required' });
    }
    const leadTeam = TEAMS.includes(team) ? team : 'sales';
    const submissionId = typeof submission_id === 'string' && submission_id.trim() ? submission_id.trim() : null;

    let leadId;
    let created = false;

    db.exec('BEGIN IMMEDIATE');
    try {
      const result = db
        .prepare(
          `INSERT INTO leads (name, email, phone, message, team, submission_id)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(submission_id) WHERE submission_id IS NOT NULL DO NOTHING`,
        )
        .run(name.trim(), email.trim(), phone ?? null, message.trim(), leadTeam, submissionId);

      if (result.changes === 0 && submissionId !== null) {
        const existing = db.prepare('SELECT id FROM leads WHERE submission_id = ?').get(submissionId);
        leadId = existing.id;
      } else {
        leadId = Number(result.lastInsertRowid);
        created = true;
        if (typeof mailer?.enqueue !== 'function') {
          throw new Error('Mailer must provide a synchronous enqueue() method');
        }
        const enqueueResult = mailer.enqueue({
          to: email.trim(),
          subject: 'Thanks for your enquiry',
          body: `Hi ${name.trim()}, thanks for getting in touch. Our ${leadTeam} team will reply shortly.`,
        });
        if (
          enqueueResult !== null &&
          (typeof enqueueResult === 'object' || typeof enqueueResult === 'function') &&
          typeof enqueueResult.then === 'function'
        ) {
          throw new Error('Mailer enqueue() must be synchronous and must not return a Promise');
        }
      }

      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Preserve the original error if rollback itself fails.
      }
      throw err;
    }

    res.status(created ? 201 : 200).json({ id: leadId });
  });

  app.get('/api/stats', (req, res) => {
    const { start, end } = istDayWindow(clock());
    const { leadsToday } = db
      .prepare('SELECT COUNT(*) AS leadsToday FROM leads WHERE created_at >= ? AND created_at < ?')
      .get(start, end);
    res.json({ leadsToday });
  });

  app.get('/api/leads', requireUser, (req, res) => {
    const scope = leadScope(req.user);
    const rows = db
      .prepare(
        `SELECT
           leads.*,
           users.name AS owner_name,
           COALESCE(note_counts.notes_count, 0) AS notes_count
         FROM leads
         LEFT JOIN users ON users.id = leads.owner_id
         LEFT JOIN (
           SELECT lead_id, COUNT(*) AS notes_count
           FROM notes
           GROUP BY lead_id
         ) AS note_counts ON note_counts.lead_id = leads.id
         WHERE (${scope.where})
         ORDER BY leads.created_at DESC`,
      )
      .all(...scope.params);

    res.json(rows);
  });

  app.get('/api/leads/:id', requireUser, (req, res) => {
    const scope = leadScope(req.user);
    const lead = db
      .prepare(`SELECT * FROM leads WHERE id = ? AND (${scope.where})`)
      .get(Number(req.params.id), ...scope.params);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    const notes = db
      .prepare(
        `SELECT notes.id, notes.content AS text, notes.created_at, users.name AS author
         FROM notes JOIN users ON users.id = notes.author_id
         WHERE notes.lead_id = ? ORDER BY notes.created_at`,
      )
      .all(lead.id);

    res.json({ ...lead, notes });
  });

  app.post('/api/leads/:id/notes', requireUser, (req, res) => {
    const text = req.body?.text?.trim();
    if (!text) return res.status(400).json({ error: 'Note text is required' });
    const scope = leadScope(req.user);
    const lead = db
      .prepare(`SELECT id FROM leads WHERE id = ? AND (${scope.where})`)
      .get(Number(req.params.id), ...scope.params);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    const result = db
      .prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)')
      .run(lead.id, req.user.id, text, text);
    res.status(201).json({ id: Number(result.lastInsertRowid) });
  });

  // Called by the scheduler every morning at 9:00 AM IST.
  app.post('/api/internal/digest', async (req, res) => {
    res.json(await runDigest(db, mailer, clock()));
  });

  return app;
}

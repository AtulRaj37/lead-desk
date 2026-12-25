-- Archive and reconcile any pre-existing duplicate non-NULL submission_id rows before adding the unique index.
CREATE TABLE IF NOT EXISTS duplicate_leads_archive (
  id INTEGER PRIMARY KEY,
  original_lead_id INTEGER NOT NULL,
  retained_lead_id INTEGER NOT NULL,
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT,
  message TEXT NOT NULL,
  source TEXT NOT NULL,
  team TEXT NOT NULL,
  owner_id INTEGER,
  submission_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  archived_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

INSERT INTO duplicate_leads_archive (
  original_lead_id,
  retained_lead_id,
  name,
  email,
  phone,
  message,
  source,
  team,
  owner_id,
  submission_id,
  created_at
)
SELECT
  l.id,
  (SELECT MIN(l2.id) FROM leads l2 WHERE l2.submission_id = l.submission_id),
  l.name,
  l.email,
  l.phone,
  l.message,
  l.source,
  l.team,
  l.owner_id,
  l.submission_id,
  l.created_at
FROM leads l
WHERE l.submission_id IS NOT NULL
  AND l.id NOT IN (
    SELECT MIN(id)
    FROM leads
    WHERE submission_id IS NOT NULL
    GROUP BY submission_id
  );

-- Preserve all notes by re-pointing them to the earliest lead (MIN(id)) for each submission_id.
UPDATE notes
SET lead_id = (
  SELECT MIN(l2.id)
  FROM leads l2
  WHERE l2.submission_id = (SELECT l1.submission_id FROM leads l1 WHERE l1.id = notes.lead_id)
)
WHERE lead_id IN (
  SELECT id FROM leads
  WHERE submission_id IS NOT NULL
    AND id NOT IN (
      SELECT MIN(id)
      FROM leads
      WHERE submission_id IS NOT NULL
      GROUP BY submission_id
    )
);

DELETE FROM leads
WHERE submission_id IS NOT NULL
  AND id NOT IN (
    SELECT MIN(id)
    FROM leads
    WHERE submission_id IS NOT NULL
    GROUP BY submission_id
  );

CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_submission_id
ON leads (submission_id)
WHERE submission_id IS NOT NULL;

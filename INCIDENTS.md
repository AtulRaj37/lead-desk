# Lead Desk — Incident Report

This document records the investigation, root cause, fix, and regression coverage for the six incidents in the assignment.

## 1. Daily digest misses late-night leads

**Observed behaviour**

Leads submitted late in the evening were missing from the next morning's daily summary.

**How I found it**

Inspected `digestWindow()` and `runDigest()` in `server/lib/digest.js`, found `new Date(\`${ymd}T00:00:00\`)` lacked an explicit `+05:30` offset, and reproduced the shifted window under `TZ=UTC`.

**Root cause**

The digest window depended on JavaScript runtime local date/time behaviour. The production reporting day is defined in India Standard Time (IST), so relying on the host timezone can produce incorrect day boundaries when the code runs in a different timezone.

**Fix**

- Calculate the reporting date using an explicit IST offset (UTC+05:30), independent of the host's local timezone.
- Build the previous IST calendar day's start and end instants explicitly.
- Query using a half-open interval: `created_at >= start AND created_at < end`. This includes the start boundary and excludes the following midnight, avoiding overlap between adjacent days.

**Regression tests**

- Verify the expected IST reporting date and UTC instants.
- Run the same calculation in subprocesses configured for `TZ=UTC` and `TZ=Asia/Kolkata`.
- Insert records at the relevant IST midnight boundaries and verify only records in the intended day appear in the digest and outbox summary.

## 2. Dashboard “Leads today” counter resets

**Observed behaviour**

The live dashboard's daily lead count could return to zero even though leads had already been created.

**How I found it**

Inspected `server/app.js` and `README.md`, finding `leadsToday` and `counterDay` stored in process-local variables inside `createApp()` while production runs across multiple AWS Lambda instances.

**Root cause**

The counter was held in application memory. The production API runs on multiple Lambda instances, and instances can be frozen or shut down. In-memory state is therefore neither durable nor shared between instances.

**Fix**

- Replace the process-local counter with a database-backed count.
- Calculate the count from the database on each stats request.
- Use an explicit IST day window and half-open timestamp boundaries.

**Regression tests**

- Verify records on the IST day boundaries are counted correctly.
- Verify the result when the host timezone is UTC.
- Create a lead through one app instance, then query stats through a newly created app instance sharing the database; the count remains present.

## 3. Leads list becomes slow as data grows

**Observed behaviour**

The leads list became progressively slower as the number of records increased.

**How I found it**

Inspected `GET /api/leads` in `server/app.js` and `README.md`, finding a `leads.map(...)` loop that ran two extra SQLite queries per lead (`users` for `owner_name` and `COUNT(*)` on `notes`).

**Root cause**

The list endpoint used an N+1 query pattern: it fetched the leads and then performed additional per-lead database lookups for related owner and note information. With a hosted SQLite service where each query is a network round trip, repeated lookups multiplied latency.

**Fix**

- Fetch lead rows and owner names with a `LEFT JOIN` to users.
- Compute note counts in one grouped subquery and `LEFT JOIN` that result to the leads.
- Use `COALESCE` so leads with no notes report a count of zero.
- Retrieve the list with one consolidated SQL query instead of per-lead lookups.

**Regression tests**

- Verify owner names are returned, including leads without an owner.
- Verify note counts for leads with zero, one, and multiple notes.
- Verify the joined result does not duplicate lead rows.

## 4. Users can see leads outside their team or assignment scope

**Observed behaviour**

The authorization logic allowed managers to receive an unrestricted lead scope, creating the risk of cross-team data exposure. Members also needed to be prevented from seeing leads assigned to other members.

**How I found it**

Inspected `leadScope(user)` in `server/lib/access.js` (where `manager` shared the `1 = 1` branch with `admin`) and checked `GET /api/leads/:id` and `POST /api/leads/:id/notes` in `server/app.js`, which did not apply `leadScope(req.user)`.

**Root cause**

The lead visibility predicate did not consistently enforce the intended role and team boundaries. Protecting only the list endpoint would also leave direct lead-detail and note endpoints vulnerable to insecure direct object reference (IDOR).

**Fix**

Centralize the visibility rule in `leadScope(user)`:

- **Admin:** all leads.
- **Manager:** all leads in their own team.
- **Member:** leads in their own team that are assigned to them or are unassigned.

Apply the same scope to the list endpoint, individual lead retrieval, and note creation. Out-of-scope lead IDs return the existing not-found response.

**Regression tests**

- Verify sales and accounts managers only see their own team's leads.
- Verify admins can see both teams.
- Verify a member sees their own assigned and unassigned team leads, but not another member's assigned leads or another team's leads.
- Verify out-of-scope detail and note requests are rejected and do not create notes.

## 5. Existing notes appear empty after a migration

**Observed behaviour**

Historical notes had text in the legacy `body` column, but the application reads the newer `content` column. Historical notes therefore appeared empty after the schema migration.

**How I found it**

Inspected `server/migrations/003_notes_content.sql` alongside `GET /api/leads/:id` in `server/app.js` (which selects `notes.content AS text`) and saw the inverted `WHERE` clause in the backfill statement.

**Root cause**

Migration `003_notes_content.sql` added the `content` column and ran `UPDATE notes SET content = body WHERE content IS NULL;`. Because `content` initializes to `NULL` for existing rows, the inverted `WHERE content IS NOT NULL` condition matched zero rows and skipped the backfill, leaving historical rows with `NULL` in the field now read by the application.

**Fix**

Do not modify migrations that have already run in production. Add migration `004_backfill_note_content.sql` to copy `body` into `content` only where `content IS NULL` and `body IS NOT NULL`. This preserves any content already populated by newer application versions.

**Regression tests**

- Simulate the production migration history through migrations 001–003 with historical notes.
- Verify migration 004 backfills historical note text.
- Verify already-populated content is not overwritten.
- Verify rerunning the migration runner is a no-op and the API returns the recovered note text.

## 6. Duplicate enquiry submissions create duplicate leads and thank-you messages

**Observed behaviour**

Users on slow mobile connections could submit the enquiry form more than once, resulting in duplicate leads and duplicate thank-you messages in the outbox.

**How I found it**

Inspected `POST /api/leads` in `server/app.js`, `server/lib/mailer.js`, `server/migrations/001_init.sql`, and `web/src/EnquiryForm.jsx`, finding no unique constraint on `leads(submission_id)`, `await mailer.send(...)` called before `INSERT`, and no `submitting` guard on the Submit button.

**Root cause**

The database did not enforce uniqueness for non-null submission IDs, so concurrent requests could both insert a lead. The original route also awaited asynchronous mail handling before completing the lead insert, leaving the operation vulnerable to retries and races. The frontend did not prevent repeated clicks while a request was in progress.

**Fix**

- Add migration `005_unique_submission_id.sql`.
- Before adding the constraint, archive duplicate historical lead records, retain the earliest lead for each non-null submission ID, and re-point notes from archived duplicates to the retained lead.
- Add a partial unique index on `leads(submission_id)` for non-null values; multiple legacy rows with a `NULL` submission ID remain permitted.
- Handle a submission in a `BEGIN IMMEDIATE` transaction. Insert with conflict handling, and enqueue the thank-you message synchronously only when a new lead is created. A repeated submission returns the existing lead ID and does not enqueue another message.
- Roll back the lead insert if synchronous outbox enqueueing fails.
- In the React form, disable the submit button while submitting, keep the same submission ID after a failed request, and generate a new ID only after success.

**Regression tests**

- Verify sequential and concurrent duplicate submissions create one lead and one outbox entry.
- Verify distinct submission IDs and omitted IDs can create separate leads.
- Verify an outbox failure rolls back the lead and a retry can succeed.
- Verify a concurrent request does not observe an uncommitted lead from a failed first request.
- Verify invalid asynchronous/thenable enqueue implementations are rejected and rolled back.
- Verify migration 005 archives duplicate details, preserves notes, permits multiple `NULL` IDs, and enforces uniqueness for non-null IDs.

## Validation

The implementation was validated locally with the project commands:

- `npm test` — 26 tests passed.
- `npm run build` — completed successfully.
- `git diff --check` — completed successfully.

Migrations `001`–`003` were left unchanged. The fixes use new migrations `004` and `005`.

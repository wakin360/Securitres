# Two-stage approval: database tests and migration runbook

## What is here

| File | What it is |
| --- | --- |
| `two_stage_approval.pg.sql` | 110 scenario checks executed on a **real PostgreSQL** server (RLS, Storage policies, triggers, RPCs, `SET ROLE` sessions). |
| `multi_course_submissions.pg.sql` | 35 checks for multi-course submissions: atomic creation, grouping integrity, one Dean decision per submission, independent Professor decisions, shared evidence access (real PostgreSQL). |
| `account_invitations.pg.sql` | 52 checks for invitations, registration completion, enrollment and submission program scoping, Dean routing (real PostgreSQL). |
| `run-real-pg.sh` | Creates a disposable DB, replays the repository migrations, applies the two-stage migration, runs 10 negative preflight cases, then the scenarios. Local hosts only. |
| `harness/supabase-shim.sql` | Minimal stand-in for `auth`, `storage`, roles and default grants. **Not Supabase.** |

Run it (needs a disposable local PostgreSQL 15/16 with superuser access and `python3`):

```
PGHOST=/path/to/socket PGPORT=5432 PGUSER=postgres bash supabase/tests/run-real-pg.sh
# or through node:test
SECURITRES_REAL_PG=1 PGHOST=... PGPORT=... PGUSER=postgres node --test tests/two-stage-approval.pg.test.js
```

Never point it at a hosted or shared database.

## What the harness does NOT prove

* It is not hosted Supabase: `auth.uid()` is a session setting, Storage is a plain table
  with the repository's RLS policies (no Storage API, no signed URLs), PostgREST is absent.
* The migration chain is **not** replayed verbatim. `run-real-pg.sh` applies these documented
  workarounds, because the chain does not replay on a fresh PostgreSQL 16 as committed:
  1. `*reconciliation*` migrations (except the two `20261112*`/`20261114211200` ones) are skipped: they
     repair production's historical drift and abort on a fresh replay because the repository chain
     already reaches their end state (e.g. `decide_excuse_letter_encrypted` already exists).
  2. `20261112220000`: a `CASE` inside an `IF ... THEN` condition is parenthesised (PostgreSQL 16 plpgsql
     ends the condition at the first `THEN`).
  3. `20261114194500`: `'pg_catalog.boolean'::regtype` is rewritten to `pg_catalog.bool`, and its pinned
     validator-body hash list is extended with the hash of the patched validator.
  4. A `TEST101` / Section A offering and its Professor are seeded for `20261115000000`.
  5. `20261205150857` and `20261206060432` (registration only; they do not touch letters) are not applied.
* Production's migration history is the authority for what is really applied there. The harness
  proves the *final* behaviour of this feature on a chain that is equivalent for letters, not that
  every historical migration replays.

## Production-schema facts verified read-only (no data read, no writes)

`excuse_letters` had exactly these `status`-related checks: `excuse_letters_status_check`
(`status = ANY (pending, approved, disapproved)`) and `excuse_letters_check1` (the decided_at/decided_by
pairing), identical to a fresh replay. `claim_student_decision_notification(uuid, uuid)` returned
`outcome, student_name, recipient_email, submitted_at, decided_at, decision, dean_comment, claim_token`.
`public.decide_excuse_letter(uuid, text, text)` is EXECUTE-able by `authenticated` in production
(service_role only on a fresh replay); the migration revokes that client grant.
Production does **not** yet have `recipient_professor_id` / `student_section`
(`20261204000000` is not applied), so the preflight will abort there until it is.

## Execution order (production, only after explicit approval)

1. `20261204000000_simplify_academic_workflows.sql` (and everything before it that is not yet applied;
   `list_migrations` is the source of truth).
2. `20261207000000_two_stage_excuse_letter_approval.sql` **in the same release window as** the matching
   API / front-end deployment. The old API is incompatible: Dean approval is no longer final and the
   claim RPC's parameter is renamed (`p_dean_id` -> `p_actor_id`).
3. `20261208000000_account_invitations_and_program_scoping.sql` (same release; aborts unless step 2 ran).
4. Re-run the read-only verification queries (below).

## Preflight checklist (the migration enforces most of this itself and aborts with no changes)

- [ ] Backup / point-in-time recovery confirmed.
- [ ] A staging or disposable copy of the production schema exists and the migration has been applied there first.
- [ ] `20261204000000` applied; `recipient_professor_id` is `NOT NULL`, FK `ON DELETE RESTRICT`,
      trigger `excuse_letters_recipient_immutable` enabled.
- [ ] `excuse_letters_status_check` and `excuse_letters_check1` present with the reviewed definitions and
      **no other** check constraint mentions `status`.
- [ ] No other function writes `excuse_letters.status` (other than the two decision RPCs and the legacy
      `decide_excuse_letter`).
- [ ] `claim_student_decision_notification(uuid, uuid)` has no dependents; the only caller is
      `api/notify-student-decision.js`.
- [ ] No in-flight `pending` letters you are not prepared to route through two stages (they will be
      routed to their recorded recipient after Dean approval).
- [ ] Every `recipient_professor_id` still belongs to a profile with `role = 'professor'`.
- [ ] New API and front-end are ready to deploy together with the migration.


## Accounts, invitations and program scoping (20261208000000)

### What it changes (DATA-CHANGING migration, schema only)

* Creates the empty table `public.account_invitations` and six functions
  (`create_student_invitation`, `create_professor_invitation`, `get_account_invitation`,
  `complete_account_invitation`, `record_account_invitation_email`, internal `insert_account_invitation`).
* Replaces two existing functions **with the same signature and grants**, adding one rule each:
  `securitres_private.enroll_student_in_assigned_courses_core` (course program must equal the
  Student's program) and `public.create_student_excuse_letter_encrypted` (same rule at submission).
* No existing row is modified or deleted. Existing cross-program enrollments are kept but can no
  longer be used to submit letters and are hidden from the Student's course list.

### Read-only checks to run BEFORE applying (SQL Editor; READ-ONLY, change nothing)

```sql
-- READ-ONLY. Courses without a program cannot be used for enrollment or letters. Expect 0.
select count(*) as courses_without_program from public.course_offerings where program_id is null;

-- READ-ONLY. Students without a program cannot see courses or submit. Expect 0 (or fix first).
select count(*) as students_without_program from public.profiles where role = 'student' and program_id is null;

-- READ-ONLY. Existing enrollments that cross programs; they stay in place but become unusable.
select count(*) as cross_program_enrollments
from public.course_enrollments e
join public.course_offerings c on c.id = e.course_id
join public.profiles s on s.id = e.student_id
where c.program_id is distinct from s.program_id;
```

### Read-only verification AFTER applying (READ-ONLY)

```sql
-- Expect: true, 0, false, false
select pg_catalog.to_regclass('public.account_invitations') is not null as table_exists,
       (select count(*) from public.account_invitations) as invitations,
       has_table_privilege('authenticated', 'public.account_invitations', 'select') as clients_can_read,
       has_function_privilege('anon', 'public.complete_account_invitation(text,uuid,jsonb,jsonb,text,jsonb)', 'execute') as anon_can_complete;
```

### Required settings (no secrets need to be shared)

* **Supabase → Authentication → Sign In / Providers → "Allow new users to sign up": OFF.**
  Accounts are created only by the server (`auth.admin.createUser`) after a valid invitation; this
  switch stops anyone creating an account directly against the Auth API. It does not affect invited
  registrations, sign-in, or Dean accounts created in the dashboard.
* Vercel env (already used by notifications): `APP_URL` (https), `GMAIL_USER`, `GMAIL_APP_PASSWORD`,
  `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, encryption keys. Leave
  `SECURITRES_ALLOW_PROFESSOR_CREATED_STUDENTS` **unset** (invitation-only).

### How each account type is created

* **Student**: Professor → Registration → *Invite a Student* (e-mail + program the Professor is
  authorized for). The Student opens the e-mailed link (`/register.html#token=…`), enters name,
  student number and password. The e-mail and program come from the invitation. Then the Professor
  uses *Enroll an existing Student* for each course.
* **Professor** (developers): `node scripts/invite-professor.js professor@school.edu` with
  `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `APP_URL`, `GMAIL_USER`, `GMAIL_APP_PASSWORD` set in
  your own shell (`--no-email` prints the link instead), or use the developer page `/admin`.
  After registration, add them to courses on `/admin` (this also grants the course's program).
* **Dean**: unchanged (manual in Supabase Auth + SQL; `dean_program_assignments`).

### Invitation guarantees (all enforced in the database or server, proven by the scenarios)

single use · 72-hour expiry · bound to one e-mail · only the SHA-256 of the token is stored · token
never in a URL query or server log (fragment + POST body) · role and program come from the
invitation, never the request · re-checks the inviting Professor's program authorization at
completion · cannot take over an existing or non-blank account · a new invitation replaces a
pending one · student-number uniqueness enforced · no table access for signed-in users.

## Developer page (20261206191106)

Course and Professor setup moved from the Dean's Registration screen to `/admin`. Deans no longer
see a Registration tab, and the six Dean course/program functions are revoked from `authenticated`.

* Access: set `ADMIN_EMAILS` in Vercel (Production) to a comma-separated list of developer
  e-mails, then redeploy. The server checks it on every request, and the account's e-mail must be
  confirmed. Empty or unset means nobody can use the page. Developers sign in with their normal
  Supabase account (any role); its profile id is recorded as `assigned_by` / `revoked_by`.
* The page calls `admin_overview`, `admin_create_course`, `admin_add_professor_to_course`,
  `admin_grant_professor_program` and `admin_revoke_professor_program`, all executable only with
  the service-role key, and can invite Professors.
* Adding a Professor to a course that already has one creates a new `OFFERING-n` offering, so the
  current Professor keeps their Students and letters (same rule as before).
* The migration changes schema and grants only; no row is modified or deleted.

## Password reset (20261206192614)

* "Forgot your password?" on the sign-in page opens `/reset-password`. `/api/password-reset`
  creates a Supabase recovery token (`auth.admin.generateLink`) and e-mails the link through the
  same Gmail sender (`GMAIL_USER`, `GMAIL_APP_PASSWORD`, `APP_URL`). No Supabase e-mail or
  redirect-URL settings are needed.
* The answer is identical whether or not the account exists. `claim_password_reset_slot`
  allows one e-mail per address per 2 minutes, 5 per hour, and 60 per hour site-wide. It stores
  only SHA-256 hashes of addresses and deletes rows older than a day.
* The link carries the token in the URL fragment. The page removes it from the address bar,
  exchanges it with `verifyOtp` only when the new password is submitted, then signs the account
  out everywhere.


## Multi-course submissions (20261208060000)

### What it changes (DATA-CHANGING migration, schema only)

* Creates the empty table `public.excuse_submissions` and adds the nullable column
  `excuse_letters.submission_id`. Existing letters keep `submission_id = NULL` (single-course).
* Adds `create_student_excuse_submission_encrypted` and `decide_excuse_submission_encrypted`
  (service role only). Both call the existing single-letter RPCs for every course, so enrollment,
  program, Professor and Dean-authorization checks are exactly the same.
* No existing row, function or policy is modified or deleted.

### How it behaves

* A Student may pick 2–8 courses in one form. One ordinary letter per course is created in one
  transaction (all or nothing). Each letter keeps its own course and recorded Professor.
* Evidence is uploaded once; the server copies it to each other letter of the submission, so each
  Professor reaches it only through their own letter.
* The Dean decides the submission once: the decision is written to every still-pending course,
  each with its own audit event. A rejection notifies the Student once per course.
* After Dean approval every Professor decides only their own course; a Professor who disapproves
  loses access to that course's letter only.

### Apply (only with approval) and verify

Apply after `20261206200441`. Read-only check afterwards, expected `true, 0, true, false`:

```sql
select to_regclass('public.excuse_submissions') is not null as table_exists,
       (select count(*) from public.excuse_letters where submission_id is not null) as grouped_letters,
       has_function_privilege('service_role', 'public.create_student_excuse_submission_encrypted(uuid,uuid,text,jsonb)', 'execute') as service_can_create,
       has_function_privilege('authenticated', 'public.decide_excuse_submission_encrypted(uuid,uuid,text,jsonb)', 'execute') as clients_can_decide;
```

Deploy the matching API/front-end in the same release. The old front-end keeps working against
the new schema (it only ever sends single letters).

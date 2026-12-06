# Production rollout: two-stage approval and invitations

Branch: `feature/two-stage-invitations` (commit `acb4cb7`).
Production today: Supabase project `hpcakmnjsnwjqtdoqxwx` (UAel), Vercel serves commit `7595d46`.

## Status: rolled out on 2026-12-07

- No `pg_dump` backup was taken (the owner's decision). Before migrating, the key tables
  (letters, events, profiles, courses, enrollments, evidence, contacts and decision
  notifications) were copied into the private schema `rollout_backup_20261207`. Drop it once
  the release is confirmed.
- The migrations were applied with `apply_migration` and recorded as `20261206162315`
  (simplify), `20261206162521` (two-stage) and `20261206162637` (invitations). The repository
  files were renamed to match. The SQL comments in the two-stage file were not sent;
  the statements are identical.
- `main` was merged at `939605b`, and Vercel deployed it to Production.
- Verified afterwards: all 26 letters are unchanged compared with the snapshot and all have a
  recipient; the two-stage checks and transition trigger are present; `account_invitations`
  exists and clients cannot read it; the legacy `decide_excuse_letter` is no longer executable
  by clients; the live `/api/invitations` responds.

The steps below are kept for reference.

## Why this has to be one short window

The three migrations and the new code only work together:

- `20261204000000` revokes the old 7-argument `create_student_excuse_letter_encrypted`, so the
  **live** code can no longer submit letters once it is applied.
- `20261207000000` makes Dean approval intermediate and renames the claim RPC parameter
  (`p_dean_id` → `p_actor_id`), so the live code's Dean flow and student e-mails break.
- New code against the old schema fails too (missing columns, table and statuses).

There are no down-migrations. Rolling the code back after the migrations is **not** a fix.
Recovery is either a forward fix or a restore from the backup in step 1.

## Do not use `supabase db push`

Production's migration history only tracks `20261205143610`, `20261205143857`,
`20261205150857` and `20261206060432`. Everything older was applied outside the tracker. `db push`
would try to re-run all of the older files and would refuse `20261204000000` as out of order.
Apply the three files individually, in order, as described below.

## Before the window

1. **Backup.** The free plan has no restorable backups. Install the PostgreSQL client tools
   (they include `pg_dump`). Then the owner runs this with the connection string from
   Supabase → Connect (never paste the password into chat or a file):

   ```powershell
   pg_dump "<connection string>" --format=custom --file "securitres-before-rollout.dump"
   ```

   Keep the file somewhere private, because it contains student data.
2. **Assign a program to the one Student who has none.** After `20261208000000` they cannot see
   courses or submit until they have one. The owner decides which program.
3. **Read-only checks** (SQL editor, or Claude with permission to run read-only queries):
   - every letter maps to a course whose Professor has `role = 'professor'` (the `20261204` preflight);
   - `excuse_letters` has only `excuse_letters_status_check` and `excuse_letters_check1` as status checks;
   - `claim_student_decision_notification(uuid, uuid)` has the reviewed result shape and no other callers;
   - no other function writes `excuse_letters.status`;
   - `public.account_invitations` does not exist yet;
   - the program-scoping counts in `supabase/tests/README.md` (courses without a program,
     students without a program, cross-program enrollments).
4. **Vercel Production variables:** check that `APP_URL` (https), `GMAIL_USER`,
   `GMAIL_APP_PASSWORD`, `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are set for Production.
5. Pick a quiet time and tell Deans and Professors not to decide letters for about 15 minutes.

## The window

1. Apply `20261204000000_simplify_academic_workflows.sql`.
2. Apply `20261207000000_two_stage_excuse_letter_approval.sql`.
3. Apply `20261208000000_account_invitations_and_program_scoping.sql`.

   Each file runs in its own transaction with preflight checks. If one aborts, that file changed
   nothing. **Stop there.** Do not deploy, and fix the cause first. The files already applied stay
   applied, so the site is degraded until the window is finished.

   Apply them with Supabase `apply_migration`, so that they are recorded in the migration history.
   Then rename the repository files to the recorded versions, as was done for the `20261205*`
   files. The SQL editor runs them but leaves no history.
4. Deploy the matching code to Production right away. Vercel deploys Production from `main`:
   merge `feature/two-stage-invitations` into `main` and push.
5. Run the read-only verification queries in `supabase/tests/README.md`.
6. Smoke test with real accounts, in read-only ways first: the Dean sees pending letters, a
   Professor sees their approved letters, a Student sees their history. Then do one real Dean
   decision on a pending letter.

## After the window

- Supabase → Authentication → Sign In / Providers → "Allow new users to sign up" → **Off**.
- Invite Professors with `node scripts/invite-professor.js <email>`. Once they register, grant
  their programs and courses with the Dean tools.
- Fix the Preview environment: give Preview its own Supabase project, or stop sharing
  `VITE_SUPABASE_URL` and `VITE_SUPABASE_PUBLISHABLE_KEY` with Production. Today they are shared,
  so a preview deployment talks to the production database.

## Production read-only check results (2026-12-07)

Passed:

- all 26 letters (11 pending, 10 approved, 5 disapproved) map to a valid Professor;
- `recipient_professor_id` is absent, so `20261204` has not been applied yet;
- the status checks are exactly `excuse_letters_status_check` and `excuse_letters_check1`;
- the claim RPC has the reviewed shape, with no dependents and no other callers;
- no other function writes the letter status;
- all helper functions and tables the migrations need are present;
- `account_invitations` does not exist yet;
- 0 courses without a program and 0 cross-program enrollments.

Needs action: **1 Student has no program.**

Drift found. Migration `20261110130000_professor_evidence_access_and_course_rls.sql` was never
applied to production: its 2 helper functions and 4 RESTRICTIVE policies are absent, and production
has no restrictive policies at all. `20261204` dropped two of those policies without `IF EXISTS`,
so it would have aborted. It now uses `DROP POLICY IF EXISTS` for them and creates them, so
production gets the evidence-scoping policies that the tests cover. The two course policies from
`20261110130000` (`course_enrollments_select_authorized_scope` and
`course_offerings_select_authorized_scope`) are still absent in production, while the test harness
has them. Applying `20261110130000` is a separate hardening decision.

The other objects missing from older migrations are expected: two policies were dropped by later
migrations, and `get_excuse_letter_notification_recipients` and `get_authorized_letter_*` are not
called by the app.

## Known gaps in the evidence

- The real-PostgreSQL harness replays a modified chain: it skips `20261205150857` and
  `20261206060432` and applies files in filename order, whereas production applied `20261205*`
  before `20261204`. The objects changed by `20261204` do not overlap with the migrations that
  production already has, so the end state should be the same. It has not been run against a
  copy of production.
- No end-to-end run against hosted Supabase (Auth, Storage, e-mail) has been done.

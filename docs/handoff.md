# Securitres handoff notes

## Source code

The handoff branch is `fix/registration-react-import`. It contains the current registration identity, course assignment, student enrollment, and student letter changes. The `main` branch has not been changed by this work. Once the branch is pushed, teammates can get it with:

```powershell
git fetch origin
git switch --track origin/fix/registration-react-import
npm ci
```

Use `.env.example` to identify required variable names. Do not commit real credentials. `VITE_*` values are browser-visible; Supabase secret/service-role keys, the student-number HMAC key, email credentials, and `CRON_SECRET` must remain server-only. A teammate can review and run the source without Vercel access; they need Vercel project access only to manage or deploy the hosted site.

## Supabase production status

The latest migration history returned by Supabase contains these entries:

- `20261205143610_registration_identity_provisioning`
- `20261205143857_revoke_legacy_registration_rpc`
- `20261205150857_registration_identity_service_role_key_compat`
- `20261206060432_allow_registration_history_account_removal`

The corresponding SQL files are included under `supabase/migrations/`. The last migration permits deletion of an Auth account while keeping its completed registration request and timestamp; it clears the request's Auth user link. The broken Professor account has **not** been deleted.

The Supabase migration history did not list `20261204000000_simplify_academic_workflows.sql` when checked. Treat that migration as pending until the live schema is checked. It changes course offering and letter-recipient behavior, so do not apply it to production without reviewing its preflight and existing course/letter data. The history also did not list the two `20261115...` registration migrations; verify whether their schema changes exist before applying them. Migration history and actual schema can differ when earlier SQL was applied outside tracked migrations.

Pushing the handoff branch automatically created a ready Vercel preview for commit `aa35506`; it is not production. The latest production deployment shown by Vercel still points to the previous commit `7595d46` (checked 2026-12-06). No production deployment was initiated as part of this handoff. Applying app code changes that depend on pending database migrations without matching schema can cause registration or course workflows to fail.

## Local work and validation

This branch is prepared for source handoff; it is not merged into `main`. The `.env.local` file and secret values are not part of this handoff. Tests and production deployment have not been run as part of handoff preparation.

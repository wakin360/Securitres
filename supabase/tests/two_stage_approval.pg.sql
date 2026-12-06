-- Two-stage excuse-letter approval: scenarios executed on a REAL PostgreSQL server.
--
-- Run with supabase/tests/run-real-pg.sh (applies the migration chain first) or:
--   psql -v ON_ERROR_STOP=1 -d <db with all migrations through 20261207000000 applied> \
--        -f supabase/tests/two_stage_approval.pg.sql
-- It creates synthetic users/letters only (example.invalid addresses) in the target database.
-- NEVER run it against production or any database holding real data.
--
-- Sessions are emulated with SET ROLE + request.jwt.claim.sub, so RLS and Storage policies
-- are really evaluated. This is NOT a hosted Supabase stack (see supabase/tests/README.md).

\set ON_ERROR_STOP on
\set QUIET on

DROP SCHEMA IF EXISTS harness CASCADE;
CREATE SCHEMA harness;
GRANT USAGE ON SCHEMA harness TO PUBLIC;

CREATE TABLE harness.results (n serial, name text, ok boolean, detail text);
GRANT ALL ON harness.results TO PUBLIC;
GRANT ALL ON SEQUENCE harness.results_n_seq TO PUBLIC;

-- Canonical unpadded base64url of n repeated bytes (the validator decodes and re-encodes).
CREATE FUNCTION harness.b64u(p_bytes bytea) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT translate(rtrim(replace(encode(p_bytes, 'base64'), chr(10), ''), '='), '+/', '-_') $$;

CREATE FUNCTION harness.env(p text DEFAULT 'x') RETURNS jsonb LANGUAGE sql IMMUTABLE AS $$
  SELECT jsonb_build_object('formatVersion', 1, 'kekVersion', 1, 'plaintextType', 'string',
    'ciphertext', harness.b64u(convert_to(p, 'utf8')),
    'iv', harness.b64u(decode(repeat('61', 12), 'hex')),
    'tag', harness.b64u(decode(repeat('62', 16), 'hex')),
    'wrappedDek', harness.b64u(decode(repeat('63', 32), 'hex')),
    'dekWrapIv', harness.b64u(decode(repeat('64', 12), 'hex')),
    'dekWrapTag', harness.b64u(decode(repeat('65', 16), 'hex'))) $$;

CREATE FUNCTION harness.as_user(p_id uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claim.sub', p_id::text, true);
  PERFORM set_config('request.jwt.claim.role', 'authenticated', true);
  EXECUTE 'SET LOCAL ROLE authenticated';
END $$;
CREATE FUNCTION harness.as_service() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE 'RESET ROLE';
  PERFORM set_config('request.jwt.claim.sub', '', true);
  PERFORM set_config('request.jwt.claim.role', 'service_role', true);
  EXECUTE 'SET LOCAL ROLE service_role';
END $$;
CREATE FUNCTION harness.as_owner() RETURNS void LANGUAGE plpgsql AS $$
BEGIN EXECUTE 'RESET ROLE'; PERFORM set_config('request.jwt.claim.sub', '', true); END $$;

CREATE FUNCTION harness.check(p_name text, p_ok boolean, p_detail text DEFAULT NULL) RETURNS void
LANGUAGE sql AS $$ INSERT INTO harness.results (name, ok, detail) VALUES (p_name, coalesce(p_ok, false), p_detail) $$;

-- Passes only if p_sql raises exactly SQLSTATE p_state.
CREATE FUNCTION harness.expect_error(p_name text, p_sql text, p_state text) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
  BEGIN
    EXECUTE p_sql;
    INSERT INTO harness.results (name, ok, detail) VALUES (p_name, false, 'no error raised');
  EXCEPTION WHEN OTHERS THEN
    INSERT INTO harness.results (name, ok, detail)
    VALUES (p_name, SQLSTATE = p_state, 'SQLSTATE ' || SQLSTATE || ': ' || left(SQLERRM, 120));
  END;
END $$;

CREATE FUNCTION harness.cnt(p_sql text) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE v bigint; BEGIN EXECUTE p_sql INTO v; RETURN v; END $$;

-- ----------------------------------------------------------------------------------------
-- Fixtures (owner session; synthetic data only)
-- ----------------------------------------------------------------------------------------
DO $$
DECLARE
  v_prog uuid;
BEGIN
  SELECT id INTO v_prog FROM public.academic_programs WHERE canonical_name = 'BS Information Technology';
  INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
    ('00000000-0000-0000-0000-0000000000d1', 'dean@example.invalid', now()),
    ('00000000-0000-0000-0000-000000000051', 'student@example.invalid', now()),
    ('00000000-0000-0000-0000-0000000000a2', 'prof2@example.invalid', now()),
    ('00000000-0000-0000-0000-000000000052', 'student2@example.invalid', now());
  INSERT INTO public.profiles (id, role, full_name, student_number, program_id) VALUES
    ('00000000-0000-0000-0000-0000000000d1', 'dean', 'Harness Dean', NULL, NULL),
    ('00000000-0000-0000-0000-0000000000a2', 'professor', 'Harness Professor Two', NULL, NULL),
    ('00000000-0000-0000-0000-000000000051', 'student', 'Harness Student', 'H-0001', v_prog),
    ('00000000-0000-0000-0000-000000000052', 'student', 'Harness Student Two', 'H-0002', v_prog)
  ON CONFLICT (id) DO UPDATE SET role = EXCLUDED.role, full_name = EXCLUDED.full_name,
    student_number = EXCLUDED.student_number, program_id = EXCLUDED.program_id;
  INSERT INTO public.dean_program_assignments (dean_id, program_id, assigned_by)
  VALUES ('00000000-0000-0000-0000-0000000000d1', v_prog, '00000000-0000-0000-0000-0000000000d1');
  INSERT INTO public.course_enrollments (course_id, student_id) VALUES
    ('00000000-0000-0000-0000-0000000000c0', '00000000-0000-0000-0000-000000000051'),
    ('00000000-0000-0000-0000-0000000000c0', '00000000-0000-0000-0000-000000000052');
  INSERT INTO storage.buckets (id, name) VALUES ('excuse-evidence', 'excuse-evidence')
  ON CONFLICT DO NOTHING;
END $$;

-- Handy constants
-- P1 = ...a1 (recipient at submission), P2 = ...a2 (course reassigned to them later)
-- D = ...d1, S = ...51, CO = ...c0 (TEST101 / A)

-- A letter inserted as submitted, with one evidence file (row + Storage object).
CREATE FUNCTION harness.submit(p_id uuid, p_student uuid, p_recipient uuid) RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_path text := p_student || '/' || p_id || '/' || gen_random_uuid() || '.pdf';
BEGIN
  INSERT INTO public.excuse_letters (id, student_id, course_id, recipient_professor_id, student_section,
    absence_start_envelope, absence_end_envelope, reason_envelope)
  VALUES (p_id, p_student, '00000000-0000-0000-0000-0000000000c0', p_recipient, 'A',
    harness.env('2026-12-01'), harness.env('2026-12-02'), harness.env('reason'));
  INSERT INTO public.excuse_evidence (letter_id, storage_path, original_filename_envelope, mime_type, size_bytes)
  VALUES (p_id, v_path, harness.env('f.pdf'), 'application/pdf', 100);
  INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('excuse-evidence', v_path, p_student);
END $$;

CREATE FUNCTION harness.dean_decide(p_letter uuid, p_decision text, p_comment text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM harness.as_service();
  PERFORM * FROM public.decide_excuse_letter_encrypted('00000000-0000-0000-0000-0000000000d1', p_letter,
    p_decision, gen_random_uuid(),
    CASE WHEN p_comment IS NULL THEN NULL ELSE harness.env(p_comment) END,
    CASE WHEN p_comment IS NULL THEN NULL ELSE harness.env(p_comment) END);
  PERFORM harness.as_owner();
END $$;

CREATE FUNCTION harness.prof_decide(p_prof uuid, p_letter uuid, p_decision text, p_comment text DEFAULT NULL)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  PERFORM harness.as_service();
  PERFORM * FROM public.decide_excuse_letter_as_professor_encrypted(p_prof, p_letter,
    p_decision, gen_random_uuid(),
    CASE WHEN p_comment IS NULL THEN NULL ELSE harness.env(p_comment) END,
    CASE WHEN p_comment IS NULL THEN NULL ELSE harness.env(p_comment) END);
  PERFORM harness.as_owner();
END $$;

-- What can this user see for this letter? 5 surfaces: letter, events, evidence, storage, identity RPC
CREATE FUNCTION harness.surfaces(p_user uuid, p_letter uuid) RETURNS text LANGUAGE plpgsql AS $$
DECLARE r text;
BEGIN
  PERFORM harness.as_user(p_user);
  r := format('letter=%s events=%s evidence=%s storage=%s identity=%s',
    harness.cnt(format('select count(*) from public.excuse_letters where id = %L', p_letter)),
    harness.cnt(format('select count(*) from public.letter_status_events where letter_id = %L', p_letter)),
    harness.cnt(format('select count(*) from public.excuse_evidence where letter_id = %L', p_letter)),
    harness.cnt(format($q$select count(*) from storage.objects o join public.excuse_evidence e on e.storage_path = o.name where e.letter_id = %L$q$, p_letter)),
    CASE WHEN EXISTS (SELECT 1 FROM public.profiles WHERE id = p_user AND role = 'professor')
         THEN harness.cnt(format('select count(*) from public.get_professor_approved_letter_student_identity(%L)', p_letter))
         ELSE -1 END);
  PERFORM harness.as_owner();
  RETURN r;
END $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA harness TO PUBLIC;

-- ========================================================================================
-- R1/R2/R3: reassignment after Dean approval
-- ========================================================================================
DO $$
DECLARE
  L_OLD constant uuid := '10000000-0000-0000-0000-000000000001';
  L_NEW constant uuid := '10000000-0000-0000-0000-000000000002';
  P1 constant uuid := '00000000-0000-0000-0000-0000000000a1';
  P2 constant uuid := '00000000-0000-0000-0000-0000000000a2';
  S  constant uuid := '00000000-0000-0000-0000-000000000051';
  v_s text;
BEGIN
  PERFORM harness.submit(L_OLD, S, P1);
  PERFORM harness.dean_decide(L_OLD, 'approved', 'Dean ok');
  -- before reassignment P1 sees everything about it
  PERFORM harness.check('[sanity] recipient P1 sees dean_approved letter on all surfaces',
    harness.surfaces(P1, L_OLD) = 'letter=1 events=1 evidence=1 storage=1 identity=1', harness.surfaces(P1, L_OLD));

  -- reassign the course offering to P2 (the only thing that changes)
  UPDATE public.course_offerings SET professor_id = P2 WHERE id = '00000000-0000-0000-0000-0000000000c0';

  v_s := harness.surfaces(P1, L_OLD);
  PERFORM harness.check('[R1] original Professor keeps access after reassignment while awaiting decision',
    v_s = 'letter=1 events=1 evidence=1 storage=1 identity=1', v_s);
  v_s := harness.surfaces(P2, L_OLD);
  PERFORM harness.check('[R2] newly assigned Professor cannot access the older letter (any surface)',
    v_s = 'letter=0 events=0 evidence=0 storage=0 identity=0', v_s);

  -- a letter submitted AFTER the reassignment, through the real creation RPC
  PERFORM harness.as_service();
  PERFORM * FROM public.create_student_excuse_letter_encrypted(L_NEW, S,
    '00000000-0000-0000-0000-0000000000c0', P2, 'A',
    harness.env('2026-12-03'), harness.env('2026-12-04'), harness.env('r2'), harness.env('0000'));
  PERFORM harness.as_owner();
  INSERT INTO public.excuse_evidence (letter_id, storage_path, original_filename_envelope, mime_type, size_bytes)
  VALUES (L_NEW, S || '/' || L_NEW || '/' || gen_random_uuid() || '.pdf', harness.env('g.pdf'), 'application/pdf', 100);
  INSERT INTO storage.objects (bucket_id, name, owner)
    SELECT 'excuse-evidence', storage_path, S FROM public.excuse_evidence WHERE letter_id = L_NEW;
  PERFORM harness.dean_decide(L_NEW, 'approved');
  v_s := harness.surfaces(P2, L_NEW);
  PERFORM harness.check('[R3] newly assigned Professor can access letters submitted after reassignment',
    v_s = 'letter=1 events=1 evidence=1 storage=1 identity=1', v_s);
  v_s := harness.surfaces(P1, L_NEW);
  PERFORM harness.check('[R3b] previous Professor cannot access letters submitted after reassignment',
    v_s = 'letter=0 events=0 evidence=0 storage=0 identity=0', v_s);
  PERFORM harness.check('[R3c] creation RPC recorded the then-current Professor (P2)',
    (SELECT recipient_professor_id = P2 FROM public.excuse_letters WHERE id = L_NEW));
END $$;

-- ========================================================================================
-- R4: Dean-rejected letters are invisible to every Professor; R6a Student/Dean keep access
-- ========================================================================================
DO $$
DECLARE
  L constant uuid := '10000000-0000-0000-0000-000000000003';
  P1 constant uuid := '00000000-0000-0000-0000-0000000000a1';
  P2 constant uuid := '00000000-0000-0000-0000-0000000000a2';
  S  constant uuid := '00000000-0000-0000-0000-000000000051';
  D  constant uuid := '00000000-0000-0000-0000-0000000000d1';
  v_s text;
BEGIN
  PERFORM harness.submit(L, S, P1);
  PERFORM harness.dean_decide(L, 'disapproved', 'Not valid');
  v_s := harness.surfaces(P1, L);
  PERFORM harness.check('[R4] Dean-rejected letter: recorded Professor sees nothing',
    v_s = 'letter=0 events=0 evidence=0 storage=0 identity=0', v_s);
  v_s := harness.surfaces(P2, L);
  PERFORM harness.check('[R4] Dean-rejected letter: other Professor sees nothing',
    v_s = 'letter=0 events=0 evidence=0 storage=0 identity=0', v_s);
  PERFORM harness.check('[R4] Dean rejection is final: status disapproved, no Professor fields',
    (SELECT status = 'disapproved' AND professor_decided_by IS NULL FROM public.excuse_letters WHERE id = L));
  v_s := harness.surfaces(S, L);
  PERFORM harness.check('[R6] Student keeps access to a Dean-rejected letter', v_s LIKE 'letter=1 events=1 evidence=1 storage=1%', v_s);
  v_s := harness.surfaces(D, L);
  PERFORM harness.check('[R6] Dean keeps access to a Dean-rejected letter', v_s LIKE 'letter=1 events=1 evidence=1 storage=1%', v_s);
END $$;

-- ========================================================================================
-- R5/R6: Professor disapproval -> Professor loses access; Student and Dean keep it
-- ========================================================================================
DO $$
DECLARE
  L constant uuid := '10000000-0000-0000-0000-000000000004';
  P1 constant uuid := '00000000-0000-0000-0000-0000000000a1';
  P2 constant uuid := '00000000-0000-0000-0000-0000000000a2';
  S  constant uuid := '00000000-0000-0000-0000-000000000051';
  D  constant uuid := '00000000-0000-0000-0000-0000000000d1';
  v_s text;
  v_row record;
BEGIN
  -- L is routed to P1: recreate the letter against P1 while the offering belongs to P2
  PERFORM harness.submit(L, S, P1);
  PERFORM harness.dean_decide(L, 'approved', 'Dean ok');
  v_s := harness.surfaces(P1, L);
  PERFORM harness.check('[R5-pre] recorded Professor sees the Dean-approved letter', v_s = 'letter=1 events=1 evidence=1 storage=1 identity=1', v_s);
  PERFORM harness.prof_decide(P1, L, 'disapproved', 'Prof says no');
  v_s := harness.surfaces(P1, L);
  PERFORM harness.check('[R5] Professor loses ALL access (letter, events, evidence, storage, identity) after disapproving',
    v_s = 'letter=0 events=0 evidence=0 storage=0 identity=0', v_s);
  v_s := harness.surfaces(P2, L);
  PERFORM harness.check('[R5] other Professor has no access to a Professor-disapproved letter',
    v_s = 'letter=0 events=0 evidence=0 storage=0 identity=0', v_s);
  v_s := harness.surfaces(S, L);
  PERFORM harness.check('[R6] Student keeps letter, full audit history (2 events), evidence and storage',
    v_s LIKE 'letter=1 events=2 evidence=1 storage=1%', v_s);
  v_s := harness.surfaces(D, L);
  PERFORM harness.check('[R6] Dean keeps letter, full audit history (2 events), evidence and storage',
    v_s LIKE 'letter=1 events=2 evidence=1 storage=1%', v_s);
  SELECT status, professor_comment_envelope IS NOT NULL AS pc, dean_comment_envelope IS NOT NULL AS dc,
         professor_decided_by INTO v_row FROM public.excuse_letters WHERE id = L;
  PERFORM harness.check('[R6] decision and both comment envelopes are preserved',
    v_row.status = 'disapproved' AND v_row.pc AND v_row.dc AND v_row.professor_decided_by = P1);
  PERFORM harness.check('[R6] audit history attributes each stage to its actor',
    (SELECT array_agg(old_status || '>' || new_status || '@' || actor_id ORDER BY created_at, new_status)
       = ARRAY['pending>dean_approved@' || D, 'dean_approved>disapproved@' || P1]
     FROM public.letter_status_events WHERE letter_id = L)
    OR (SELECT count(*) = 2 AND bool_or(actor_id = D AND new_status = 'dean_approved') AND bool_or(actor_id = P1 AND new_status = 'disapproved')
        FROM public.letter_status_events WHERE letter_id = L));
  -- the Professor can no longer finalize again either
  PERFORM harness.expect_error('[R5] a second Professor decision on the same letter is rejected',
    format('select * from public.decide_excuse_letter_as_professor_encrypted(%L, %L, ''approved'', gen_random_uuid(), null, null)', P1, L), 'P0001');
END $$;
-- that last call ran as owner (superuser) so it exercised the RPC itself, not grants.

-- ========================================================================================
-- R7: a Professor cannot decide another Professor's letter
-- ========================================================================================
DO $$
DECLARE
  L constant uuid := '10000000-0000-0000-0000-000000000005';
  P1 constant uuid := '00000000-0000-0000-0000-0000000000a1';
  P2 constant uuid := '00000000-0000-0000-0000-0000000000a2';
  S  constant uuid := '00000000-0000-0000-0000-000000000051';
BEGIN
  PERFORM harness.submit(L, S, P1);
  PERFORM harness.dean_decide(L, 'approved');
  PERFORM harness.as_service();
  PERFORM harness.expect_error('[R7] RPC refuses a different Professor (current offering Professor P2) deciding P1''s letter',
    format('select * from public.decide_excuse_letter_as_professor_encrypted(%L, %L, ''approved'', gen_random_uuid(), null, null)', P2, L), '42501');
  PERFORM harness.as_owner();
  PERFORM harness.check('[R7] the letter is still awaiting P1', (SELECT status = 'dean_approved' FROM public.excuse_letters WHERE id = L));
  -- direct table writes by an authenticated session are impossible
  PERFORM harness.as_user(P2);
  PERFORM harness.expect_error('[R7] a signed-in Professor has no direct UPDATE on excuse_letters',
    format('update public.excuse_letters set status = ''approved'' where id = %L', L), '42501');
  PERFORM harness.as_owner();
  PERFORM harness.as_user(P2);
  PERFORM harness.expect_error('[R7] a signed-in Professor cannot call the decision RPC directly (service_role only)',
    format('select * from public.decide_excuse_letter_as_professor_encrypted(%L, %L, ''approved'', gen_random_uuid(), null, null)', P2, L), '42501');
  PERFORM harness.as_owner();
  -- the recorded recipient can
  PERFORM harness.prof_decide(P1, L, 'approved', 'fine');
  PERFORM harness.check('[R7] recorded recipient finalizes: approved + professor attribution',
    (SELECT status = 'approved' AND professor_decided_by = P1 FROM public.excuse_letters WHERE id = L));
  PERFORM harness.check('[R5b] Professor-approved letter stays visible to the recipient (read-only)',
    harness.surfaces(P1, L) = 'letter=1 events=2 evidence=1 storage=1 identity=1', harness.surfaces(P1, L));
  PERFORM harness.check('[R5b] ... and invisible to another Professor',
    harness.surfaces(P2, L) = 'letter=0 events=0 evidence=0 storage=0 identity=0', harness.surfaces(P2, L));
END $$;

-- ========================================================================================
-- R8: service role cannot finalize without the recorded Professor's decision
-- ========================================================================================
DO $$
DECLARE
  L constant uuid := '10000000-0000-0000-0000-000000000006';
  L2 constant uuid := '10000000-0000-0000-0000-000000000016';
  P1 constant uuid := '00000000-0000-0000-0000-0000000000a1';
  P2 constant uuid := '00000000-0000-0000-0000-0000000000a2';
  S  constant uuid := '00000000-0000-0000-0000-000000000051';
BEGIN
  PERFORM harness.submit(L, S, P1);
  PERFORM harness.submit(L2, S, P1);
  PERFORM harness.dean_decide(L, 'approved');
  PERFORM harness.as_service();
  PERFORM harness.expect_error('[R8] bare status flip dean_approved->approved by service role',
    format('update public.excuse_letters set status = ''approved'' where id = %L', L), '42501');
  PERFORM harness.expect_error('[R8] bare status flip dean_approved->disapproved by service role',
    format('update public.excuse_letters set status = ''disapproved'' where id = %L', L), '42501');
  PERFORM harness.expect_error('[R8] finalize attributed to a DIFFERENT Professor (P2)',
    format($q$update public.excuse_letters set status='approved', professor_decided_by=%L, professor_decided_at=now(), professor_decision_event_id=gen_random_uuid() where id=%L$q$, P2, L), '42501');
  PERFORM harness.expect_error('[R8] finalize attributed to the Dean instead of a Professor',
    format($q$update public.excuse_letters set status='approved', professor_decided_by=%L, professor_decided_at=now(), professor_decision_event_id=gen_random_uuid() where id=%L$q$, '00000000-0000-0000-0000-0000000000d1', L), '42501');
  PERFORM harness.expect_error('[R8] finalize attributed to P1 but without an audit event id',
    format($q$update public.excuse_letters set status='approved', professor_decided_by=%L, professor_decided_at=now() where id=%L$q$, P1, L), '42501');
  PERFORM harness.expect_error('[R8] pending -> approved directly (skipping both stages)',
    format('update public.excuse_letters set status = ''approved'' where id = %L', L2), '23514');
  PERFORM harness.expect_error('[R8] pending -> dean_approved by a non-Dean actor',
    format($q$update public.excuse_letters set status='dean_approved', decided_at=now(), decided_by=%L, decision_event_id=gen_random_uuid() where id=%L$q$, P1, L2), '42501');
  PERFORM harness.expect_error('[R8] Professor fields on a pending letter',
    format($q$update public.excuse_letters set professor_decided_by=%L, professor_decided_at=now() where id=%L$q$, P1, L2), '23514');
  PERFORM harness.expect_error('[R8] Professor comment envelope planted on a dean_approved letter (trigger; the state CHECK is the 2nd line)',
    format($q$update public.excuse_letters set professor_comment_envelope=harness.env('x') where id=%L$q$, L), '42501');
  PERFORM harness.as_owner();
  PERFORM harness.check('[R8] letter unchanged after all rejected attempts',
    (SELECT status = 'dean_approved' AND professor_decided_by IS NULL FROM public.excuse_letters WHERE id = L));
  PERFORM harness.as_service();
  PERFORM harness.expect_error('[R8] legacy decide_excuse_letter() can no longer record a decision (trigger)',
    format($q$select public.decide_excuse_letter(%L, 'approved', null)$q$, L2), '42501');
  PERFORM harness.as_user('00000000-0000-0000-0000-0000000000d1');
  PERFORM harness.expect_error('[R8] legacy decide_excuse_letter() is no longer executable by authenticated',
    format($q$select public.decide_excuse_letter(%L, 'approved', null)$q$, L2), '42501');
  PERFORM harness.as_owner();
END $$;

-- ========================================================================================
-- R9: recipient reassignment rejected at the database level
-- ========================================================================================
DO $$
DECLARE
  Lp constant uuid := '10000000-0000-0000-0000-000000000007'; -- pending
  Ld constant uuid := '10000000-0000-0000-0000-000000000008'; -- dean_approved
  Lf constant uuid := '10000000-0000-0000-0000-000000000009'; -- final
  P1 constant uuid := '00000000-0000-0000-0000-0000000000a1';
  P2 constant uuid := '00000000-0000-0000-0000-0000000000a2';
  S  constant uuid := '00000000-0000-0000-0000-000000000051';
  v_l uuid; v_state text;
BEGIN
  PERFORM harness.submit(Lp, S, P1);
  PERFORM harness.submit(Ld, S, P1); PERFORM harness.dean_decide(Ld, 'approved');
  PERFORM harness.submit(Lf, S, P1); PERFORM harness.dean_decide(Lf, 'approved'); PERFORM harness.prof_decide(P1, Lf, 'approved');
  FOREACH v_l IN ARRAY ARRAY[Lp, Ld, Lf] LOOP
    v_state := (SELECT status FROM public.excuse_letters WHERE id = v_l);
    PERFORM harness.as_owner();
    PERFORM harness.expect_error(format('[R9] owner/superuser cannot change recipient (%s)', v_state),
      format('update public.excuse_letters set recipient_professor_id = %L where id = %L', P2, v_l), '42501');
    PERFORM harness.as_service();
    PERFORM harness.expect_error(format('[R9] service role cannot change recipient (%s)', v_state),
      format('update public.excuse_letters set recipient_professor_id = %L where id = %L', P2, v_l), '42501');
    PERFORM harness.expect_error(format('[R9] service role cannot change student_section (%s)', v_state),
      format($q$update public.excuse_letters set student_section = 'Z' where id = %L$q$, v_l), '42501');
    PERFORM harness.expect_error(format('[R9] recipient change smuggled in with an otherwise-valid update (%s)', v_state),
      format('update public.excuse_letters set recipient_professor_id = %L, reason = reason where id = %L', P2, v_l), '42501');
    PERFORM harness.expect_error(format('[R9] owner cannot change course_id (%s)', v_state),
      format($q$update public.excuse_letters set course_id = (select id from public.course_offerings where id <> course_id limit 1) where id = %L$q$, v_l), '42501');
    PERFORM harness.as_owner();
    PERFORM harness.check(format('[R9] recipient is still P1 (%s)', v_state),
      (SELECT recipient_professor_id = P1 FROM public.excuse_letters WHERE id = v_l));
  END LOOP;
  -- defense in depth: even with the legacy trigger DISABLED by the table owner, the new trigger blocks it
  ALTER TABLE public.excuse_letters DISABLE TRIGGER excuse_letters_recipient_immutable;
  PERFORM harness.expect_error('[R9] recipient change still rejected with excuse_letters_recipient_immutable disabled',
    format('update public.excuse_letters set recipient_professor_id = %L where id = %L', P2, Lp), '42501');
  ALTER TABLE public.excuse_letters ENABLE TRIGGER excuse_letters_recipient_immutable;
  -- recipient profile cannot be deleted from under a letter
  PERFORM harness.expect_error('[R9] recipient Professor profile cannot be deleted while letters reference it (FK RESTRICT)',
    format('delete from public.profiles where id = %L', P1), '23503');
  -- harmless update that does not touch the recipient still works
  UPDATE public.excuse_letters SET reason = reason WHERE id = Lp;
  PERFORM harness.check('[R9] unrelated no-op update on a pending letter is still allowed', true);
  -- reassigning the COURSE does not move any existing letter
  UPDATE public.course_offerings SET professor_id = P1 WHERE id = '00000000-0000-0000-0000-0000000000c0';
  UPDATE public.course_offerings SET professor_id = P2 WHERE id = '00000000-0000-0000-0000-0000000000c0';
  PERFORM harness.check('[R9] repeated course reassignment leaves every existing letter''s recipient untouched',
    (SELECT bool_and(recipient_professor_id = P1) FROM public.excuse_letters WHERE id IN (Lp, Ld, Lf)));
END $$;

-- ========================================================================================
-- R10: Dean fields/comments are frozen during Professor finalization and afterwards
-- ========================================================================================
DO $$
DECLARE
  L  constant uuid := '10000000-0000-0000-0000-000000000010';
  Lc constant uuid := '10000000-0000-0000-0000-000000000011'; -- Dean approved WITHOUT a comment
  P1 constant uuid := '00000000-0000-0000-0000-0000000000a1';
  S  constant uuid := '00000000-0000-0000-0000-000000000051';
  v_fin text := $f$status='approved', professor_decided_by='00000000-0000-0000-0000-0000000000a1',
    professor_decided_at=now(), professor_decision_event_id=gen_random_uuid()$f$;
BEGIN
  PERFORM harness.submit(L, S, P1); PERFORM harness.dean_decide(L, 'approved', 'Dean original comment');
  PERFORM harness.submit(Lc, S, P1); PERFORM harness.dean_decide(Lc, 'approved');
  PERFORM harness.as_service();
  PERFORM harness.expect_error('[R10] finalization cannot change decided_by',
    format($q$update public.excuse_letters set %s, decided_by=%L where id=%L$q$, v_fin, P1, L), '42501');
  PERFORM harness.expect_error('[R10] finalization cannot change decided_at',
    format($q$update public.excuse_letters set %s, decided_at=now() - interval '1 day' where id=%L$q$, v_fin, L), '42501');
  PERFORM harness.expect_error('[R10] finalization cannot change decision_event_id',
    format($q$update public.excuse_letters set %s, decision_event_id=gen_random_uuid() where id=%L$q$, v_fin, L), '42501');
  PERFORM harness.expect_error('[R10] finalization cannot replace the Dean comment envelope',
    format($q$update public.excuse_letters set %s, dean_comment_envelope=harness.env('forged') where id=%L$q$, v_fin, L), '42501');
  PERFORM harness.expect_error('[R10] finalization cannot erase the Dean comment envelope',
    format($q$update public.excuse_letters set %s, dean_comment_envelope=null where id=%L$q$, v_fin, L), '42501');
  PERFORM harness.expect_error('[R10] finalization cannot replace the Dean audit-comment envelope',
    format($q$update public.excuse_letters set %s, decision_event_comment_envelope=harness.env('forged') where id=%L$q$, v_fin, L), '42501');
  PERFORM harness.expect_error('[R10] finalization cannot plant a plaintext Dean comment',
    format($q$update public.excuse_letters set %s, dean_comment='forged' where id=%L$q$, v_fin, Lc), '42501');
  PERFORM harness.expect_error('[R10] finalization cannot add a Dean comment where there was none',
    format($q$update public.excuse_letters set %s, dean_comment_envelope=harness.env('late') where id=%L$q$, v_fin, Lc), '42501');
  PERFORM harness.expect_error('[R10] Professor comment and its audit comment must come together',
    format($q$update public.excuse_letters set %s, professor_comment_envelope=harness.env('x') where id=%L$q$, v_fin, L), '23514');
  PERFORM harness.as_owner();
  PERFORM harness.check('[R10] Dean record intact after every rejected attempt',
    (SELECT status = 'dean_approved' AND decided_by = '00000000-0000-0000-0000-0000000000d1' AND dean_comment_envelope IS NOT NULL
       FROM public.excuse_letters WHERE id = L));
  -- legitimate finalization with a Professor comment
  PERFORM harness.prof_decide(P1, L, 'approved', 'Prof comment');
  PERFORM harness.as_service();
  PERFORM harness.expect_error('[R10b] after finalization: professor_decided_by cannot change',
    format($q$update public.excuse_letters set professor_decided_by='00000000-0000-0000-0000-0000000000a2' where id=%L$q$, L), '42501');
  PERFORM harness.expect_error('[R10b] after finalization: professor_decided_at cannot change',
    format($q$update public.excuse_letters set professor_decided_at=now() + interval '1 day' where id=%L$q$, L), '42501');
  PERFORM harness.expect_error('[R10b] after finalization: professor_decision_event_id cannot change',
    format($q$update public.excuse_letters set professor_decision_event_id=gen_random_uuid() where id=%L$q$, L), '42501');
  PERFORM harness.expect_error('[R10b] after finalization: Professor comment cannot be erased',
    format($q$update public.excuse_letters set professor_comment_envelope=null where id=%L$q$, L), '42501');
  PERFORM harness.expect_error('[R10b] after finalization: Professor audit comment cannot be erased',
    format($q$update public.excuse_letters set professor_decision_event_comment_envelope=null where id=%L$q$, L), '42501');
  PERFORM harness.expect_error('[R10b] after finalization: Dean decider cannot change',
    format($q$update public.excuse_letters set decided_by=%L where id=%L$q$, P1, L), '42501');
  PERFORM harness.expect_error('[R10b] after finalization: Dean comment cannot be erased',
    format($q$update public.excuse_letters set dean_comment_envelope=null where id=%L$q$, L), '42501');
  PERFORM harness.expect_error('[R10b] final status cannot be reversed (approved -> dean_approved)',
    format($q$update public.excuse_letters set status='dean_approved' where id=%L$q$, L), '23514');
  PERFORM harness.expect_error('[R10b] final status cannot be flipped (approved -> disapproved)',
    format($q$update public.excuse_letters set status='disapproved' where id=%L$q$, L), '23514');
  -- the one documented allowance: re-wrapping an existing envelope (key rotation) is still possible
  UPDATE public.excuse_letters SET professor_comment_envelope = harness.env('rewrapped'),
    dean_comment_envelope = harness.env('rewrapped2') WHERE id = L;
  PERFORM harness.check('[R10b] envelope re-wrap (non-null -> non-null, key rotation) remains possible', true);
  PERFORM harness.as_owner();
END $$;

-- ========================================================================================
-- R12: legacy approved letters remain final, readable, and never need a second decision
-- ========================================================================================
DO $$
DECLARE
  LA constant uuid := '10000000-0000-0000-0000-000000000012';
  LD constant uuid := '10000000-0000-0000-0000-000000000013';
  P1 constant uuid := '00000000-0000-0000-0000-0000000000a1';
  P2 constant uuid := '00000000-0000-0000-0000-0000000000a2';
  S  constant uuid := '00000000-0000-0000-0000-000000000051';
  D  constant uuid := '00000000-0000-0000-0000-0000000000d1';
  v_s text;
BEGIN
  -- Rows exactly as the old single-stage flow left them (inserted directly: no UPDATE trigger).
  PERFORM harness.submit(LA, S, P1); PERFORM harness.submit(LD, S, P1);
  UPDATE public.excuse_letters SET status = 'approved' WHERE false; -- no-op
  ALTER TABLE public.excuse_letters DISABLE TRIGGER excuse_letters_enforce_status_transition;
  ALTER TABLE public.excuse_letters DISABLE TRIGGER on_excuse_letter_status_changed;
  UPDATE public.excuse_letters SET status = 'approved', decided_at = now() - interval '30 days', decided_by = D,
         dean_comment = 'legacy plaintext comment' WHERE id = LA;
  UPDATE public.excuse_letters SET status = 'disapproved', decided_at = now() - interval '30 days', decided_by = D,
         dean_comment = 'legacy plaintext rejection comment' WHERE id = LD;
  ALTER TABLE public.excuse_letters ENABLE TRIGGER excuse_letters_enforce_status_transition;
  ALTER TABLE public.excuse_letters ENABLE TRIGGER on_excuse_letter_status_changed;

  v_s := harness.surfaces(P1, LA);
  PERFORM harness.check('[R12] legacy approved letter is readable by its recipient under existing rules',
    v_s = 'letter=1 events=0 evidence=1 storage=1 identity=1', v_s);
  PERFORM harness.check('[R12] legacy approved letter is not readable by another Professor',
    harness.surfaces(P2, LA) = 'letter=0 events=0 evidence=0 storage=0 identity=0');
  PERFORM harness.check('[R12] legacy Dean-rejected letter is not readable by any Professor',
    harness.surfaces(P1, LD) = 'letter=0 events=0 evidence=0 storage=0 identity=0'
    AND harness.surfaces(P2, LD) = 'letter=0 events=0 evidence=0 storage=0 identity=0');
  PERFORM harness.as_service();
  PERFORM harness.expect_error('[R12] no second decision: Professor RPC on a legacy approved letter',
    format('select * from public.decide_excuse_letter_as_professor_encrypted(%L, %L, ''disapproved'', gen_random_uuid(), null, null)', P1, LA), 'P0001');
  PERFORM harness.expect_error('[R12] no second decision: Dean RPC on a legacy approved letter',
    format('select * from public.decide_excuse_letter_encrypted(%L, %L, ''disapproved'', gen_random_uuid(), null, null)', D, LA), 'P0001');
  PERFORM harness.expect_error('[R12] legacy approved cannot be flipped',
    format($q$update public.excuse_letters set status='disapproved' where id=%L$q$, LA), '23514');
  PERFORM harness.expect_error('[R12] legacy approved cannot be re-opened to dean_approved',
    format($q$update public.excuse_letters set status='dean_approved' where id=%L$q$, LA), '23514');
  PERFORM harness.expect_error('[R12] a Professor decision cannot be bolted onto a legacy approval',
    format($q$update public.excuse_letters set professor_decided_by=%L, professor_decided_at=now(), professor_decision_event_id=gen_random_uuid() where id=%L$q$, P1, LA), '42501');
  PERFORM harness.expect_error('[R12] legacy Dean rejection cannot become Professor-visible by adding Professor fields',
    format($q$update public.excuse_letters set professor_decided_by=%L, professor_decided_at=now(), professor_decision_event_id=gen_random_uuid() where id=%L$q$, P1, LD), '42501');
  PERFORM harness.as_owner();
  -- The backfill path (plaintext Dean comment -> envelope, plaintext cleared) must still work.
  UPDATE public.excuse_letters SET dean_comment_envelope = harness.env('legacy plaintext comment'), dean_comment = NULL WHERE id = LA;
  PERFORM harness.check('[R12] backfill of a legacy plaintext Dean comment into an envelope still works', true);
  PERFORM harness.expect_error('[R12] ... but clearing a legacy plaintext comment WITHOUT an envelope is refused',
    format($q$update public.excuse_letters set dean_comment=null where id=%L$q$, LD), '42501');
  v_s := harness.surfaces(S, LA);
  PERFORM harness.check('[R12] Student keeps the legacy approved letter', v_s LIKE 'letter=1%', v_s);
  v_s := harness.surfaces(D, LA);
  PERFORM harness.check('[R12] Dean keeps the legacy approved letter', v_s LIKE 'letter=1%', v_s);
END $$;

-- ========================================================================================
-- Notification claim/retry state machine at the database level (supports R11)
-- ========================================================================================
DO $$
DECLARE
  L constant uuid := '10000000-0000-0000-0000-000000000020';
  Ld constant uuid := '10000000-0000-0000-0000-000000000021';
  P1 constant uuid := '00000000-0000-0000-0000-0000000000a1';
  P2 constant uuid := '00000000-0000-0000-0000-0000000000a2';
  S  constant uuid := '00000000-0000-0000-0000-000000000051';
  D  constant uuid := '00000000-0000-0000-0000-0000000000d1';
  r record; v_token uuid;
BEGIN
  PERFORM harness.submit(L, S, P1); PERFORM harness.dean_decide(L, 'approved'); PERFORM harness.prof_decide(P1, L, 'disapproved', 'no');
  PERFORM harness.submit(Ld, S, P1); PERFORM harness.dean_decide(Ld, 'approved');
  PERFORM harness.as_service();
  PERFORM harness.expect_error('[R11db] a Dean-approved (intermediate) letter has no notification to claim',
    format('select * from public.claim_student_decision_notification(%L, %L)', Ld, P1), '42501');
  PERFORM harness.expect_error('[R11db] a different Professor cannot claim the notification',
    format('select * from public.claim_student_decision_notification(%L, %L)', L, P2), '42501');
  PERFORM harness.expect_error('[R11db] the Dean cannot claim a Professor''s final-decision notification',
    format('select * from public.claim_student_decision_notification(%L, %L)', L, D), '42501');
  SELECT * INTO r FROM public.claim_student_decision_notification(L, P1);
  PERFORM harness.check('[R11db] recorded Professor claims a Professor-DISAPPROVED letter notification (no letter access needed)',
    r.outcome = 'claimed' AND r.reviewer_role = 'professor' AND r.decision = 'disapproved' AND r.claim_token IS NOT NULL, r.outcome);
  v_token := r.claim_token;
  SELECT * INTO r FROM public.claim_student_decision_notification(L, P1);
  PERFORM harness.check('[R11db] concurrent second claim is refused (in_progress)', r.outcome = 'in_progress', r.outcome);
  PERFORM public.finish_student_decision_notification(L, 'disapproved', v_token, 'failed', 'SEND_FAILED');
  SELECT * INTO r FROM public.claim_student_decision_notification(L, P1);
  PERFORM harness.check('[R11db] failed attempt is not retryable inside the 5 minute window (retry_wait)', r.outcome = 'retry_wait', r.outcome);
  PERFORM harness.as_owner();
  PERFORM harness.check('[R11db] failure is persisted in the database (survives any page reload)',
    (SELECT status = 'failed' AND error_code = 'SEND_FAILED' AND attempt_count = 1
       FROM public.student_decision_notifications WHERE letter_id = L AND notification_type = 'disapproved'));
  UPDATE public.student_decision_notifications SET last_attempt_at = now() - interval '6 minutes' WHERE letter_id = L;
  PERFORM harness.as_service();
  SELECT * INTO r FROM public.claim_student_decision_notification(L, P1);
  PERFORM harness.check('[R11db] retry is claimable after the cooldown (attempt 2)', r.outcome = 'claimed', r.outcome);
  v_token := r.claim_token;
  PERFORM public.finish_student_decision_notification(L, 'disapproved', v_token, 'sent', NULL);
  SELECT * INTO r FROM public.claim_student_decision_notification(L, P1);
  PERFORM harness.check('[R11db] after success it is idempotent (already_sent, no second email)', r.outcome = 'already_sent', r.outcome);
  PERFORM harness.as_owner();
  PERFORM harness.check('[R11db] exactly one notification row per letter/decision',
    (SELECT count(*) = 1 AND max(attempt_count) = 2 FROM public.student_decision_notifications WHERE letter_id = L));
  -- A Professor has no direct table access to the delivery rows (served via the API instead).
  PERFORM harness.as_user(P1);
  PERFORM harness.check('[R11db] Professor sees no student_decision_notifications rows through RLS',
    harness.cnt('select count(*) from public.student_decision_notifications') = 0);
  PERFORM harness.as_owner();
  -- Dean still sees the delivery state of their own final decision
  PERFORM harness.submit('10000000-0000-0000-0000-000000000022', S, P1);
  PERFORM harness.dean_decide('10000000-0000-0000-0000-000000000022', 'disapproved');
  PERFORM harness.as_service();
  PERFORM * FROM public.claim_student_decision_notification('10000000-0000-0000-0000-000000000022', D);
  PERFORM harness.as_user(D);
  PERFORM harness.check('[R11db] Dean sees the delivery row for their own final decision via RLS',
    harness.cnt($q$select count(*) from public.student_decision_notifications where letter_id = '10000000-0000-0000-0000-000000000022'$q$) = 1);
  PERFORM harness.as_owner();
END $$;

-- ========================================================================================
-- Migration-level checks
-- ========================================================================================
DO $$
BEGIN
  PERFORM harness.check('[mig] exactly the two legacy constraints were replaced; unrelated checks remain',
    (SELECT count(*) FROM pg_constraint WHERE conrelid = 'public.excuse_letters'::regclass AND conname IN ('excuse_letters_status_check', 'excuse_letters_check1')) = 0
    AND (SELECT count(*) FROM pg_constraint WHERE conrelid = 'public.excuse_letters'::regclass AND conname IN
         ('excuse_letters_check', 'excuse_letters_reason_check', 'excuse_letters_dean_comment_envelope_phase1_check',
          'excuse_letters_two_stage_status_check', 'excuse_letters_two_stage_state_check')) = 5);
  PERFORM harness.check('[mig] helper treats disapproved as never Professor-visible',
    NOT securitres_private.professor_may_view_letter('disapproved')
    AND securitres_private.professor_may_view_letter('dean_approved')
    AND securitres_private.professor_may_view_letter('approved')
    AND NOT securitres_private.professor_may_view_letter('pending'));
  PERFORM harness.check('[mig] claim RPC and finish RPC are service_role only',
    has_function_privilege('service_role', 'public.claim_student_decision_notification(uuid,uuid)', 'execute')
    AND NOT has_function_privilege('authenticated', 'public.claim_student_decision_notification(uuid,uuid)', 'execute')
    AND NOT has_function_privilege('anon', 'public.claim_student_decision_notification(uuid,uuid)', 'execute'));
  PERFORM harness.check('[mig] both decision RPCs are service_role only',
    has_function_privilege('service_role', 'public.decide_excuse_letter_as_professor_encrypted(uuid,uuid,text,uuid,jsonb,jsonb)', 'execute')
    AND NOT has_function_privilege('authenticated', 'public.decide_excuse_letter_as_professor_encrypted(uuid,uuid,text,uuid,jsonb,jsonb)', 'execute')
    AND NOT has_function_privilege('authenticated', 'public.decide_excuse_letter_encrypted(uuid,uuid,text,uuid,jsonb,jsonb)', 'execute'));
  PERFORM harness.check('[mig] transition trigger is enabled and fires BEFORE UPDATE',
    (SELECT tgenabled = 'O' AND (tgtype & 2) = 2 AND (tgtype & 16) = 16 FROM pg_trigger WHERE tgname = 'excuse_letters_enforce_status_transition'));
END $$;

-- ----------------------------------------------------------------------------------------
\set QUIET off
\pset format aligned
SELECT CASE WHEN ok THEN 'PASS' ELSE 'FAIL' END AS result, name, CASE WHEN ok THEN '' ELSE detail END AS detail
FROM harness.results ORDER BY n;
SELECT count(*) FILTER (WHERE ok) AS passed, count(*) FILTER (WHERE NOT ok) AS failed, count(*) AS total FROM harness.results;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM harness.results WHERE NOT ok) THEN RAISE EXCEPTION 'two_stage_approval.pg.sql: % scenario check(s) failed', (SELECT count(*) FROM harness.results WHERE NOT ok); END IF;
END $$;

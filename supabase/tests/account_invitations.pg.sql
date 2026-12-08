-- Invitations + academic-program scoping (20261208000000), executed on a REAL PostgreSQL server.
-- Runs after two_stage_approval.pg.sql in the same disposable database (reuses its harness.*
-- helpers). Synthetic data only. NEVER run against production or shared databases.
\set ON_ERROR_STOP on
\set QUIET on
TRUNCATE harness.results;

-- Fixtures: program A = BS Information Technology (exists), program B = BS Architecture.
-- Dean D (assigned to A by the earlier script) is also assigned to B. Professor PA is
-- authorized (by the Dean, through the real RPC) for A and B; PX has no authorization.
DO $$
DECLARE
  D  constant uuid := '00000000-0000-0000-0000-0000000000d1';
  PA constant uuid := '00000000-0000-0000-0000-0000000000b1';
  PX constant uuid := '00000000-0000-0000-0000-0000000000b2';
  v_a uuid; v_b uuid;
BEGIN
  SELECT id INTO v_a FROM public.academic_programs WHERE canonical_name = 'BS Information Technology';
  INSERT INTO public.academic_programs (canonical_name) VALUES ('BS Architecture') RETURNING id INTO v_b;
  INSERT INTO public.dean_program_assignments (dean_id, program_id, assigned_by) VALUES (D, v_b, D);
  INSERT INTO auth.users (id, email, email_confirmed_at) VALUES
    (PA, 'prof-a@example.invalid', now()), (PX, 'prof-x@example.invalid', now());
  UPDATE public.profiles SET role = 'professor', full_name = 'Invite Prof A' WHERE id = PA;
  UPDATE public.profiles SET role = 'professor', full_name = 'Invite Prof X' WHERE id = PX;
  -- Grants are made through the same function as before, as the database owner acting for
  -- Dean D (EXECUTE was moved to the developer admin page by 20261206191106).
  PERFORM set_config('request.jwt.claim.sub', D::text, true);
  PERFORM public.grant_professor_program_authorization(PA, v_a);
  PERFORM public.grant_professor_program_authorization(PA, v_b);
  PERFORM harness.as_owner();
  INSERT INTO public.course_offerings (id, course_code, course_name, section, professor_id, program_id) VALUES
    ('00000000-0000-0000-0000-0000000000ca', 'IT201', 'Databases', 'A', PA, v_a),
    ('00000000-0000-0000-0000-0000000000cb', 'AR101', 'Design Studio', 'A', PA, v_b);
END $$;

CREATE FUNCTION harness.prog(p_name text) RETURNS uuid LANGUAGE sql SECURITY DEFINER AS
  $$ SELECT id FROM public.academic_programs WHERE canonical_name = p_name $$;
CREATE FUNCTION harness.h(p_seed text) RETURNS text LANGUAGE sql AS
  $$ SELECT encode(sha256(convert_to(p_seed, 'utf8')), 'hex') $$;
-- Simulates what the API does at registration: create the Auth user for the invitation.
CREATE FUNCTION harness.new_auth_user(p_id uuid, p_email text, p_invitation uuid) RETURNS void LANGUAGE sql AS
  $$ INSERT INTO auth.users (id, email, email_confirmed_at, raw_user_meta_data)
     VALUES (p_id, p_email, now(), CASE WHEN p_invitation IS NULL THEN '{}'::jsonb ELSE jsonb_build_object('invitation_id', p_invitation) END) $$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA harness TO PUBLIC;

-- ========================================================================================
-- Creating invitations
-- ========================================================================================
DO $$
DECLARE
  PA constant uuid := '00000000-0000-0000-0000-0000000000b1';
  PX constant uuid := '00000000-0000-0000-0000-0000000000b2';
  S  constant uuid := '00000000-0000-0000-0000-000000000051';
  D  constant uuid := '00000000-0000-0000-0000-0000000000d1';
  r record; v_first uuid;
BEGIN
  PERFORM harness.as_user(PA);
  SELECT * INTO r FROM public.create_student_invitation(harness.h('t1'), '  New.Student@Example.INVALID ', harness.prog('BS Information Technology'));
  PERFORM harness.check('[INV1] authorized Professor invites a Student; e-mail normalized; 72h expiry',
    r.email = 'new.student@example.invalid' AND r.expires_at BETWEEN now() + interval '71 hours' AND now() + interval '73 hours', r.email);
  v_first := r.id;
  PERFORM harness.as_owner();
  PERFORM harness.check('[INV1] only the token DIGEST is stored, tied to inviter, role and program',
    (SELECT token_hash = harness.h('t1') AND role = 'student' AND invited_by = PA AND status = 'pending'
       AND program_id = harness.prog('BS Information Technology') FROM public.account_invitations WHERE id = v_first));

  PERFORM harness.as_user(PX);
  PERFORM harness.expect_error('[INV2] Professor without program authorization cannot invite',
    format('select * from public.create_student_invitation(%L, %L, %L)', harness.h('t2'), 'x2@example.invalid', harness.prog('BS Information Technology')), '42501');
  PERFORM harness.as_user(S);
  PERFORM harness.expect_error('[INV2] a Student cannot invite',
    format('select * from public.create_student_invitation(%L, %L, %L)', harness.h('t3'), 'x3@example.invalid', harness.prog('BS Information Technology')), '42501');
  PERFORM harness.as_user(D);
  PERFORM harness.expect_error('[INV2] a Dean cannot use the Student invitation RPC',
    format('select * from public.create_student_invitation(%L, %L, %L)', harness.h('t4'), 'x4@example.invalid', harness.prog('BS Information Technology')), '42501');
  PERFORM harness.as_user(PA);
  PERFORM harness.expect_error('[INV2] Professors cannot create Professor invitations (service-role only)',
    format('select * from public.create_professor_invitation(%L, %L)', harness.h('t5'), 'p5@example.invalid'), '42501');
  PERFORM harness.expect_error('[INV3] an e-mail that already has an account cannot be invited',
    format('select * from public.create_student_invitation(%L, %L, %L)', harness.h('t6'), 'STUDENT@example.invalid', harness.prog('BS Information Technology')), '23505');
  PERFORM harness.expect_error('[INV3] malformed e-mail is rejected',
    format('select * from public.create_student_invitation(%L, %L, %L)', harness.h('t7'), 'not-an-email', harness.prog('BS Information Technology')), '22023');
  PERFORM harness.expect_error('[INV3] a raw (unhashed) token is rejected',
    format('select * from public.create_student_invitation(%L, %L, %L)', 'plain-token', 'x8@example.invalid', harness.prog('BS Information Technology')), '22023');

  -- Re-invite replaces the pending invitation (one pending per address)
  SELECT * INTO r FROM public.create_student_invitation(harness.h('t1b'), 'new.student@example.invalid', harness.prog('BS Information Technology'));
  PERFORM harness.as_owner();
  PERFORM harness.check('[INV4] re-inviting revokes the previous pending invitation',
    (SELECT status = 'revoked' AND revoked_at IS NOT NULL FROM public.account_invitations WHERE id = v_first)
    AND (SELECT count(*) = 1 FROM public.account_invitations WHERE email = 'new.student@example.invalid' AND status = 'pending'));

  -- Direct table access
  PERFORM harness.as_user(PA);
  PERFORM harness.expect_error('[INV5] signed-in users cannot read the invitations table directly',
    'select count(*) from public.account_invitations', '42501');
  PERFORM harness.as_user(PA);
  PERFORM harness.expect_error('[INV5] signed-in users cannot insert invitations directly',
    format($q$insert into public.account_invitations (email, role, program_id, invited_by, token_hash, expires_at) values ('y@example.invalid','student',%L,%L,%L, now() + interval '1 day')$q$,
      harness.prog('BS Information Technology'), PA, harness.h('t9')), '42501');
  PERFORM harness.as_service();
  PERFORM harness.check('[INV5] service role can read invitations',
    harness.cnt('select count(*) from public.account_invitations') >= 2);
  PERFORM harness.expect_error('[INV5] even the service role cannot write the table directly (only via RPCs)',
    format($q$update public.account_invitations set status = 'pending' where id = %L$q$, v_first), '42501');
  PERFORM harness.as_owner();
END $$;

-- ========================================================================================
-- Completing invitations
-- ========================================================================================
DO $$
DECLARE
  PA constant uuid := '00000000-0000-0000-0000-0000000000b1';
  U1 constant uuid := '00000000-0000-0000-0000-0000000000e1';
  U2 constant uuid := '00000000-0000-0000-0000-0000000000e2';
  U3 constant uuid := '00000000-0000-0000-0000-0000000000e3';
  v_inv uuid; v_res jsonb; v_idx text := repeat('a', 64);
BEGIN
  SELECT id INTO v_inv FROM public.account_invitations WHERE token_hash = harness.h('t1b');
  PERFORM harness.as_service();
  PERFORM harness.check('[REG1] the page lookup shows e-mail, role and program for a usable invitation',
    (SELECT usable AND email = 'new.student@example.invalid' AND role = 'student' AND program_name = 'BS Information Technology'
       FROM public.get_account_invitation(harness.h('t1b'))));
  PERFORM harness.check('[REG1] an unknown token returns nothing',
    NOT EXISTS (SELECT 1 FROM public.get_account_invitation(harness.h('nope'))));
  PERFORM harness.check('[REG1] the revoked first link is reported unusable',
    (SELECT NOT usable FROM public.get_account_invitation(harness.h('t1'))));
  PERFORM harness.as_owner();

  -- An account NOT created for this invitation (same e-mail, no marker) cannot claim it.
  PERFORM harness.new_auth_user(U3, 'other.person@example.invalid', NULL);
  PERFORM harness.as_service();
  PERFORM harness.expect_error('[REG2] an unrelated account cannot complete the invitation',
    format('select public.complete_account_invitation(%L, %L, harness.env(''n''), harness.env(''s''), %L, harness.env(''p''))', harness.h('t1b'), U3, v_idx), '42501');
  PERFORM harness.as_owner();

  PERFORM harness.new_auth_user(U1, 'new.student@example.invalid', v_inv);
  PERFORM harness.check('[REG3] the new Auth user starts as a blank profile (role student, no program, no identity)',
    (SELECT role = 'student' AND program_id IS NULL AND full_name_envelope IS NULL FROM public.profiles WHERE id = U1));
  PERFORM harness.as_service();
  PERFORM harness.expect_error('[REG3] Student identity fields are required for a Student invitation',
    format('select public.complete_account_invitation(%L, %L, harness.env(''n''), null, null, null)', harness.h('t1b'), U1), '23514');
  v_res := public.complete_account_invitation(harness.h('t1b'), U1, harness.env('Student Name'), harness.env('2026-0099'), v_idx, harness.env('BS Information Technology'));
  PERFORM harness.check('[REG3] invited Student completes registration', v_res ->> 'role' = 'student', v_res::text);
  PERFORM harness.as_owner();
  PERFORM harness.check('[REG3] profile: student role, invitation program, encrypted name/number/program, no plaintext',
    (SELECT role = 'student' AND program_id = harness.prog('BS Information Technology')
       AND full_name_envelope IS NOT NULL AND full_name IS NULL
       AND student_number_envelope IS NOT NULL AND student_number IS NULL AND student_number_index = v_idx
       AND program_envelope IS NOT NULL AND program IS NULL FROM public.profiles WHERE id = U1));
  PERFORM harness.check('[REG3] invitation marked used by that account',
    (SELECT status = 'used' AND used_by = U1 AND used_at IS NOT NULL FROM public.account_invitations WHERE id = v_inv));

  PERFORM harness.as_service();
  v_res := public.complete_account_invitation(harness.h('t1b'), U1, harness.env('Student Name'), harness.env('2026-0099'), v_idx, harness.env('BS Information Technology'));
  PERFORM harness.check('[REG4] a lost-response retry by the same account is idempotent', v_res ->> 'status' = 'completed');
  PERFORM harness.expect_error('[REG4] a used invitation cannot be reused by another account',
    format('select public.complete_account_invitation(%L, %L, harness.env(''n''), harness.env(''s''), %L, harness.env(''p''))', harness.h('t1b'), U3, repeat('b', 64)), 'P0002');
  PERFORM harness.check('[REG4] the used invitation is reported unusable to the page',
    (SELECT NOT usable FROM public.get_account_invitation(harness.h('t1b'))));
  PERFORM harness.as_owner();

  -- Expired invitation
  PERFORM harness.as_user(PA);
  PERFORM * FROM public.create_student_invitation(harness.h('t10'), 'late@example.invalid', harness.prog('BS Information Technology'));
  PERFORM harness.as_owner();
  UPDATE public.account_invitations SET created_at = now() - interval '4 days', expires_at = now() - interval '1 day'
   WHERE token_hash = harness.h('t10');
  PERFORM harness.new_auth_user(U2, 'late@example.invalid', (SELECT id FROM public.account_invitations WHERE token_hash = harness.h('t10')));
  PERFORM harness.as_service();
  PERFORM harness.expect_error('[REG5] an expired invitation cannot be completed',
    format('select public.complete_account_invitation(%L, %L, harness.env(''n''), harness.env(''s''), %L, harness.env(''p''))', harness.h('t10'), U2, repeat('c', 64)), 'P0002');
  PERFORM harness.check('[REG5] an expired invitation is reported unusable', (SELECT NOT usable FROM public.get_account_invitation(harness.h('t10'))));
  PERFORM harness.as_owner();
  PERFORM harness.check('[REG5] the account stays a blank student profile with no program', (SELECT program_id IS NULL AND full_name_envelope IS NULL FROM public.profiles WHERE id = U2));
END $$;

DO $$
DECLARE
  PA constant uuid := '00000000-0000-0000-0000-0000000000b1';
  D  constant uuid := '00000000-0000-0000-0000-0000000000d1';
  U4 constant uuid := '00000000-0000-0000-0000-0000000000e4';
  U5 constant uuid := '00000000-0000-0000-0000-0000000000e5';
  U6 constant uuid := '00000000-0000-0000-0000-0000000000e6';
  U7 constant uuid := '00000000-0000-0000-0000-0000000000e7';
  v_res jsonb;
BEGIN
  -- Duplicate student number
  PERFORM harness.as_user(PA);
  PERFORM * FROM public.create_student_invitation(harness.h('t11'), 'dup@example.invalid', harness.prog('BS Information Technology'));
  PERFORM harness.as_owner();
  PERFORM harness.new_auth_user(U4, 'dup@example.invalid', (SELECT id FROM public.account_invitations WHERE token_hash = harness.h('t11')));
  PERFORM harness.as_service();
  PERFORM harness.expect_error('[REG6] a student number already registered is rejected (unique index)',
    format('select public.complete_account_invitation(%L, %L, harness.env(''n''), harness.env(''s''), %L, harness.env(''p''))', harness.h('t11'), U4, repeat('a', 64)), '23505');
  PERFORM harness.check('[REG6] ... and the invitation stays usable for a corrected retry', (SELECT usable FROM public.get_account_invitation(harness.h('t11'))));
  PERFORM harness.as_owner();

  -- The inviting Professor loses program authorization before the Student registers
  PERFORM harness.as_user(PA);
  PERFORM * FROM public.create_student_invitation(harness.h('t12'), 'arch@example.invalid', harness.prog('BS Architecture'));
  PERFORM harness.as_owner();
  PERFORM set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000d1', true);
  PERFORM public.revoke_professor_program_authorization(PA, harness.prog('BS Architecture'));
  PERFORM harness.as_owner();
  PERFORM harness.new_auth_user(U5, 'arch@example.invalid', (SELECT id FROM public.account_invitations WHERE token_hash = harness.h('t12')));
  PERFORM harness.as_service();
  PERFORM harness.expect_error('[REG7] completion re-checks the inviter''s program authorization',
    format('select public.complete_account_invitation(%L, %L, harness.env(''n''), harness.env(''s''), %L, harness.env(''p''))', harness.h('t12'), U5, repeat('d', 64)), '42501');
  PERFORM harness.as_owner();
  PERFORM set_config('request.jwt.claim.sub', '00000000-0000-0000-0000-0000000000d1', true);
  PERFORM public.grant_professor_program_authorization(PA, harness.prog('BS Architecture'));
  PERFORM harness.as_owner();

  -- Professor invitation (developer path, service role)
  PERFORM harness.as_service();
  PERFORM * FROM public.create_professor_invitation(harness.h('t13'), 'new.prof@example.invalid');
  PERFORM harness.as_owner();
  PERFORM harness.check('[PINV1] developer-issued Professor invitation has no program and no inviter',
    (SELECT role = 'professor' AND program_id IS NULL AND invited_by IS NULL FROM public.account_invitations WHERE token_hash = harness.h('t13')));
  PERFORM harness.new_auth_user(U6, 'new.prof@example.invalid', (SELECT id FROM public.account_invitations WHERE token_hash = harness.h('t13')));
  PERFORM harness.as_service();
  PERFORM harness.expect_error('[PINV2] a Professor invitation cannot carry Student identity (no role tampering)',
    format('select public.complete_account_invitation(%L, %L, harness.env(''n''), harness.env(''s''), %L, harness.env(''p''))', harness.h('t13'), U6, repeat('e', 64)), '23514');
  v_res := public.complete_account_invitation(harness.h('t13'), U6, harness.env('Prof New'), NULL, NULL, NULL);
  PERFORM harness.as_owner();
  PERFORM harness.check('[PINV2] the invitee becomes a Professor with an encrypted name (role from the invitation)',
    v_res ->> 'role' = 'professor'
    AND (SELECT role = 'professor' AND full_name_envelope IS NOT NULL AND full_name IS NULL AND program_id IS NULL FROM public.profiles WHERE id = U6));
  -- Dean invitations exist since 20261206200441, but only developers can issue them; a
  -- Professor's (or anyone's) client session cannot.
  PERFORM harness.check('[PINV3] Dean invitations are developer-only: no client role can execute the Professor/Dean invitation RPCs',
    NOT has_function_privilege('authenticated', 'public.create_professor_invitation(text,text)', 'execute')
    AND NOT has_function_privilege('anon', 'public.create_professor_invitation(text,text)', 'execute'));
  PERFORM harness.as_user(U6);
  PERFORM harness.expect_error('[PINV3] a new Professor cannot change their own role',
    format($q$update public.profiles set role = 'dean' where id = %L$q$, U6), '42501');
  PERFORM harness.as_owner();

  -- An account that already has identity data cannot be taken over by an invitation
  PERFORM harness.as_service();
  PERFORM * FROM public.create_professor_invitation(harness.h('t14'), 'filled@example.invalid');
  PERFORM harness.as_owner();
  PERFORM harness.new_auth_user(U7, 'filled@example.invalid', (SELECT id FROM public.account_invitations WHERE token_hash = harness.h('t14')));
  UPDATE public.profiles SET full_name = 'Already Here' WHERE id = U7;
  PERFORM harness.as_service();
  PERFORM harness.expect_error('[REG8] only a fresh, blank profile can be completed',
    format('select public.complete_account_invitation(%L, %L, harness.env(''n''), null, null, null)', harness.h('t14'), U7), '42501');
  PERFORM harness.as_owner();
END $$;

-- ========================================================================================
-- Academic-program scoping: enrollment and submission
-- ========================================================================================
DO $$
DECLARE
  PA constant uuid := '00000000-0000-0000-0000-0000000000b1';
  U1 constant uuid := '00000000-0000-0000-0000-0000000000e1'; -- BSIT student registered above
  CA constant uuid := '00000000-0000-0000-0000-0000000000ca'; -- IT201 (BSIT), taught by PA
  CB constant uuid := '00000000-0000-0000-0000-0000000000cb'; -- AR101 (Architecture), taught by PA
  v_n integer;
BEGIN
  PERFORM harness.as_user(PA);
  v_n := public.enroll_student_in_assigned_courses(U1, ARRAY[CA]);
  PERFORM harness.check('[ENR1] Professor enrolls a Student of the same program in their own course', v_n = 1, v_n::text);
  v_n := public.enroll_student_in_assigned_courses(U1, ARRAY[CA]);
  PERFORM harness.check('[ENR2] duplicate enrollment is prevented (0 new rows)', v_n = 0, v_n::text);
  PERFORM harness.expect_error('[ENR3] a course of another program is refused even though the Professor teaches it',
    format('select public.enroll_student_in_assigned_courses(%L, ARRAY[%L]::uuid[])', U1, CB), '42501');
  PERFORM harness.as_user('00000000-0000-0000-0000-0000000000b2');
  PERFORM harness.expect_error('[ENR4] another Professor cannot enroll Students into PA''s course',
    format('select public.enroll_student_in_assigned_courses(%L, ARRAY[%L]::uuid[])', U1, CA), '42501');
  PERFORM harness.as_user(U1);
  PERFORM harness.expect_error('[ENR5] a Student cannot enroll themselves',
    format('select public.enroll_student_in_assigned_courses(%L, ARRAY[%L]::uuid[])', U1, CA), '42501');
  PERFORM harness.as_owner();
  PERFORM harness.check('[ENR] exactly one enrollment row exists', (SELECT count(*) = 1 FROM public.course_enrollments WHERE student_id = U1));

  -- Submission: same-program course with its Professor works and records the recipient
  PERFORM harness.as_service();
  PERFORM * FROM public.create_student_excuse_letter_encrypted('20000000-0000-0000-0000-000000000001', U1, CA, PA, 'IT 2A',
    harness.env('2026-12-01'), harness.env('2026-12-01'), harness.env('r'), harness.env('0917'));
  PERFORM harness.as_owner();
  PERFORM harness.check('[SUB1] letter stores course, recipient Professor and section; starts pending',
    (SELECT course_id = CA AND recipient_professor_id = PA AND student_section = 'IT 2A' AND status = 'pending'
       FROM public.excuse_letters WHERE id = '20000000-0000-0000-0000-000000000001'));

  -- A legacy cross-program enrollment (inserted directly, as old data could be) is not usable.
  INSERT INTO public.course_enrollments (course_id, student_id) VALUES (CB, U1);
  PERFORM harness.as_service();
  PERFORM harness.expect_error('[SUB2] cannot submit for a course outside the Student''s program (even if enrolled)',
    format($q$select * from public.create_student_excuse_letter_encrypted(gen_random_uuid(), %L, %L, %L, 'A', harness.env('a'), harness.env('a'), harness.env('a'), harness.env('a'))$q$, U1, CB, PA), '42501');
  PERFORM harness.expect_error('[SUB3] cannot pair a course with a Professor who does not teach it',
    format($q$select * from public.create_student_excuse_letter_encrypted(gen_random_uuid(), %L, %L, %L, 'A', harness.env('a'), harness.env('a'), harness.env('a'), harness.env('a'))$q$, U1, CA, '00000000-0000-0000-0000-0000000000b2'), '42501');
  PERFORM harness.as_owner();
  PERFORM harness.check('[MIG] existing data preserved: the legacy cross-program enrollment row was not deleted',
    (SELECT count(*) = 1 FROM public.course_enrollments WHERE student_id = U1 AND course_id = CB));
END $$;

-- Dean routing for the new letter: the program's Dean sees it, an unrelated Dean does not.
DO $$
DECLARE
  D  constant uuid := '00000000-0000-0000-0000-0000000000d1';
  D2 constant uuid := '00000000-0000-0000-0000-0000000000d2';
  L constant uuid := '20000000-0000-0000-0000-000000000001';
BEGIN
  INSERT INTO auth.users (id, email, email_confirmed_at) VALUES (D2, 'dean2@example.invalid', now());
  UPDATE public.profiles SET role = 'dean', full_name = 'Dean Two' WHERE id = D2;
  PERFORM harness.as_user(D);
  PERFORM harness.check('[DEAN1] the Dean assigned to the Student''s program can read the letter',
    harness.cnt(format('select count(*) from public.excuse_letters where id = %L', L)) = 1);
  PERFORM harness.as_user(D2);
  PERFORM harness.check('[DEAN2] an unassigned Dean cannot read it',
    harness.cnt(format('select count(*) from public.excuse_letters where id = %L', L)) = 0);
  PERFORM harness.as_service();
  PERFORM harness.expect_error('[DEAN2] ... nor decide it',
    format('select * from public.decide_excuse_letter_encrypted(%L, %L, ''approved'', gen_random_uuid(), null, null)', D2, L), '42501');
  PERFORM * FROM public.decide_excuse_letter_encrypted(D, L, 'approved', gen_random_uuid(), NULL, NULL);
  PERFORM harness.as_owner();
  PERFORM harness.check('[DEAN3] the program Dean''s approval routes it to the recorded Professor',
    (SELECT status = 'dean_approved' AND recipient_professor_id = '00000000-0000-0000-0000-0000000000b1' FROM public.excuse_letters WHERE id = L));
END $$;

\set QUIET off
\pset format aligned
SELECT CASE WHEN ok THEN 'PASS' ELSE 'FAIL' END AS result, name, CASE WHEN ok THEN '' ELSE detail END AS detail
FROM harness.results ORDER BY n;
SELECT count(*) FILTER (WHERE ok) AS passed, count(*) FILTER (WHERE NOT ok) AS failed, count(*) AS total FROM harness.results;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM harness.results WHERE NOT ok) THEN RAISE EXCEPTION 'account_invitations.pg.sql: % check(s) failed', (SELECT count(*) FROM harness.results WHERE NOT ok); END IF;
END $$;

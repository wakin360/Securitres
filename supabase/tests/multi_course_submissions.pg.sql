-- Multi-course submissions (20261208060000), executed on a REAL PostgreSQL server.
-- Runs after account_invitations.pg.sql in the same disposable database and reuses its
-- fixtures and the harness.* helpers. Synthetic data only. NEVER run against real data.
\set ON_ERROR_STOP on
\set QUIET on
TRUNCATE harness.results;

-- Fixtures. Student U1 (BSIT, registered by invitation earlier) is enrolled in IT201 (taught by
-- PA). Add two more BSIT offerings taught by other Professors and enroll U1 in them.
--   CA = IT201 by PA, CC = IT202 by P1, CD = IT203 by P2, CB = AR101 (Architecture) by PA
DO $$
DECLARE
  v_it uuid := (SELECT id FROM public.academic_programs WHERE canonical_name = 'BS Information Technology');
  U1 constant uuid := '00000000-0000-0000-0000-0000000000e1';
BEGIN
  INSERT INTO public.course_offerings (id, course_code, course_name, section, professor_id, program_id) VALUES
    ('00000000-0000-0000-0000-0000000000cc', 'IT202', 'Networks', 'A', '00000000-0000-0000-0000-0000000000a1', v_it),
    ('00000000-0000-0000-0000-0000000000cd', 'IT203', 'Security', 'A', '00000000-0000-0000-0000-0000000000a2', v_it);
  INSERT INTO public.course_enrollments (course_id, student_id) VALUES
    ('00000000-0000-0000-0000-0000000000cc', U1),
    ('00000000-0000-0000-0000-0000000000cd', U1);
END $$;

-- Builds the p_letters item the API would send for one course.
CREATE FUNCTION harness.mc_item(p_letter uuid, p_course uuid, p_prof uuid) RETURNS jsonb LANGUAGE sql AS $$
  SELECT jsonb_build_object('letter_id', p_letter, 'course_id', p_course, 'professor_id', p_prof,
    'absence_start_envelope', harness.env('2026-12-09'), 'absence_end_envelope', harness.env('2026-12-10'),
    'reason_envelope', harness.env('fever'), 'parent_guardian_phone_envelope', harness.env('0917'))
$$;
CREATE FUNCTION harness.mc_decision_items(p_submission uuid) RETURNS jsonb LANGUAGE sql SECURITY DEFINER AS $$
  SELECT coalesce(jsonb_agg(jsonb_build_object('letter_id', id, 'event_id', gen_random_uuid(),
    'dean_comment_envelope', harness.env('ok'), 'event_comment_envelope', harness.env('ok')) ORDER BY id), '[]'::jsonb)
  FROM public.excuse_letters WHERE submission_id = p_submission AND status = 'pending'
$$;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA harness TO PUBLIC;

-- ========================================================================================
-- Creating submissions
-- ========================================================================================
DO $$
DECLARE
  U1 constant uuid := '00000000-0000-0000-0000-0000000000e1';
  PA constant uuid := '00000000-0000-0000-0000-0000000000b1';
  P1 constant uuid := '00000000-0000-0000-0000-0000000000a1';
  P2 constant uuid := '00000000-0000-0000-0000-0000000000a2';
  CA constant uuid := '00000000-0000-0000-0000-0000000000ca';
  CB constant uuid := '00000000-0000-0000-0000-0000000000cb';
  CC constant uuid := '00000000-0000-0000-0000-0000000000cc';
  CD constant uuid := '00000000-0000-0000-0000-0000000000cd';
  SUB constant uuid := '30000000-0000-0000-0000-000000000001';
  n integer;
BEGIN
  PERFORM harness.as_service();
  SELECT count(*) INTO n FROM public.create_student_excuse_submission_encrypted(SUB, U1, 'IT 2A', jsonb_build_array(
    harness.mc_item('31000000-0000-0000-0000-000000000001', CA, PA),
    harness.mc_item('31000000-0000-0000-0000-000000000002', CC, P1),
    harness.mc_item('31000000-0000-0000-0000-000000000003', CD, P2)));
  PERFORM harness.as_owner();
  PERFORM harness.check('[MC1] one submission creates one pending letter per course', n = 3, n::text);
  PERFORM harness.check('[MC1] each letter keeps its own course and recorded Professor',
    (SELECT bool_and(status = 'pending' AND submission_id = SUB AND student_section = 'IT 2A')
            AND array_agg(course_id::text || '>' || recipient_professor_id::text ORDER BY id)
              = ARRAY[CA || '>' || PA, CC || '>' || P1, CD || '>' || P2]
       FROM public.excuse_letters WHERE submission_id = SUB));
  PERFORM harness.check('[MC1] each letter got its own encrypted contact row',
    (SELECT count(*) = 3 FROM public.excuse_letter_contacts c JOIN public.excuse_letters l ON l.id = c.letter_id WHERE l.submission_id = SUB AND c.parent_guardian_phone_envelope IS NOT NULL));
  PERFORM harness.check('[MC1] the submission is sealed and counts 3 courses',
    (SELECT sealed AND course_count = 3 AND student_id = U1 FROM public.excuse_submissions WHERE id = SUB));

  -- Atomicity: one bad course (Architecture course, other program) aborts everything.
  PERFORM harness.as_service();
  PERFORM harness.expect_error('[MC2] a course outside the Student''s program aborts the whole submission',
    format('select * from public.create_student_excuse_submission_encrypted(%L, %L, ''IT 2A'', %L::jsonb)',
      '30000000-0000-0000-0000-000000000002', U1,
      jsonb_build_array(harness.mc_item('31000000-0000-0000-0000-000000000011', CA, PA),
                        harness.mc_item('31000000-0000-0000-0000-000000000012', CB, PA))), '42501');
  PERFORM harness.expect_error('[MC2] a course paired with a Professor who does not teach it aborts the whole submission',
    format('select * from public.create_student_excuse_submission_encrypted(%L, %L, ''IT 2A'', %L::jsonb)',
      '30000000-0000-0000-0000-000000000003', U1,
      jsonb_build_array(harness.mc_item('31000000-0000-0000-0000-000000000021', CA, PA),
                        harness.mc_item('31000000-0000-0000-0000-000000000022', CC, P2))), '42501');
  PERFORM harness.as_owner();
  PERFORM harness.check('[MC2] nothing from the failed submissions was saved',
    NOT EXISTS (SELECT 1 FROM public.excuse_submissions WHERE id IN ('30000000-0000-0000-0000-000000000002', '30000000-0000-0000-0000-000000000003'))
    AND NOT EXISTS (SELECT 1 FROM public.excuse_letters WHERE id IN ('31000000-0000-0000-0000-000000000011', '31000000-0000-0000-0000-000000000012',
                                                                   '31000000-0000-0000-0000-000000000021', '31000000-0000-0000-0000-000000000022')));

  PERFORM harness.as_service();
  PERFORM harness.expect_error('[MC3] the same course twice is rejected',
    format('select * from public.create_student_excuse_submission_encrypted(gen_random_uuid(), %L, ''A'', %L::jsonb)', U1,
      jsonb_build_array(harness.mc_item(gen_random_uuid(), CA, PA), harness.mc_item(gen_random_uuid(), CA, PA))), '22023');
  PERFORM harness.expect_error('[MC3] a single course is not a multi-course submission',
    format('select * from public.create_student_excuse_submission_encrypted(gen_random_uuid(), %L, ''A'', %L::jsonb)', U1,
      jsonb_build_array(harness.mc_item(gen_random_uuid(), CA, PA))), '22023');
  PERFORM harness.expect_error('[MC3] more than 8 courses is rejected',
    format('select * from public.create_student_excuse_submission_encrypted(gen_random_uuid(), %L, ''A'', %L::jsonb)', U1,
      (SELECT jsonb_agg(harness.mc_item(gen_random_uuid(), gen_random_uuid(), PA)) FROM generate_series(1, 9))), '22023');
  PERFORM harness.as_user(U1);
  PERFORM harness.expect_error('[MC3] a signed-in Student cannot call the submission RPC directly (service role only)',
    format('select * from public.create_student_excuse_submission_encrypted(gen_random_uuid(), %L, ''A'', %L::jsonb)', U1,
      jsonb_build_array(harness.mc_item(gen_random_uuid(), CA, PA), harness.mc_item(gen_random_uuid(), CC, P1))), '42501');
  PERFORM harness.as_owner();
END $$;

-- ========================================================================================
-- Grouping cannot be forged or changed
-- ========================================================================================
DO $$
DECLARE
  U1 constant uuid := '00000000-0000-0000-0000-0000000000e1';
  S  constant uuid := '00000000-0000-0000-0000-000000000051';
  PA constant uuid := '00000000-0000-0000-0000-0000000000b1';
  CA constant uuid := '00000000-0000-0000-0000-0000000000ca';
  SUB constant uuid := '30000000-0000-0000-0000-000000000001';
  L_SINGLE constant uuid := '20000000-0000-0000-0000-000000000001'; -- U1's single letter (now dean_approved)
BEGIN
  PERFORM harness.as_service();
  PERFORM * FROM public.create_student_excuse_letter_encrypted('32000000-0000-0000-0000-000000000001', U1, CA, PA, 'IT 2A',
    harness.env('a'), harness.env('a'), harness.env('a'), harness.env('a'));
  PERFORM harness.expect_error('[MC4] an existing single letter cannot be attached to a sealed submission',
    format('update public.excuse_letters set submission_id = %L where id = %L', SUB, '32000000-0000-0000-0000-000000000001'), '42501');
  PERFORM harness.expect_error('[MC4] a letter cannot be moved out of its submission',
    format('update public.excuse_letters set submission_id = null where id = %L', '31000000-0000-0000-0000-000000000001'), '42501');
  PERFORM harness.expect_error('[MC4] a submission cannot be edited',
    format('update public.excuse_submissions set course_count = 2 where id = %L', SUB), '42501');
  PERFORM harness.expect_error('[MC4] a submission cannot be deleted',
    format('delete from public.excuse_submissions where id = %L', SUB), '42501');
  PERFORM harness.as_owner();
  -- Even the database owner cannot link another Student's letter into an open submission.
  INSERT INTO public.excuse_submissions (id, student_id, course_count) VALUES ('30000000-0000-0000-0000-000000000009', U1, 2);
  PERFORM harness.expect_error('[MC4] a letter of another Student cannot join a submission',
    format('update public.excuse_letters set submission_id = %L where id = %L', '30000000-0000-0000-0000-000000000009',
      (SELECT id FROM public.excuse_letters WHERE student_id = S LIMIT 1)), '42501');
  PERFORM harness.expect_error('[MC4] a non-pending letter cannot join a submission',
    format('update public.excuse_letters set submission_id = %L where id = %L', '30000000-0000-0000-0000-000000000009', L_SINGLE), '42501');
  PERFORM harness.as_user(U1);
  PERFORM harness.expect_error('[MC4] signed-in users cannot read submissions directly',
    'select count(*) from public.excuse_submissions', '42501');
  PERFORM harness.as_owner();
END $$;

-- ========================================================================================
-- Dean decides once for the whole submission; Professors then decide independently
-- ========================================================================================
DO $$
DECLARE
  U1 constant uuid := '00000000-0000-0000-0000-0000000000e1';
  D  constant uuid := '00000000-0000-0000-0000-0000000000d1';
  D2 constant uuid := '00000000-0000-0000-0000-0000000000d2';
  PA constant uuid := '00000000-0000-0000-0000-0000000000b1';
  P1 constant uuid := '00000000-0000-0000-0000-0000000000a1';
  P2 constant uuid := '00000000-0000-0000-0000-0000000000a2';
  SUB constant uuid := '30000000-0000-0000-0000-000000000001';
  LA constant uuid := '31000000-0000-0000-0000-000000000001';
  LC constant uuid := '31000000-0000-0000-0000-000000000002';
  LD constant uuid := '31000000-0000-0000-0000-000000000003';
  v_items jsonb; n integer;
BEGIN
  v_items := harness.mc_decision_items(SUB);
  PERFORM harness.as_service();
  PERFORM harness.expect_error('[MC7] a Dean of another program cannot decide the submission (nothing changes)',
    format('select * from public.decide_excuse_submission_encrypted(%L, %L, ''approved'', %L::jsonb)', D2, SUB, v_items), '42501');
  PERFORM harness.expect_error('[MC7] a decision that omits a pending course is refused as stale',
    format('select * from public.decide_excuse_submission_encrypted(%L, %L, ''approved'', %L::jsonb)', D, SUB,
      jsonb_build_array(v_items -> 0, v_items -> 1)), 'P0001');
  PERFORM harness.expect_error('[MC7] a decision naming a letter from outside the submission is refused',
    format('select * from public.decide_excuse_submission_encrypted(%L, %L, ''approved'', %L::jsonb)', D, SUB,
      jsonb_build_array(v_items -> 0, v_items -> 1, jsonb_build_object('letter_id', '32000000-0000-0000-0000-000000000001', 'event_id', gen_random_uuid()))), 'P0001');
  PERFORM harness.as_owner();
  PERFORM harness.check('[MC7] all three letters are still pending after the refused attempts',
    (SELECT count(*) = 3 FROM public.excuse_letters WHERE submission_id = SUB AND status = 'pending'));

  PERFORM harness.as_service();
  SELECT count(*) INTO n FROM public.decide_excuse_submission_encrypted(D, SUB, 'approved', v_items);
  PERFORM harness.as_owner();
  PERFORM harness.check('[MC5] one Dean approval is recorded on every course of the submission',
    n = 3 AND (SELECT bool_and(status = 'dean_approved' AND decided_by = D AND dean_comment_envelope IS NOT NULL) FROM public.excuse_letters WHERE submission_id = SUB));
  PERFORM harness.check('[MC5] each letter has its own audit event attributed to the Dean',
    (SELECT count(*) = 3 AND count(DISTINCT e.id) = 3 AND bool_and(e.actor_id = D AND e.new_status = 'dean_approved')
       FROM public.letter_status_events e JOIN public.excuse_letters l ON l.id = e.letter_id WHERE l.submission_id = SUB));
  PERFORM harness.check('[MC5] each Professor sees only their own course''s letter',
    harness.surfaces(PA, LA) = 'letter=1 events=1 evidence=0 storage=0 identity=1'
    AND harness.surfaces(PA, LC) LIKE 'letter=0%' AND harness.surfaces(PA, LD) LIKE 'letter=0%'
    AND harness.surfaces(P1, LC) LIKE 'letter=1%' AND harness.surfaces(P1, LA) LIKE 'letter=0%'
    AND harness.surfaces(P2, LD) LIKE 'letter=1%' AND harness.surfaces(P2, LC) LIKE 'letter=0%',
    harness.surfaces(PA, LA));

  PERFORM harness.as_service();
  PERFORM harness.expect_error('[MC5] the submission cannot be decided twice',
    format('select * from public.decide_excuse_submission_encrypted(%L, %L, ''disapproved'', %L::jsonb)', D, SUB, harness.mc_decision_items(SUB)), 'P0001');
  PERFORM harness.as_owner();

  -- Professors decide independently.
  PERFORM harness.prof_decide(PA, LA, 'approved', 'fine');
  PERFORM harness.prof_decide(P2, LD, 'disapproved', 'no');
  PERFORM harness.check('[MC6] Professors decide their own course independently',
    (SELECT array_agg(status ORDER BY id) = ARRAY['approved', 'dean_approved', 'disapproved'] FROM public.excuse_letters WHERE submission_id = SUB));
  PERFORM harness.check('[MC6] the Professor who disapproved loses access; the others keep theirs',
    harness.surfaces(P2, LD) = 'letter=0 events=0 evidence=0 storage=0 identity=0'
    AND harness.surfaces(PA, LA) LIKE 'letter=1%' AND harness.surfaces(P1, LC) LIKE 'letter=1%');
  PERFORM harness.as_service();
  PERFORM harness.expect_error('[MC6] one Professor cannot decide another course of the same submission',
    format('select * from public.decide_excuse_letter_as_professor_encrypted(%L, %L, ''approved'', gen_random_uuid(), null, null)', PA, LC), '42501');
  PERFORM harness.as_owner();
  PERFORM harness.check('[MC6] the Student still sees all three courses',
    (SELECT harness.surfaces(U1, LA) LIKE 'letter=1%' AND harness.surfaces(U1, LC) LIKE 'letter=1%' AND harness.surfaces(U1, LD) LIKE 'letter=1%'));
END $$;

-- ========================================================================================
-- Dean rejection of a submission; mixing single and whole-submission decisions
-- ========================================================================================
DO $$
DECLARE
  U1 constant uuid := '00000000-0000-0000-0000-0000000000e1';
  D  constant uuid := '00000000-0000-0000-0000-0000000000d1';
  PA constant uuid := '00000000-0000-0000-0000-0000000000b1';
  P1 constant uuid := '00000000-0000-0000-0000-0000000000a1';
  P2 constant uuid := '00000000-0000-0000-0000-0000000000a2';
  CA constant uuid := '00000000-0000-0000-0000-0000000000ca';
  CC constant uuid := '00000000-0000-0000-0000-0000000000cc';
  CD constant uuid := '00000000-0000-0000-0000-0000000000cd';
  S2 constant uuid := '30000000-0000-0000-0000-000000000002';
  S3 constant uuid := '30000000-0000-0000-0000-000000000003';
  n integer;
BEGIN
  PERFORM harness.as_service();
  PERFORM * FROM public.create_student_excuse_submission_encrypted(S2, U1, 'IT 2A', jsonb_build_array(
    harness.mc_item('33000000-0000-0000-0000-000000000001', CA, PA),
    harness.mc_item('33000000-0000-0000-0000-000000000002', CC, P1)));
  PERFORM * FROM public.decide_excuse_submission_encrypted(D, S2, 'disapproved', harness.mc_decision_items(S2));
  PERFORM harness.as_owner();
  PERFORM harness.check('[MC8] a Dean rejection ends every course of the submission',
    (SELECT bool_and(status = 'disapproved' AND professor_decided_by IS NULL) FROM public.excuse_letters WHERE submission_id = S2));
  PERFORM harness.check('[MC8] no Professor ever sees a rejected submission''s letters',
    harness.surfaces(PA, '33000000-0000-0000-0000-000000000001') = 'letter=0 events=0 evidence=0 storage=0 identity=0'
    AND harness.surfaces(P1, '33000000-0000-0000-0000-000000000002') = 'letter=0 events=0 evidence=0 storage=0 identity=0');

  PERFORM harness.as_service();
  PERFORM * FROM public.create_student_excuse_submission_encrypted(S3, U1, 'IT 2A', jsonb_build_array(
    harness.mc_item('34000000-0000-0000-0000-000000000001', CA, PA),
    harness.mc_item('34000000-0000-0000-0000-000000000002', CC, P1),
    harness.mc_item('34000000-0000-0000-0000-000000000003', CD, P2)));
  -- A course decided on its own first (the single-letter RPC still works on grouped letters)...
  PERFORM * FROM public.decide_excuse_letter_encrypted(D, '34000000-0000-0000-0000-000000000001', 'disapproved', gen_random_uuid(), NULL, NULL);
  -- ...then the whole-submission decision covers exactly the remaining pending courses.
  SELECT count(*) INTO n FROM public.decide_excuse_submission_encrypted(D, S3, 'approved', harness.mc_decision_items(S3));
  PERFORM harness.as_owner();
  PERFORM harness.check('[MC9] a whole-submission decision only touches courses that are still pending',
    n = 2 AND (SELECT array_agg(status ORDER BY id) = ARRAY['disapproved', 'dean_approved', 'dean_approved'] FROM public.excuse_letters WHERE submission_id = S3));
END $$;

-- ========================================================================================
-- Shared evidence: the API stores one copy per letter; each copy is only reachable through
-- its own letter.
-- ========================================================================================
DO $$
DECLARE
  U1 constant uuid := '00000000-0000-0000-0000-0000000000e1';
  P1 constant uuid := '00000000-0000-0000-0000-0000000000a1';
  P2 constant uuid := '00000000-0000-0000-0000-0000000000a2';
  LB constant uuid := '34000000-0000-0000-0000-000000000002'; -- dean_approved, P1
  LC constant uuid := '34000000-0000-0000-0000-000000000003'; -- dean_approved, P2
  v_path_b text := U1 || '/' || LB || '/11111111-1111-4111-8111-111111111111.pdf';
  v_path_c text := U1 || '/' || LC || '/11111111-1111-4111-8111-111111111111.pdf';
BEGIN
  INSERT INTO public.excuse_evidence (letter_id, storage_path, original_filename_envelope, mime_type, size_bytes) VALUES
    (LB, v_path_b, harness.env('note.pdf'), 'application/pdf', 100),
    (LC, v_path_c, harness.env('note.pdf'), 'application/pdf', 100);
  INSERT INTO storage.objects (bucket_id, name, owner) VALUES ('excuse-evidence', v_path_b, U1), ('excuse-evidence', v_path_c, U1);
  PERFORM harness.check('[MC10] each Professor reaches only their own letter''s copy of the shared evidence',
    harness.surfaces(P1, LB) = 'letter=1 events=1 evidence=1 storage=1 identity=1'
    AND harness.surfaces(P1, LC) = 'letter=0 events=0 evidence=0 storage=0 identity=0'
    AND harness.surfaces(P2, LC) = 'letter=1 events=1 evidence=1 storage=1 identity=1',
    harness.surfaces(P1, LB));
  PERFORM harness.check('[MC10] the Student reaches every copy',
    harness.surfaces(U1, LB) LIKE 'letter=1 events=1 evidence=1 storage=1%' AND harness.surfaces(U1, LC) LIKE 'letter=1 events=1 evidence=1 storage=1%');
END $$;

\set QUIET off
\pset format aligned
SELECT CASE WHEN ok THEN 'PASS' ELSE 'FAIL' END AS result, name, CASE WHEN ok THEN '' ELSE detail END AS detail
FROM harness.results ORDER BY n;
SELECT count(*) FILTER (WHERE ok) AS passed, count(*) FILTER (WHERE NOT ok) AS failed, count(*) AS total FROM harness.results;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM harness.results WHERE NOT ok) THEN RAISE EXCEPTION 'multi_course_submissions.pg.sql: % check(s) failed', (SELECT count(*) FROM harness.results WHERE NOT ok); END IF;
END $$;

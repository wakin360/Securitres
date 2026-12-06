-- Developer page: academic programs and Deans.
--
-- * One active Dean per program (a Dean may still lead several programs).
-- * Developers can add programs, invite a Dean for a program, assign an existing Dean to a
--   program without one, and remove a program's Dean. All server-only (service_role).
-- * Dean invitations: the invited person chooses their own name and password; their account is
--   created as a Dean already assigned to the program.
--
-- Schema, constraint and function changes only. No existing row is modified or deleted.

DO $preflight$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.dean_program_assignments
    WHERE revoked_at IS NULL
    GROUP BY program_id
    HAVING pg_catalog.count(*) > 1
  ) THEN
    RAISE EXCEPTION 'Dean migration aborted: a program has more than one active Dean. Remove the extra Dean first.';
  END IF;
END;
$preflight$;

-- 1. At most one active Dean per program.
CREATE UNIQUE INDEX dean_program_assignments_one_dean_per_program_uidx
  ON public.dean_program_assignments (program_id)
  WHERE revoked_at IS NULL;

-- 2. Invitations may be for Deans (with a program, invited by a developer).
ALTER TABLE public.account_invitations
  DROP CONSTRAINT account_invitations_role_check,
  DROP CONSTRAINT account_invitations_role_scope;
ALTER TABLE public.account_invitations
  ADD CONSTRAINT account_invitations_role_check CHECK (role IN ('student', 'professor', 'dean')),
  ADD CONSTRAINT account_invitations_role_scope CHECK (
    (role = 'student' AND program_id IS NOT NULL AND invited_by IS NOT NULL)
    OR (role = 'professor' AND program_id IS NULL)
    OR (role = 'dean' AND program_id IS NOT NULL)
  );

-- 3. Program creation.
CREATE FUNCTION public.admin_create_program(p_actor_id uuid, p_name text)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_name text := pg_catalog.regexp_replace(pg_catalog.btrim(coalesce(p_name, '')), '[[:space:]]+', ' ', 'g');
  v_program_id uuid;
BEGIN
  PERFORM securitres_private.begin_admin_action(p_actor_id);
  IF v_name = '' OR pg_catalog.length(v_name) > 120 THEN
    RAISE EXCEPTION 'Enter a program name of 1 to 120 characters.' USING ERRCODE = '22023';
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('securitres.program:' || pg_catalog.lower(v_name), 0));
  IF EXISTS (
    SELECT 1 FROM public.academic_programs AS program
    WHERE pg_catalog.lower(program.canonical_name) = pg_catalog.lower(v_name)
  ) THEN
    RAISE EXCEPTION 'A program with this name already exists.' USING ERRCODE = '23505';
  END IF;
  INSERT INTO public.academic_programs (canonical_name) VALUES (v_name) RETURNING id INTO v_program_id;
  RETURN v_program_id;
END;
$function$;

ALTER FUNCTION public.admin_create_program(uuid, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.admin_create_program(uuid, text) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_create_program(uuid, text) TO service_role;

-- Raises unless the program exists, is active and has no active Dean. Locks the program row so
-- concurrent Dean changes for it serialize.
CREATE FUNCTION securitres_private.lock_program_without_dean(p_program_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  PERFORM 1 FROM public.academic_programs
  WHERE id = p_program_id AND is_active IS TRUE
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'The academic program was not found.' USING ERRCODE = '22023';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.dean_program_assignments
    WHERE program_id = p_program_id AND revoked_at IS NULL
  ) THEN
    RAISE EXCEPTION 'This program already has a Dean. Remove the current Dean first.' USING ERRCODE = '23505';
  END IF;
END;
$function$;

ALTER FUNCTION securitres_private.lock_program_without_dean(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION securitres_private.lock_program_without_dean(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

-- 4. Dean invitations (a newer invitation for the same program replaces a pending one).
CREATE FUNCTION public.create_dean_invitation(
  p_actor_id uuid,
  p_token_hash text,
  p_email text,
  p_program_id uuid
)
RETURNS TABLE (id uuid, email text, expires_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  PERFORM securitres_private.begin_admin_action(p_actor_id);
  PERFORM securitres_private.lock_program_without_dean(p_program_id);

  UPDATE public.account_invitations AS invitation
  SET status = 'revoked',
      revoked_at = pg_catalog.statement_timestamp()
  WHERE invitation.role = 'dean'
    AND invitation.program_id = p_program_id
    AND invitation.status = 'pending';

  RETURN QUERY
  SELECT * FROM securitres_private.insert_account_invitation(p_token_hash, p_email, 'dean', p_program_id, p_actor_id);
END;
$function$;

ALTER FUNCTION public.create_dean_invitation(uuid, text, text, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.create_dean_invitation(uuid, text, text, uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.create_dean_invitation(uuid, text, text, uuid) TO service_role;

-- 5. Assign an existing Dean account to a program without a Dean / remove a program's Dean.
CREATE FUNCTION public.admin_assign_dean(p_actor_id uuid, p_dean_id uuid, p_program_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  PERFORM securitres_private.begin_admin_action(p_actor_id);
  IF NOT EXISTS (SELECT 1 FROM public.profiles WHERE id = p_dean_id AND role = 'dean') THEN
    RAISE EXCEPTION 'The selected account is not a Dean.' USING ERRCODE = '23514';
  END IF;
  PERFORM securitres_private.lock_program_without_dean(p_program_id);
  INSERT INTO public.dean_program_assignments (dean_id, program_id, assigned_by)
  VALUES (p_dean_id, p_program_id, p_actor_id);
END;
$function$;

ALTER FUNCTION public.admin_assign_dean(uuid, uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.admin_assign_dean(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_assign_dean(uuid, uuid, uuid) TO service_role;

-- The Dean keeps their account and their decisions in the history; they stop seeing the
-- program's letters.
CREATE FUNCTION public.admin_remove_dean(p_actor_id uuid, p_program_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_assignment_id uuid;
BEGIN
  PERFORM securitres_private.begin_admin_action(p_actor_id);
  PERFORM 1 FROM public.academic_programs WHERE id = p_program_id FOR UPDATE;

  SELECT assignment.id INTO v_assignment_id
  FROM public.dean_program_assignments AS assignment
  WHERE assignment.program_id = p_program_id AND assignment.revoked_at IS NULL
  FOR UPDATE;
  IF v_assignment_id IS NULL THEN
    RETURN false;
  END IF;

  UPDATE public.dean_program_assignments
  SET revoked_at = pg_catalog.statement_timestamp(),
      revoked_by = p_actor_id
  WHERE id = v_assignment_id;
  RETURN true;
END;
$function$;

ALTER FUNCTION public.admin_remove_dean(uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.admin_remove_dean(uuid, uuid) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_remove_dean(uuid, uuid) TO service_role;

-- 6. Invitation completion learns the Dean role. Student and Professor behaviour is unchanged.
CREATE OR REPLACE FUNCTION public.complete_account_invitation(
  p_token_hash text,
  p_auth_user_id uuid,
  p_full_name_envelope jsonb,
  p_student_number_envelope jsonb,
  p_student_number_index text,
  p_program_envelope jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_invitation public.account_invitations;
  v_profile public.profiles;
  v_auth_email text;
  v_metadata jsonb;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' OR p_auth_user_id IS NULL THEN
    RAISE EXCEPTION 'The invitation is invalid.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_invitation
  FROM public.account_invitations AS invitation
  WHERE invitation.token_hash = p_token_hash
  FOR UPDATE;
  IF v_invitation.id IS NULL THEN
    RAISE EXCEPTION 'The invitation is invalid.' USING ERRCODE = '42501';
  END IF;

  -- Idempotent retry by the same account (e.g. the response was lost).
  IF v_invitation.status = 'used' AND v_invitation.used_by = p_auth_user_id THEN
    RETURN pg_catalog.jsonb_build_object('status', 'completed', 'role', v_invitation.role);
  END IF;
  IF v_invitation.status <> 'pending'
     OR v_invitation.expires_at <= pg_catalog.statement_timestamp() THEN
    RAISE EXCEPTION 'This invitation has expired or has already been used.' USING ERRCODE = 'P0002';
  END IF;

  SELECT pg_catalog.lower(pg_catalog.btrim(auth_user.email::text)), auth_user.raw_user_meta_data
  INTO v_auth_email, v_metadata
  FROM auth.users AS auth_user
  WHERE auth_user.id = p_auth_user_id;
  IF v_auth_email IS DISTINCT FROM v_invitation.email
     OR v_metadata ->> 'invitation_id' IS DISTINCT FROM v_invitation.id::text THEN
    RAISE EXCEPTION 'The account does not match this invitation.' USING ERRCODE = '42501';
  END IF;

  SELECT * INTO v_profile FROM public.profiles WHERE id = p_auth_user_id FOR UPDATE;
  IF v_profile.id IS NULL THEN
    RAISE EXCEPTION 'The account profile is not available yet.' USING ERRCODE = 'P0001';
  END IF;
  IF v_profile.role <> 'student'
     OR v_profile.program_id IS NOT NULL
     OR NULLIF(pg_catalog.btrim(v_profile.full_name), '') IS NOT NULL
     OR v_profile.full_name_envelope IS NOT NULL
     OR NULLIF(pg_catalog.btrim(v_profile.student_number), '') IS NOT NULL
     OR v_profile.student_number_envelope IS NOT NULL
     OR v_profile.student_number_index IS NOT NULL
     OR NULLIF(pg_catalog.btrim(v_profile.program), '') IS NOT NULL
     OR v_profile.program_envelope IS NOT NULL THEN
    RAISE EXCEPTION 'The account profile is not a fresh invited account.' USING ERRCODE = '42501';
  END IF;

  IF p_full_name_envelope IS NULL
     OR NOT securitres_private.is_valid_phase1_envelope(p_full_name_envelope)
     OR p_full_name_envelope ->> 'plaintextType' IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'The encrypted identity details are invalid.' USING ERRCODE = '23514';
  END IF;

  IF v_invitation.role = 'student' THEN
    IF p_student_number_envelope IS NULL
       OR NOT securitres_private.is_valid_phase1_envelope(p_student_number_envelope)
       OR p_student_number_envelope ->> 'plaintextType' IS DISTINCT FROM 'string'
       OR p_student_number_index IS NULL
       OR p_student_number_index !~ '^[0-9a-f]{64}$'
       OR p_program_envelope IS NULL
       OR NOT securitres_private.is_valid_phase1_envelope(p_program_envelope)
       OR p_program_envelope ->> 'plaintextType' IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION 'The encrypted identity details are invalid.' USING ERRCODE = '23514';
    END IF;

    -- Re-authorize the inviting Professor for the invitation's program, as that Professor.
    PERFORM pg_catalog.set_config('request.jwt.claim.sub', v_invitation.invited_by::text, true);
    PERFORM pg_catalog.set_config('request.jwt.claim.role', 'authenticated', true);
    PERFORM pg_catalog.set_config('request.jwt.claims', pg_catalog.jsonb_build_object(
      'sub', v_invitation.invited_by::text, 'role', 'authenticated')::text, true);
    IF v_invitation.invited_by IS NULL
       OR (SELECT public.current_profile_role()) IS DISTINCT FROM 'professor'
       OR NOT EXISTS (
         SELECT 1 FROM public.academic_programs AS program
         WHERE program.id = v_invitation.program_id AND program.is_active IS TRUE)
       OR NOT securitres_private.can_professor_access_program(v_invitation.program_id) THEN
      RAISE EXCEPTION 'The inviting Professor is no longer authorized for this program.' USING ERRCODE = '42501';
    END IF;
    PERFORM pg_catalog.set_config('request.jwt.claim.sub', '', true);
    PERFORM pg_catalog.set_config('request.jwt.claims', '', true);

    UPDATE public.profiles
    SET full_name = NULL,
        full_name_envelope = p_full_name_envelope,
        student_number = NULL,
        student_number_envelope = p_student_number_envelope,
        student_number_index = p_student_number_index,
        program = NULL,
        program_envelope = p_program_envelope,
        program_id = v_invitation.program_id
    WHERE id = p_auth_user_id
      AND role = 'student'
      AND program_id IS NULL;
  ELSE
    IF p_student_number_envelope IS NOT NULL
       OR p_student_number_index IS NOT NULL
       OR p_program_envelope IS NOT NULL THEN
      RAISE EXCEPTION 'Only Student accounts have Student identity fields.' USING ERRCODE = '23514';
    END IF;
    IF v_invitation.role = 'dean' THEN
      -- The program may have received a Dean since the invitation was sent.
      PERFORM 1 FROM public.academic_programs
      WHERE id = v_invitation.program_id AND is_active IS TRUE
      FOR UPDATE;
      IF NOT FOUND OR EXISTS (
        SELECT 1 FROM public.dean_program_assignments
        WHERE program_id = v_invitation.program_id AND revoked_at IS NULL
      ) THEN
        RAISE EXCEPTION 'This program already has a Dean.' USING ERRCODE = '42501';
      END IF;
    END IF;
    UPDATE public.profiles
    SET role = v_invitation.role,
        full_name = NULL,
        full_name_envelope = p_full_name_envelope
    WHERE id = p_auth_user_id
      AND role = 'student'
      AND program_id IS NULL;
  END IF;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'The account profile changed during registration.' USING ERRCODE = '40001';
  END IF;

  IF v_invitation.role = 'dean' THEN
    INSERT INTO public.dean_program_assignments (dean_id, program_id, assigned_by)
    VALUES (p_auth_user_id, v_invitation.program_id,
            coalesce(v_invitation.invited_by, p_auth_user_id));
  END IF;

  UPDATE public.account_invitations
  SET status = 'used',
      used_at = pg_catalog.statement_timestamp(),
      used_by = p_auth_user_id
  WHERE id = v_invitation.id
    AND status = 'pending';

  RETURN pg_catalog.jsonb_build_object('status', 'completed', 'role', v_invitation.role);
END;
$function$;

ALTER FUNCTION public.complete_account_invitation(text, uuid, jsonb, jsonb, text, jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.complete_account_invitation(text, uuid, jsonb, jsonb, text, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.complete_account_invitation(text, uuid, jsonb, jsonb, text, jsonb)
  TO service_role;

-- 7. The developer overview adds program statistics, Deans and pending Dean invitations.
CREATE OR REPLACE FUNCTION public.admin_overview()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT pg_catalog.jsonb_build_object(
    'programs', (
      SELECT coalesce(pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'id', program.id,
          'canonical_name', program.canonical_name,
          'dean_id', (
            SELECT assignment.dean_id FROM public.dean_program_assignments AS assignment
            WHERE assignment.program_id = program.id AND assignment.revoked_at IS NULL
            LIMIT 1
          ),
          'courses', (
            SELECT pg_catalog.count(*) FROM public.course_offerings AS course
            WHERE course.program_id = program.id
          ),
          'students', (
            SELECT pg_catalog.count(*) FROM public.profiles AS student
            WHERE student.program_id = program.id AND student.role = 'student'
          ),
          'pending_dean_invitation', (
            SELECT pg_catalog.jsonb_build_object('email', invitation.email, 'expires_at', invitation.expires_at)
            FROM public.account_invitations AS invitation
            WHERE invitation.role = 'dean'
              AND invitation.program_id = program.id
              AND invitation.status = 'pending'
              AND invitation.expires_at > pg_catalog.statement_timestamp()
            ORDER BY invitation.created_at DESC
            LIMIT 1
          )
        ) ORDER BY program.canonical_name
      ), '[]'::jsonb)
      FROM public.academic_programs AS program
      WHERE program.is_active IS TRUE
    ),
    'courses', (
      SELECT coalesce(pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'id', course.id,
          'course_code', course.course_code,
          'course_name', course.course_name,
          'section', course.section,
          'program_id', course.program_id,
          'professor_id', course.professor_id,
          'enrolled', (
            SELECT pg_catalog.count(*) FROM public.course_enrollments AS enrollment
            WHERE enrollment.course_id = course.id
          )
        ) ORDER BY course.course_code, course.section
      ), '[]'::jsonb)
      FROM public.course_offerings AS course
    ),
    'professors', (
      SELECT coalesce(pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'id', professor.id,
          'email', auth_user.email,
          'full_name', professor.full_name,
          'full_name_envelope', professor.full_name_envelope,
          'program_ids', (
            SELECT coalesce(pg_catalog.jsonb_agg(assignment.program_id), '[]'::jsonb)
            FROM public.professor_program_assignments AS assignment
            WHERE assignment.professor_id = professor.id
              AND assignment.revoked_at IS NULL
          )
        ) ORDER BY auth_user.email
      ), '[]'::jsonb)
      FROM public.profiles AS professor
      LEFT JOIN auth.users AS auth_user ON auth_user.id = professor.id
      WHERE professor.role = 'professor'
    ),
    'deans', (
      SELECT coalesce(pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'id', dean.id,
          'email', auth_user.email,
          'full_name', dean.full_name,
          'full_name_envelope', dean.full_name_envelope,
          'program_ids', (
            SELECT coalesce(pg_catalog.jsonb_agg(assignment.program_id), '[]'::jsonb)
            FROM public.dean_program_assignments AS assignment
            WHERE assignment.dean_id = dean.id
              AND assignment.revoked_at IS NULL
          )
        ) ORDER BY auth_user.email
      ), '[]'::jsonb)
      FROM public.profiles AS dean
      LEFT JOIN auth.users AS auth_user ON auth_user.id = dean.id
      WHERE dean.role = 'dean'
    )
  );
$function$;

ALTER FUNCTION public.admin_overview() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.admin_overview() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_overview() TO service_role;

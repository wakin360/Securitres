-- Developer-only course and Professor management.
--
-- Course and Professor setup moves from the Dean's Registration screen to a separate
-- developer page (/admin). The page's API checks a developer e-mail allowlist on the server
-- and then calls the functions below with the service-role key. Signed-in clients (Deans
-- included) can no longer create courses, assign Professors or grant Professor programs.
--
-- Schema and function changes only. No existing row is modified or deleted.

-- 1. The Professor-program guard accepts a developer actor.
--
-- Clients have no privileges on professor_program_assignments, so rows are only written by
-- SECURITY DEFINER functions. The developer functions below set the transaction-local setting
-- securitres.admin_actor to the developer's profile id before writing. The Dean path is unchanged.
CREATE OR REPLACE FUNCTION public.guard_professor_program_assignment()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $assignment_guard$
DECLARE
  v_professor_role text;
  v_program_active boolean;
  v_admin_actor uuid;
BEGIN
  v_admin_actor := nullif(pg_catalog.current_setting('securitres.admin_actor', true), '')::uuid;

  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Professor program assignment history cannot be deleted.'
      USING ERRCODE = '23514';
  ELSIF TG_OP = 'INSERT' THEN
    IF NEW.revoked_at IS NOT NULL OR NEW.revoked_by IS NOT NULL THEN
      RAISE EXCEPTION 'Professor program assignments must be created active.'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.assigned_at IS DISTINCT FROM pg_catalog.statement_timestamp()
       OR NEW.assigned_by IS DISTINCT FROM coalesce(v_admin_actor, (SELECT auth.uid())) THEN
      RAISE EXCEPTION 'Professor assignment attribution must use the authenticated actor and database timestamp.'
        USING ERRCODE = '23514';
    END IF;

    SELECT profile.role INTO v_professor_role
    FROM public.profiles AS profile
    WHERE profile.id = NEW.professor_id;
    IF v_professor_role IS DISTINCT FROM 'professor' THEN
      RAISE EXCEPTION 'The assigned profile must have the Professor role.'
        USING ERRCODE = '23514';
    END IF;

    SELECT program.is_active INTO v_program_active
    FROM public.academic_programs AS program
    WHERE program.id = NEW.program_id;
    IF v_program_active IS DISTINCT FROM true THEN
      RAISE EXCEPTION 'The assigned academic program must exist and be active.'
        USING ERRCODE = '23514';
    END IF;

    IF v_admin_actor IS NULL
       AND NOT securitres_private.can_dean_access_program(NEW.program_id) THEN
      RAISE EXCEPTION 'The authenticated Dean is not authorized for this program.'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  ELSIF TG_OP = 'UPDATE' THEN
    IF OLD.revoked_at IS NOT NULL
       OR NEW.id IS DISTINCT FROM OLD.id
       OR NEW.professor_id IS DISTINCT FROM OLD.professor_id
       OR NEW.program_id IS DISTINCT FROM OLD.program_id
       OR NEW.assigned_at IS DISTINCT FROM OLD.assigned_at
       OR NEW.assigned_by IS DISTINCT FROM OLD.assigned_by THEN
      RAISE EXCEPTION 'Professor assignment history is immutable except for revocation.'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.revoked_at IS NULL
       OR NEW.revoked_by IS DISTINCT FROM coalesce(v_admin_actor, (SELECT auth.uid()))
       OR NEW.revoked_at IS DISTINCT FROM pg_catalog.statement_timestamp()
       OR NEW.revoked_at < OLD.assigned_at THEN
      RAISE EXCEPTION 'Revocation must use the authenticated actor and database timestamp.'
        USING ERRCODE = '23514';
    END IF;
    IF v_admin_actor IS NULL
       AND NOT securitres_private.can_dean_access_program(OLD.program_id) THEN
      RAISE EXCEPTION 'The authenticated Dean is not authorized for this program.'
        USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
  END IF;

  RAISE EXCEPTION 'Unsupported Professor assignment operation.'
    USING ERRCODE = '0A000';
END;
$assignment_guard$;

ALTER FUNCTION public.guard_professor_program_assignment() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.guard_professor_program_assignment()
  FROM PUBLIC, anon, authenticated, service_role;

-- 2. Internal helpers.

-- Marks the current transaction as a developer action. The actor must be an existing profile
-- (assigned_by and revoked_by reference profiles). Only the developer functions call this.
CREATE FUNCTION securitres_private.begin_admin_action(p_actor_id uuid)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.profiles WHERE id = p_actor_id
  ) THEN
    RAISE EXCEPTION 'The developer account has no profile.'
      USING ERRCODE = '42501';
  END IF;
  PERFORM pg_catalog.set_config('securitres.admin_actor', p_actor_id::text, true);
END;
$function$;

ALTER FUNCTION securitres_private.begin_admin_action(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION securitres_private.begin_admin_action(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

-- Gives a Professor an active authorization for a program if they do not have one yet.
CREATE FUNCTION securitres_private.admin_ensure_professor_program(
  p_actor_id uuid,
  p_professor_id uuid,
  p_program_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  -- Lock the Professor's profile so concurrent grants and revocations for them serialize.
  PERFORM 1 FROM public.profiles
  WHERE id = p_professor_id AND role = 'professor'
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'The selected account is not a Professor.'
      USING ERRCODE = '23514';
  END IF;
  INSERT INTO public.professor_program_assignments (professor_id, program_id, assigned_by)
  VALUES (p_professor_id, p_program_id, p_actor_id)
  ON CONFLICT (professor_id, program_id) WHERE revoked_at IS NULL
  DO NOTHING;
END;
$function$;

ALTER FUNCTION securitres_private.admin_ensure_professor_program(uuid, uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION securitres_private.admin_ensure_professor_program(uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;

-- Returns the next unused OFFERING-n section for a course code.
CREATE FUNCTION securitres_private.next_offering_section(p_course_code text)
RETURNS text
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_index integer := 1;
  v_section text;
BEGIN
  LOOP
    v_section := 'OFFERING-' || v_index::text;
    EXIT WHEN NOT EXISTS (
      SELECT 1
      FROM public.course_offerings AS course
      WHERE pg_catalog.lower(course.course_code) = pg_catalog.lower(pg_catalog.btrim(p_course_code))
        AND course.section = v_section
    );
    v_index := v_index + 1;
  END LOOP;
  RETURN v_section;
END;
$function$;

ALTER FUNCTION securitres_private.next_offering_section(text) OWNER TO postgres;
REVOKE ALL ON FUNCTION securitres_private.next_offering_section(text)
  FROM PUBLIC, anon, authenticated, service_role;

-- 3. Developer functions (server only: EXECUTE for service_role).

CREATE FUNCTION public.admin_overview()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT pg_catalog.jsonb_build_object(
    'programs', (
      SELECT coalesce(pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object('id', program.id, 'canonical_name', program.canonical_name)
        ORDER BY program.canonical_name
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
    )
  );
$function$;

ALTER FUNCTION public.admin_overview() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.admin_overview() FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_overview() TO service_role;

-- Creates a course in a program. With a Professor, the Professor is authorized for the
-- program automatically. A course code exists once per program; add more Professors with
-- admin_add_professor_to_course.
CREATE FUNCTION public.admin_create_course(
  p_actor_id uuid,
  p_course_code text,
  p_course_name text,
  p_program_id uuid,
  p_professor_id uuid
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_code text := pg_catalog.btrim(p_course_code);
  v_name text := pg_catalog.btrim(p_course_name);
  v_course_id uuid;
BEGIN
  PERFORM securitres_private.begin_admin_action(p_actor_id);

  IF v_code IS NULL OR v_code = '' OR v_name IS NULL OR v_name = ''
     OR pg_catalog.length(v_code) > 40 OR pg_catalog.length(v_name) > 160 THEN
    RAISE EXCEPTION 'A course code (up to 40 characters) and name (up to 160) are required.'
      USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.academic_programs WHERE id = p_program_id AND is_active IS TRUE
  ) THEN
    RAISE EXCEPTION 'The academic program was not found.'
      USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(p_program_id::text || ':' || pg_catalog.lower(v_code), 0)
  );
  IF EXISTS (
    SELECT 1 FROM public.course_offerings AS course
    WHERE course.program_id = p_program_id
      AND pg_catalog.lower(course.course_code) = pg_catalog.lower(v_code)
  ) THEN
    RAISE EXCEPTION 'This course already exists in the program. Add a Professor to it instead.'
      USING ERRCODE = '23505';
  END IF;

  IF p_professor_id IS NOT NULL THEN
    PERFORM securitres_private.admin_ensure_professor_program(p_actor_id, p_professor_id, p_program_id);
  END IF;

  INSERT INTO public.course_offerings (course_code, course_name, section, professor_id, program_id)
  VALUES (v_code, v_name, securitres_private.next_offering_section(v_code), p_professor_id, p_program_id)
  RETURNING id INTO v_course_id;
  RETURN v_course_id;
END;
$function$;

ALTER FUNCTION public.admin_create_course(uuid, text, text, uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.admin_create_course(uuid, text, text, uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_create_course(uuid, text, text, uuid, uuid) TO service_role;

-- Puts a Professor on a course. If the course has no Professor yet, they become its Professor.
-- Otherwise a new offering of the same course is created for them, so enrolled Students and
-- existing letters keep their current Professor. The Professor is authorized for the program.
CREATE FUNCTION public.admin_add_professor_to_course(
  p_actor_id uuid,
  p_course_id uuid,
  p_professor_id uuid
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_program_id uuid;
  v_code text;
  v_name text;
  v_current_professor uuid;
  v_course_id uuid;
BEGIN
  PERFORM securitres_private.begin_admin_action(p_actor_id);

  SELECT course.program_id, course.course_code, course.course_name, course.professor_id
  INTO v_program_id, v_code, v_name, v_current_professor
  FROM public.course_offerings AS course
  WHERE course.id = p_course_id
  FOR UPDATE;
  IF v_program_id IS NULL THEN
    RAISE EXCEPTION 'The course was not found or has no program.'
      USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(v_program_id::text || ':' || pg_catalog.lower(v_code), 0)
  );
  IF EXISTS (
    SELECT 1 FROM public.course_offerings AS course
    WHERE course.program_id = v_program_id
      AND pg_catalog.lower(course.course_code) = pg_catalog.lower(v_code)
      AND course.professor_id = p_professor_id
  ) THEN
    RAISE EXCEPTION 'This Professor already teaches this course.'
      USING ERRCODE = '23505';
  END IF;

  PERFORM securitres_private.admin_ensure_professor_program(p_actor_id, p_professor_id, v_program_id);

  IF v_current_professor IS NULL THEN
    UPDATE public.course_offerings SET professor_id = p_professor_id WHERE id = p_course_id;
    RETURN p_course_id;
  END IF;

  INSERT INTO public.course_offerings (course_code, course_name, section, professor_id, program_id)
  VALUES (v_code, v_name, securitres_private.next_offering_section(v_code), p_professor_id, v_program_id)
  RETURNING id INTO v_course_id;
  RETURN v_course_id;
END;
$function$;

ALTER FUNCTION public.admin_add_professor_to_course(uuid, uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.admin_add_professor_to_course(uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_add_professor_to_course(uuid, uuid, uuid) TO service_role;

CREATE FUNCTION public.admin_grant_professor_program(
  p_actor_id uuid,
  p_professor_id uuid,
  p_program_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  PERFORM securitres_private.begin_admin_action(p_actor_id);
  PERFORM securitres_private.admin_ensure_professor_program(p_actor_id, p_professor_id, p_program_id);
END;
$function$;

ALTER FUNCTION public.admin_grant_professor_program(uuid, uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.admin_grant_professor_program(uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_grant_professor_program(uuid, uuid, uuid) TO service_role;

-- Revokes a Professor's program authorization. Their courses and letters stay; they can no
-- longer invite or enroll Students in that program.
CREATE FUNCTION public.admin_revoke_professor_program(
  p_actor_id uuid,
  p_professor_id uuid,
  p_program_id uuid
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_assignment_id uuid;
BEGIN
  PERFORM securitres_private.begin_admin_action(p_actor_id);
  PERFORM 1 FROM public.profiles WHERE id = p_professor_id FOR UPDATE;

  SELECT assignment.id INTO v_assignment_id
  FROM public.professor_program_assignments AS assignment
  WHERE assignment.professor_id = p_professor_id
    AND assignment.program_id = p_program_id
    AND assignment.revoked_at IS NULL
  FOR UPDATE;
  IF v_assignment_id IS NULL THEN
    RETURN false;
  END IF;

  UPDATE public.professor_program_assignments
  SET revoked_at = pg_catalog.statement_timestamp(),
      revoked_by = p_actor_id
  WHERE id = v_assignment_id;
  RETURN true;
END;
$function$;

ALTER FUNCTION public.admin_revoke_professor_program(uuid, uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.admin_revoke_professor_program(uuid, uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.admin_revoke_professor_program(uuid, uuid, uuid) TO service_role;

-- 4. Deans no longer manage courses or Professors.
REVOKE EXECUTE ON FUNCTION public.create_course_offering_for_program(text, text, text, uuid, uuid)
  FROM authenticated;
REVOKE EXECUTE ON FUNCTION public.assign_professor_to_course_offering(uuid, uuid)
  FROM authenticated;
REVOKE EXECUTE ON FUNCTION public.reassign_professor_to_course_offering(uuid, uuid)
  FROM authenticated;
REVOKE EXECUTE ON FUNCTION public.add_professor_to_existing_course(uuid, uuid)
  FROM authenticated;
REVOKE EXECUTE ON FUNCTION public.grant_professor_program_authorization(uuid, uuid)
  FROM authenticated;
REVOKE EXECUTE ON FUNCTION public.revoke_professor_program_authorization(uuid, uuid)
  FROM authenticated;

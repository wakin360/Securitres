BEGIN;

DO $preflight$
BEGIN
  IF pg_catalog.to_regprocedure('securitres_private.can_dean_access_program(uuid)') IS NULL THEN
    RAISE EXCEPTION
      'Registration migration blocked: the reviewed Dean program authorization helper is unavailable.';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM public.dean_program_assignments
    WHERE revoked_at IS NULL
    GROUP BY program_id
    HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION
      'Registration migration blocked: multiple active Deans are assigned to the same program. Review live assignments before retrying.';
  END IF;
END
$preflight$;

CREATE UNIQUE INDEX IF NOT EXISTS dean_program_assignments_one_active_per_program_uidx
  ON public.dean_program_assignments (program_id)
  WHERE revoked_at IS NULL;

ALTER TABLE public.course_offerings
  ADD COLUMN IF NOT EXISTS program_id uuid;

DO $course_program_fkey$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.course_offerings'::regclass
      AND conname = 'course_offerings_program_id_fkey'
  ) THEN
    ALTER TABLE public.course_offerings
      ADD CONSTRAINT course_offerings_program_id_fkey
      FOREIGN KEY (program_id)
      REFERENCES public.academic_programs (id)
      ON DELETE RESTRICT;
  END IF;
END
$course_program_fkey$;

DO $test101_program_mapping$
DECLARE
  v_program_count integer;
  v_program_id uuid;
  v_course_count integer;
  v_course_id uuid;
  v_existing_program_id uuid;
BEGIN
  SELECT count(*)::integer
  INTO v_program_count
  FROM public.academic_programs AS program
  WHERE program.canonical_name = 'BS Information Technology'
    AND program.is_active IS TRUE;
  IF v_program_count <> 1 THEN
    RAISE EXCEPTION
      'Course mapping blocked: expected exactly one active BS Information Technology program; found %.',
      v_program_count;
  END IF;
  SELECT program.id
  INTO v_program_id
  FROM public.academic_programs AS program
  WHERE program.canonical_name = 'BS Information Technology'
    AND program.is_active IS TRUE;

  SELECT count(*)::integer
  INTO v_course_count
  FROM public.course_offerings AS course
  WHERE course.course_code = 'TEST101'
    AND course.section = 'A';
  IF v_course_count <> 1 THEN
    RAISE EXCEPTION
      'Course mapping blocked: expected exactly one TEST101, Section A offering; found %.',
      v_course_count;
  END IF;
  SELECT course.id, course.program_id
  INTO v_course_id, v_existing_program_id
  FROM public.course_offerings AS course
  WHERE course.course_code = 'TEST101'
    AND course.section = 'A';

  IF v_existing_program_id IS NULL THEN
    UPDATE public.course_offerings
    SET program_id = v_program_id
    WHERE id = v_course_id;
  ELSIF v_existing_program_id IS DISTINCT FROM v_program_id THEN
    RAISE EXCEPTION
      'Course mapping blocked: TEST101, Section A already belongs to a different program.';
  END IF;
END
$test101_program_mapping$;

CREATE INDEX IF NOT EXISTS course_offerings_program_id_idx
  ON public.course_offerings (program_id)
  WHERE program_id IS NOT NULL;

CREATE TABLE public.professor_program_assignments (
  id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
  professor_id uuid NOT NULL REFERENCES public.profiles (id) ON DELETE RESTRICT,
  program_id uuid NOT NULL REFERENCES public.academic_programs (id) ON DELETE RESTRICT,
  assigned_at timestamptz NOT NULL DEFAULT pg_catalog.statement_timestamp(),
  assigned_by uuid NOT NULL REFERENCES public.profiles (id) ON DELETE RESTRICT,
  revoked_at timestamptz,
  revoked_by uuid REFERENCES public.profiles (id) ON DELETE RESTRICT,
  CONSTRAINT professor_program_assignments_revocation_pair CHECK (
    (revoked_at IS NULL) = (revoked_by IS NULL)
  ),
  CONSTRAINT professor_program_assignments_revocation_order CHECK (
    revoked_at IS NULL OR revoked_at >= assigned_at
  )
);

CREATE UNIQUE INDEX professor_program_assignments_one_active_uidx
  ON public.professor_program_assignments (professor_id, program_id)
  WHERE revoked_at IS NULL;

CREATE INDEX professor_program_assignments_program_history_idx
  ON public.professor_program_assignments (program_id, assigned_at DESC);

CREATE INDEX professor_program_assignments_professor_history_idx
  ON public.professor_program_assignments (professor_id, assigned_at DESC);

ALTER TABLE public.professor_program_assignments ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.professor_program_assignments
  FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.guard_professor_program_assignment()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $assignment_guard$
DECLARE
  v_professor_role text;
  v_program_active boolean;
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Professor program assignment history cannot be deleted.'
      USING ERRCODE = '23514';
  ELSIF TG_OP = 'INSERT' THEN
    IF NEW.revoked_at IS NOT NULL OR NEW.revoked_by IS NOT NULL THEN
      RAISE EXCEPTION 'Professor program assignments must be created active.'
        USING ERRCODE = '23514';
    END IF;
    IF NEW.assigned_at IS DISTINCT FROM pg_catalog.statement_timestamp()
       OR NEW.assigned_by IS DISTINCT FROM (SELECT auth.uid()) THEN
      RAISE EXCEPTION 'Professor assignment attribution must use the authenticated Dean and database timestamp.'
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

    IF NOT securitres_private.can_dean_access_program(NEW.program_id) THEN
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
       OR NEW.revoked_by IS DISTINCT FROM (SELECT auth.uid())
       OR NEW.revoked_at IS DISTINCT FROM pg_catalog.statement_timestamp()
       OR NEW.revoked_at < OLD.assigned_at THEN
      RAISE EXCEPTION 'Revocation must use the authenticated Dean and database timestamp.'
        USING ERRCODE = '23514';
    END IF;
    IF NOT securitres_private.can_dean_access_program(OLD.program_id) THEN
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

CREATE TRIGGER professor_program_assignments_guard
  BEFORE INSERT OR UPDATE OR DELETE ON public.professor_program_assignments
  FOR EACH ROW
  EXECUTE FUNCTION public.guard_professor_program_assignment();

CREATE FUNCTION securitres_private.can_professor_access_program(p_program_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT (SELECT auth.uid()) IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.profiles AS professor
      JOIN public.academic_programs AS program
        ON program.id = p_program_id
       AND program.is_active IS TRUE
      JOIN public.professor_program_assignments AS assignment
        ON assignment.professor_id = professor.id
       AND assignment.program_id = program.id
       AND assignment.revoked_at IS NULL
      WHERE professor.id = (SELECT auth.uid())
        AND professor.role = 'professor'
    );
$function$;

ALTER FUNCTION securitres_private.can_professor_access_program(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION securitres_private.can_professor_access_program(uuid)
  FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION securitres_private.lock_dean_program_authorizations(p_program_ids uuid[])
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_requested_count integer;
  v_locked_count integer;
BEGIN
  IF (SELECT auth.uid()) IS NULL
     OR (SELECT public.current_profile_role()) IS DISTINCT FROM 'dean'
     OR p_program_ids IS NULL THEN
    RETURN false;
  END IF;
  SELECT count(DISTINCT selected.program_id)::integer
  INTO v_requested_count
  FROM unnest(p_program_ids) AS selected(program_id);
  IF v_requested_count <> pg_catalog.cardinality(p_program_ids) THEN
    RETURN false;
  END IF;

  PERFORM assignment.program_id
  FROM public.dean_program_assignments AS assignment
  JOIN public.academic_programs AS program
    ON program.id = assignment.program_id
   AND program.is_active IS TRUE
  WHERE assignment.dean_id = (SELECT auth.uid())
    AND assignment.program_id = ANY(p_program_ids)
    AND assignment.revoked_at IS NULL
  ORDER BY assignment.program_id
  FOR SHARE OF assignment;
  GET DIAGNOSTICS v_locked_count = ROW_COUNT;
  RETURN v_locked_count = v_requested_count;
END;
$function$;

ALTER FUNCTION securitres_private.lock_dean_program_authorizations(uuid[]) OWNER TO postgres;
REVOKE ALL ON FUNCTION securitres_private.lock_dean_program_authorizations(uuid[])
  FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION securitres_private.lock_professor_program_authorizations(
  p_professor_id uuid,
  p_program_ids uuid[]
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_actor_role text := (SELECT public.current_profile_role());
  v_requested_count integer;
  v_locked_count integer;
BEGIN
  IF (SELECT auth.uid()) IS NULL
     OR p_professor_id IS NULL
     OR p_program_ids IS NULL
     OR (v_actor_role = 'professor' AND p_professor_id <> (SELECT auth.uid()))
     OR (v_actor_role = 'dean'
       AND NOT securitres_private.lock_dean_program_authorizations(p_program_ids))
     OR v_actor_role IS NULL
     OR v_actor_role NOT IN ('dean', 'professor') THEN
    RETURN false;
  END IF;
  SELECT count(DISTINCT selected.program_id)::integer
  INTO v_requested_count
  FROM unnest(p_program_ids) AS selected(program_id);
  IF v_requested_count <> pg_catalog.cardinality(p_program_ids) THEN
    RETURN false;
  END IF;

  PERFORM assignment.program_id
  FROM public.professor_program_assignments AS assignment
  JOIN public.academic_programs AS program
    ON program.id = assignment.program_id
   AND program.is_active IS TRUE
  WHERE assignment.professor_id = p_professor_id
    AND assignment.program_id = ANY(p_program_ids)
    AND assignment.revoked_at IS NULL
  ORDER BY assignment.program_id
  FOR SHARE OF assignment;
  GET DIAGNOSTICS v_locked_count = ROW_COUNT;
  RETURN v_locked_count = v_requested_count;
END;
$function$;

ALTER FUNCTION securitres_private.lock_professor_program_authorizations(uuid, uuid[]) OWNER TO postgres;
REVOKE ALL ON FUNCTION securitres_private.lock_professor_program_authorizations(uuid, uuid[])
  FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION public.registration_options()
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_role text;
  v_programs jsonb;
  v_courses jsonb;
BEGIN
  v_role := (SELECT public.current_profile_role());
  IF v_role NOT IN ('dean', 'professor') OR (SELECT auth.uid()) IS NULL THEN
    RAISE EXCEPTION 'Registration options are unavailable.'
      USING ERRCODE = '42501';
  END IF;

  IF v_role = 'dean' THEN
    SELECT coalesce(
      jsonb_agg(jsonb_build_object('id', program.id, 'canonical_name', program.canonical_name)
        ORDER BY program.canonical_name),
      '[]'::jsonb
    )
    INTO v_programs
    FROM public.academic_programs AS program
    WHERE program.is_active IS TRUE
      AND securitres_private.can_dean_access_program(program.id);

    SELECT coalesce(
      jsonb_agg(jsonb_build_object(
        'id', course.id,
        'course_code', course.course_code,
        'course_name', course.course_name,
        'section', course.section,
        'program_id', course.program_id,
        'professor_id', course.professor_id
      ) ORDER BY course.course_code, course.section),
      '[]'::jsonb
    )
    INTO v_courses
    FROM public.course_offerings AS course
    WHERE course.program_id IS NOT NULL
      AND securitres_private.can_dean_access_program(course.program_id);
  ELSE
    SELECT coalesce(
      jsonb_agg(jsonb_build_object('id', program.id, 'canonical_name', program.canonical_name)
        ORDER BY program.canonical_name),
      '[]'::jsonb
    )
    INTO v_programs
    FROM public.academic_programs AS program
    WHERE program.is_active IS TRUE
      AND securitres_private.can_professor_access_program(program.id);

    SELECT coalesce(
      jsonb_agg(jsonb_build_object(
        'id', course.id,
        'course_code', course.course_code,
        'course_name', course.course_name,
        'section', course.section,
        'program_id', course.program_id
      ) ORDER BY course.course_code, course.section),
      '[]'::jsonb
    )
    INTO v_courses
    FROM public.course_offerings AS course
    WHERE course.professor_id = (SELECT auth.uid())
      AND course.program_id IS NOT NULL
      AND securitres_private.can_professor_access_program(course.program_id);
  END IF;

  RETURN jsonb_build_object('programs', v_programs, 'courses', v_courses);
END;
$function$;

ALTER FUNCTION public.registration_options() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.registration_options()
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.registration_options() TO authenticated;

CREATE FUNCTION public.grant_professor_program_authorization(
  p_professor_id uuid,
  p_program_id uuid
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_assignment_id uuid;
BEGIN
  IF (SELECT auth.uid()) IS NULL
     OR (SELECT public.current_profile_role()) IS DISTINCT FROM 'dean'
     OR NOT securitres_private.lock_dean_program_authorizations(ARRAY[p_program_id])
     OR NOT securitres_private.can_dean_access_program(p_program_id) THEN
    RAISE EXCEPTION 'The authenticated Dean is not authorized for this program.'
      USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = p_professor_id AND role = 'professor'
  ) THEN
    RAISE EXCEPTION 'The target account must have the Professor role.'
      USING ERRCODE = '23514';
  END IF;

  INSERT INTO public.professor_program_assignments (professor_id, program_id, assigned_by)
  VALUES (p_professor_id, p_program_id, (SELECT auth.uid()))
  ON CONFLICT (professor_id, program_id) WHERE revoked_at IS NULL
  DO NOTHING
  RETURNING id INTO v_assignment_id;

  IF v_assignment_id IS NOT NULL THEN
    RETURN v_assignment_id;
  END IF;

  SELECT assignment.id INTO v_assignment_id
  FROM public.professor_program_assignments AS assignment
  WHERE assignment.professor_id = p_professor_id
    AND assignment.program_id = p_program_id
    AND assignment.revoked_at IS NULL;
  RETURN v_assignment_id;
END;
$function$;

ALTER FUNCTION public.grant_professor_program_authorization(uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.grant_professor_program_authorization(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.grant_professor_program_authorization(uuid, uuid)
  TO authenticated;

CREATE FUNCTION public.revoke_professor_program_authorization(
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
  IF (SELECT auth.uid()) IS NULL
     OR (SELECT public.current_profile_role()) IS DISTINCT FROM 'dean'
     OR NOT securitres_private.lock_dean_program_authorizations(ARRAY[p_program_id])
     OR NOT securitres_private.can_dean_access_program(p_program_id) THEN
    RAISE EXCEPTION 'The authenticated Dean is not authorized for this program.'
      USING ERRCODE = '42501';
  END IF;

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
      revoked_by = (SELECT auth.uid())
  WHERE id = v_assignment_id;
  RETURN true;
END;
$function$;

ALTER FUNCTION public.revoke_professor_program_authorization(uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.revoke_professor_program_authorization(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.revoke_professor_program_authorization(uuid, uuid)
  TO authenticated;

CREATE FUNCTION public.create_course_offering_for_program(
  p_course_code text,
  p_course_name text,
  p_section text,
  p_program_id uuid,
  p_professor_id uuid
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_course_id uuid;
BEGIN
  IF (SELECT auth.uid()) IS NULL
     OR (SELECT public.current_profile_role()) IS DISTINCT FROM 'dean'
     OR NOT securitres_private.lock_dean_program_authorizations(ARRAY[p_program_id])
     OR NOT securitres_private.can_dean_access_program(p_program_id) THEN
    RAISE EXCEPTION 'The authenticated Dean is not authorized for this program.'
      USING ERRCODE = '42501';
  END IF;
  IF p_course_code IS NULL OR pg_catalog.btrim(p_course_code) = ''
     OR p_course_name IS NULL OR pg_catalog.btrim(p_course_name) = ''
     OR p_section IS NULL OR pg_catalog.btrim(p_section) = '' THEN
    RAISE EXCEPTION 'Course code, name, and section are required.'
      USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = p_professor_id AND role = 'professor'
  ) OR NOT securitres_private.lock_professor_program_authorizations(p_professor_id, ARRAY[p_program_id])
    OR NOT EXISTS (
    SELECT 1 FROM public.professor_program_assignments AS assignment
    WHERE assignment.professor_id = p_professor_id
      AND assignment.program_id = p_program_id
      AND assignment.revoked_at IS NULL
  ) THEN
    RAISE EXCEPTION 'The Professor is not authorized for this program.'
      USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.course_offerings (
    course_code, course_name, section, professor_id, program_id
  )
  VALUES (
    pg_catalog.btrim(p_course_code),
    pg_catalog.btrim(p_course_name),
    pg_catalog.btrim(p_section),
    p_professor_id,
    p_program_id
  )
  RETURNING id INTO v_course_id;
  RETURN v_course_id;
END;
$function$;

ALTER FUNCTION public.create_course_offering_for_program(text, text, text, uuid, uuid)
  OWNER TO postgres;
REVOKE ALL ON FUNCTION public.create_course_offering_for_program(text, text, text, uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.create_course_offering_for_program(text, text, text, uuid, uuid)
  TO authenticated;

CREATE FUNCTION public.assign_professor_to_course_offering(
  p_course_id uuid,
  p_professor_id uuid
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_program_id uuid;
BEGIN
  IF (SELECT auth.uid()) IS NULL
     OR (SELECT public.current_profile_role()) IS DISTINCT FROM 'dean' THEN
    RAISE EXCEPTION 'Only an authenticated Dean can assign a Professor.'
      USING ERRCODE = '42501';
  END IF;

  SELECT course.program_id INTO v_program_id
  FROM public.course_offerings AS course
  WHERE course.id = p_course_id
  FOR UPDATE;
  IF v_program_id IS NULL
     OR NOT securitres_private.lock_dean_program_authorizations(ARRAY[v_program_id])
     OR NOT securitres_private.can_dean_access_program(v_program_id) THEN
    RAISE EXCEPTION 'The course offering was not found or is outside the Dean''s authorized programs.'
      USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = p_professor_id AND role = 'professor'
  ) OR NOT securitres_private.lock_professor_program_authorizations(p_professor_id, ARRAY[v_program_id])
    OR NOT EXISTS (
    SELECT 1 FROM public.professor_program_assignments AS assignment
    WHERE assignment.professor_id = p_professor_id
      AND assignment.program_id = v_program_id
      AND assignment.revoked_at IS NULL
  ) THEN
    RAISE EXCEPTION 'The Professor is not authorized for the course program.'
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.course_offerings
  SET professor_id = p_professor_id
  WHERE id = p_course_id;
END;
$function$;

ALTER FUNCTION public.assign_professor_to_course_offering(uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.assign_professor_to_course_offering(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.assign_professor_to_course_offering(uuid, uuid)
  TO authenticated;

CREATE FUNCTION securitres_private.enroll_student_in_assigned_courses_core(
  p_student_id uuid,
  p_course_ids uuid[]
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_enrolled integer;
  v_course_count integer;
  v_program_ids uuid[];
BEGIN
  IF (SELECT auth.uid()) IS NULL
     OR (SELECT public.current_profile_role()) IS DISTINCT FROM 'professor' THEN
    RAISE EXCEPTION 'Only an authenticated Professor can enroll Students.'
      USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = p_student_id AND role = 'student'
  ) THEN
    RAISE EXCEPTION 'The target account must have the Student role.'
      USING ERRCODE = '23514';
  END IF;
  IF p_course_ids IS NULL OR pg_catalog.cardinality(p_course_ids) = 0 THEN
    RAISE EXCEPTION 'Select at least one assigned course.'
      USING ERRCODE = '22023';
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(p_course_ids) AS requested(course_id) WHERE course_id IS NULL)
     OR pg_catalog.cardinality(p_course_ids) <> (
       SELECT count(DISTINCT course_id)
       FROM unnest(p_course_ids) AS requested(course_id)
     ) THEN
    RAISE EXCEPTION 'Course selections must be unique and valid.'
      USING ERRCODE = '22023';
  END IF;

  PERFORM course.id
  FROM public.course_offerings AS course
  WHERE course.id = ANY(p_course_ids)
  ORDER BY course.id
  FOR SHARE OF course;
  GET DIAGNOSTICS v_course_count = ROW_COUNT;
  IF v_course_count <> pg_catalog.cardinality(p_course_ids) THEN
    RAISE EXCEPTION 'One or more selected courses are not assigned to this Professor.'
      USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.course_offerings AS course
    WHERE course.id = ANY(p_course_ids)
      AND course.program_id IS NULL
  ) THEN
    RAISE EXCEPTION 'One or more selected courses have no verified program mapping.'
      USING ERRCODE = '42501';
  END IF;

  SELECT pg_catalog.array_agg(DISTINCT course.program_id ORDER BY course.program_id)
  INTO v_program_ids
  FROM public.course_offerings AS course
  WHERE course.id = ANY(p_course_ids);
  IF NOT securitres_private.lock_professor_program_authorizations((SELECT auth.uid()), v_program_ids) THEN
    RAISE EXCEPTION 'The Professor is not authorized for one or more course programs.'
      USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.course_offerings AS course
    WHERE course.id = ANY(p_course_ids)
      AND (
        course.professor_id <> (SELECT auth.uid())
        OR NOT securitres_private.can_professor_access_program(course.program_id)
      )
  ) THEN
    RAISE EXCEPTION 'One or more selected courses are not assigned to this Professor or an active program authorization.'
      USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.course_enrollments (course_id, student_id)
  SELECT DISTINCT requested.course_id, p_student_id
  FROM unnest(p_course_ids) AS requested(course_id)
  ON CONFLICT (course_id, student_id) DO NOTHING;
  GET DIAGNOSTICS v_enrolled = ROW_COUNT;
  RETURN v_enrolled;
END;
$function$;

ALTER FUNCTION securitres_private.enroll_student_in_assigned_courses_core(uuid, uuid[])
  OWNER TO postgres;
REVOKE ALL ON FUNCTION securitres_private.enroll_student_in_assigned_courses_core(uuid, uuid[])
  FROM PUBLIC, anon, authenticated, service_role;

COMMENT ON COLUMN public.course_offerings.program_id IS
  'Owning academic program. Nullable until every existing course offering has a verified manual mapping.';
COMMENT ON TABLE public.professor_program_assignments IS
  'Append-only Professor-to-program authorization history. Active assignments are Dean-granted and program-scoped.';

COMMIT;

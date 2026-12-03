BEGIN;

DO $preflight$
BEGIN
  IF pg_catalog.to_regprocedure('public.registration_options()') IS NULL
     OR pg_catalog.to_regprocedure('securitres_private.enroll_student_in_assigned_courses_core(uuid,uuid[])') IS NULL
     OR pg_catalog.to_regprocedure('securitres_private.can_professor_access_program(uuid)') IS NULL
     OR pg_catalog.to_regprocedure('securitres_private.lock_dean_program_authorizations(uuid[])') IS NULL
     OR pg_catalog.to_regprocedure('securitres_private.lock_professor_program_authorizations(uuid,uuid[])') IS NULL THEN
    RAISE EXCEPTION
      'User provisioning migration blocked: registration authorization migration is not available.';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_attribute
    WHERE attrelid = 'public.profiles'::regclass
      AND attname = 'full_name_envelope'
      AND NOT attisdropped
  ) THEN
    RAISE EXCEPTION
      'User provisioning migration blocked: encrypted profile name storage is unavailable.';
  END IF;
  IF pg_catalog.to_regprocedure('securitres_private.is_valid_phase1_envelope(jsonb)') IS NULL THEN
    RAISE EXCEPTION
      'User provisioning migration blocked: the reviewed encrypted-envelope validator is unavailable.';
  END IF;
END
$preflight$;

CREATE TABLE public.registration_requests (
  id uuid PRIMARY KEY,
  requested_by uuid NOT NULL REFERENCES public.profiles (id) ON DELETE RESTRICT,
  requested_role text NOT NULL CHECK (requested_role IN ('student', 'professor')),
  target_email text NOT NULL CHECK (
    target_email = pg_catalog.lower(pg_catalog.btrim(target_email))
    AND pg_catalog.strpos(target_email, '@') > 1
  ),
  home_program_id uuid REFERENCES public.academic_programs (id) ON DELETE RESTRICT,
  program_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  course_ids uuid[] NOT NULL DEFAULT '{}'::uuid[],
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'completed', 'cancelled')),
  auth_user_id uuid REFERENCES auth.users (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.statement_timestamp(),
  completed_at timestamptz,
  CONSTRAINT registration_requests_role_scope CHECK (
    (
      requested_role = 'student'
      AND home_program_id IS NOT NULL
      AND pg_catalog.cardinality(program_ids) = 0
      AND pg_catalog.cardinality(course_ids) > 0
    )
    OR (
      requested_role = 'professor'
      AND home_program_id IS NULL
      AND pg_catalog.cardinality(program_ids) > 0
    )
  ),
  CONSTRAINT registration_requests_completion_pair CHECK (
    (state = 'completed') = (completed_at IS NOT NULL AND auth_user_id IS NOT NULL)
  )
);

CREATE UNIQUE INDEX registration_requests_one_pending_email_uidx
  ON public.registration_requests (pg_catalog.lower(target_email))
  WHERE state = 'pending';

CREATE INDEX registration_requests_requestor_history_idx
  ON public.registration_requests (requested_by, created_at DESC);

ALTER TABLE public.registration_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE public.registration_requests
  FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.enroll_student_in_assigned_courses(
  p_student_id uuid,
  p_course_ids uuid[]
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_email text;
  v_pending_request_id uuid;
BEGIN
  IF (SELECT auth.uid()) IS NULL
     OR (SELECT public.current_profile_role()) IS DISTINCT FROM 'professor' THEN
    RAISE EXCEPTION 'Only an authenticated Professor can enroll Students.'
      USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (
    SELECT 1
    FROM public.profiles AS profile
    WHERE profile.id = p_student_id
      AND profile.role = 'student'
  ) THEN
    RAISE EXCEPTION 'The target account must have the Student role.'
      USING ERRCODE = '23514';
  END IF;

  SELECT pg_catalog.lower(pg_catalog.btrim(auth_user.email::text))
  INTO v_email
  FROM auth.users AS auth_user
  WHERE auth_user.id = p_student_id;
  IF v_email IS NULL THEN
    RAISE EXCEPTION 'The target Auth account is unavailable.'
      USING ERRCODE = '23514';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(v_email, 0)
  );
  SELECT request.id
  INTO v_pending_request_id
  FROM public.registration_requests AS request
  WHERE request.target_email = v_email
    AND request.state = 'pending'
  FOR UPDATE;
  IF v_pending_request_id IS NOT NULL THEN
    RAISE EXCEPTION 'Student registration is still in progress. Retry after registration completes.'
      USING ERRCODE = '40901';
  END IF;

  RETURN securitres_private.enroll_student_in_assigned_courses_core(
    p_student_id,
    p_course_ids
  );
END;
$function$;

ALTER FUNCTION public.enroll_student_in_assigned_courses(uuid, uuid[]) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.enroll_student_in_assigned_courses(uuid, uuid[])
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.enroll_student_in_assigned_courses(uuid, uuid[])
  TO authenticated;

CREATE FUNCTION public.prepare_registration_request(
  p_request_id uuid,
  p_email text,
  p_requested_role text,
  p_home_program_id uuid,
  p_program_ids uuid[],
  p_course_ids uuid[]
)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_actor_id uuid := (SELECT auth.uid());
  v_actor_role text := (SELECT public.current_profile_role());
  v_email text := pg_catalog.lower(pg_catalog.btrim(p_email));
  v_program_ids uuid[] := coalesce(p_program_ids, '{}'::uuid[]);
  v_course_ids uuid[] := coalesce(p_course_ids, '{}'::uuid[]);
  v_request_id uuid;
  v_existing public.registration_requests%ROWTYPE;
  v_course_program_ids uuid[];
  v_valid_count integer;
BEGIN
  IF v_actor_id IS NULL OR p_request_id IS NULL
     OR p_requested_role IS NULL
     OR p_requested_role NOT IN ('student', 'professor')
     OR v_email IS NULL OR pg_catalog.strpos(v_email, '@') < 2
     OR pg_catalog.right(v_email, 1) = '@' THEN
    RAISE EXCEPTION 'Registration request is invalid.'
      USING ERRCODE = '22023';
  END IF;

  IF EXISTS (SELECT 1 FROM unnest(v_program_ids) AS item(value) WHERE value IS NULL)
     OR EXISTS (SELECT 1 FROM unnest(v_course_ids) AS item(value) WHERE value IS NULL)
     OR pg_catalog.cardinality(v_program_ids) <> (
       SELECT count(DISTINCT value) FROM unnest(v_program_ids) AS item(value)
     )
     OR pg_catalog.cardinality(v_course_ids) <> (
       SELECT count(DISTINCT value) FROM unnest(v_course_ids) AS item(value)
     ) THEN
    RAISE EXCEPTION 'Registration selections must be unique and valid.'
      USING ERRCODE = '22023';
  END IF;

  IF p_requested_role = 'professor' THEN
    IF v_actor_role IS DISTINCT FROM 'dean'
       OR p_home_program_id IS NOT NULL
       OR pg_catalog.cardinality(v_program_ids) = 0
       OR NOT securitres_private.lock_dean_program_authorizations(v_program_ids) THEN
      RAISE EXCEPTION 'Only a Dean can prepare a Professor registration.'
        USING ERRCODE = '42501';
    END IF;
    SELECT count(*) INTO v_valid_count
    FROM unnest(v_program_ids) AS selected(program_id)
    JOIN public.academic_programs AS program
      ON program.id = selected.program_id
     AND program.is_active IS TRUE
    WHERE securitres_private.can_dean_access_program(program.id);
    IF v_valid_count <> pg_catalog.cardinality(v_program_ids) THEN
      RAISE EXCEPTION 'One or more selected programs are outside the Dean''s active authorization.'
        USING ERRCODE = '42501';
    END IF;
    IF EXISTS (
      SELECT 1
      FROM unnest(v_course_ids) AS selected(course_id)
      LEFT JOIN public.course_offerings AS course
        ON course.id = selected.course_id
       AND course.program_id = ANY(v_program_ids)
      WHERE course.id IS NULL
    ) THEN
      RAISE EXCEPTION 'One or more selected courses are outside the selected programs.'
        USING ERRCODE = '42501';
    END IF;
  ELSE
    IF v_actor_role IS DISTINCT FROM 'professor'
       OR p_home_program_id IS NULL
       OR pg_catalog.cardinality(v_program_ids) <> 0
       OR pg_catalog.cardinality(v_course_ids) = 0
       OR NOT securitres_private.lock_professor_program_authorizations(v_actor_id, ARRAY[p_home_program_id])
       OR NOT securitres_private.can_professor_access_program(p_home_program_id) THEN
      RAISE EXCEPTION 'The Professor is not authorized to register a Student for the selected home program.'
        USING ERRCODE = '42501';
    END IF;
    SELECT count(*) INTO v_valid_count
    FROM unnest(v_course_ids) AS selected(course_id)
    JOIN public.course_offerings AS course
      ON course.id = selected.course_id
     AND course.professor_id = v_actor_id
     AND course.program_id IS NOT NULL
    WHERE securitres_private.can_professor_access_program(course.program_id);
    IF v_valid_count <> pg_catalog.cardinality(v_course_ids) THEN
      RAISE EXCEPTION 'One or more selected courses are not assigned to this Professor in an authorized program.'
        USING ERRCODE = '42501';
    END IF;
    SELECT pg_catalog.array_agg(DISTINCT course.program_id ORDER BY course.program_id)
    INTO v_course_program_ids
    FROM public.course_offerings AS course
    WHERE course.id = ANY(v_course_ids);
    IF NOT securitres_private.lock_professor_program_authorizations(v_actor_id, v_course_program_ids) THEN
      RAISE EXCEPTION 'Professor program authorization changed while preparing Student registration.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(v_email, 0)
  );
  INSERT INTO public.registration_requests (
    id, requested_by, requested_role, target_email, home_program_id, program_ids, course_ids
  )
  VALUES (
    p_request_id, v_actor_id, p_requested_role, v_email,
    p_home_program_id, v_program_ids, v_course_ids
  )
  ON CONFLICT (pg_catalog.lower(target_email)) WHERE state = 'pending'
  DO NOTHING
  RETURNING id INTO v_request_id;

  IF v_request_id IS NOT NULL THEN
    RETURN v_request_id;
  END IF;

  SELECT request.* INTO v_existing
  FROM public.registration_requests AS request
  WHERE pg_catalog.lower(request.target_email) = v_email
    AND request.state = 'pending'
  FOR UPDATE;
  IF v_existing.id IS NULL
     OR v_existing.requested_by IS DISTINCT FROM v_actor_id
     OR v_existing.requested_role IS DISTINCT FROM p_requested_role THEN
    RAISE EXCEPTION 'A pending registration already exists for this email.'
      USING ERRCODE = '23505';
  END IF;
  UPDATE public.registration_requests
  SET home_program_id = p_home_program_id,
      program_ids = v_program_ids,
      course_ids = v_course_ids
  WHERE id = v_existing.id
    AND state = 'pending';
  RETURN v_existing.id;
END;
$function$;

ALTER FUNCTION public.prepare_registration_request(uuid, text, text, uuid, uuid[], uuid[])
  OWNER TO postgres;
REVOKE ALL ON FUNCTION public.prepare_registration_request(uuid, text, text, uuid, uuid[], uuid[])
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.prepare_registration_request(uuid, text, text, uuid, uuid[], uuid[])
  TO authenticated;

CREATE FUNCTION public.complete_registration_request(
  p_request_id uuid,
  p_auth_user_id uuid,
  p_full_name_envelope jsonb
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_request public.registration_requests%ROWTYPE;
  v_auth_email text;
  v_user_metadata jsonb;
  v_profile_role text;
  v_profile_program_id uuid;
  v_is_new_account boolean := false;
  v_enrolled integer := 0;
  v_program_id uuid;
  v_course_id uuid;
  v_valid_count integer;
BEGIN
  IF (SELECT auth.uid()) IS NULL THEN
    RAISE EXCEPTION 'Sign in to complete this registration.'
      USING ERRCODE = '42501';
  END IF;
  SELECT request.* INTO v_request
  FROM public.registration_requests AS request
  WHERE request.id = p_request_id
    AND request.requested_by = (SELECT auth.uid())
  FOR UPDATE;
  IF v_request.id IS NULL THEN
    RAISE EXCEPTION 'Registration request is unavailable.'
      USING ERRCODE = '42501';
  END IF;
  IF v_request.state = 'completed' THEN
    IF v_request.auth_user_id IS DISTINCT FROM p_auth_user_id THEN
      RAISE EXCEPTION 'Registration request was completed for a different account.'
        USING ERRCODE = '42501';
    END IF;
    RETURN jsonb_build_object(
      'status', 'completed',
      'role', v_request.requested_role,
      'user_id', v_request.auth_user_id,
      'enrolled', 0
    );
  END IF;
  IF v_request.state <> 'pending' OR p_auth_user_id IS NULL THEN
    RAISE EXCEPTION 'Registration request is not pending.'
      USING ERRCODE = '40901';
  END IF;

  SELECT auth_user.email::text, auth_user.raw_user_meta_data
  INTO v_auth_email, v_user_metadata
  FROM auth.users AS auth_user
  WHERE auth_user.id = p_auth_user_id;
  IF v_auth_email IS NULL
     OR pg_catalog.lower(pg_catalog.btrim(v_auth_email)) <> v_request.target_email THEN
    RAISE EXCEPTION 'The authenticated account does not match the registration email.'
      USING ERRCODE = '42501';
  END IF;

  SELECT profile.role, profile.program_id
  INTO v_profile_role, v_profile_program_id
  FROM public.profiles AS profile
  WHERE profile.id = p_auth_user_id
  FOR UPDATE;
  IF v_profile_role IS NULL THEN
    RAISE EXCEPTION 'The account profile is not available yet.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_request.requested_role = 'professor' THEN
    IF (SELECT public.current_profile_role()) IS DISTINCT FROM 'dean'
       OR v_profile_role = 'dean'
       OR v_profile_role NOT IN ('student', 'professor') THEN
      RAISE EXCEPTION 'The account cannot be registered as a Professor.'
        USING ERRCODE = '42501';
    END IF;
    IF v_profile_role = 'student' THEN
      IF v_user_metadata ->> 'registration_request_id' IS DISTINCT FROM p_request_id::text
         OR v_profile_program_id IS NOT NULL
         OR p_full_name_envelope IS NULL
         OR NOT securitres_private.is_valid_phase1_envelope(p_full_name_envelope)
         OR p_full_name_envelope ->> 'plaintextType' IS DISTINCT FROM 'string' THEN
        RAISE EXCEPTION 'The account is not a matching, incomplete Professor invitation.'
          USING ERRCODE = '42501';
      END IF;
      UPDATE public.profiles
      SET role = 'professor',
          full_name = NULL,
          full_name_envelope = p_full_name_envelope
      WHERE id = p_auth_user_id
        AND role = 'student'
        AND program_id IS NULL;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'The account profile changed during registration.'
          USING ERRCODE = '40001';
      END IF;
      v_is_new_account := true;
    END IF;

    IF NOT securitres_private.lock_dean_program_authorizations(v_request.program_ids) THEN
      RAISE EXCEPTION 'Dean authorization changed before Professor registration completed.'
        USING ERRCODE = '42501';
    END IF;
    SELECT count(*) INTO v_valid_count
    FROM unnest(v_request.program_ids) AS selected(program_id)
    JOIN public.academic_programs AS program
      ON program.id = selected.program_id
     AND program.is_active IS TRUE
    WHERE securitres_private.can_dean_access_program(program.id);
    IF v_valid_count <> pg_catalog.cardinality(v_request.program_ids) THEN
      RAISE EXCEPTION 'Dean authorization changed before Professor registration completed.'
        USING ERRCODE = '42501';
    END IF;

    FOREACH v_program_id IN ARRAY v_request.program_ids LOOP
      PERFORM public.grant_professor_program_authorization(p_auth_user_id, v_program_id);
    END LOOP;

    FOREACH v_course_id IN ARRAY v_request.course_ids LOOP
      PERFORM public.assign_professor_to_course_offering(v_course_id, p_auth_user_id);
    END LOOP;
  ELSE
    IF (SELECT public.current_profile_role()) IS DISTINCT FROM 'professor'
       OR v_profile_role <> 'student' THEN
      RAISE EXCEPTION 'Only a Professor can register a Student account.'
        USING ERRCODE = '42501';
    END IF;
    IF NOT securitres_private.lock_professor_program_authorizations(
         (SELECT auth.uid()),
         ARRAY[v_request.home_program_id]
       )
       OR NOT securitres_private.can_professor_access_program(v_request.home_program_id) THEN
      RAISE EXCEPTION 'Professor program authorization changed before Student registration completed.'
        USING ERRCODE = '42501';
    END IF;

    IF v_user_metadata ->> 'registration_request_id' = p_request_id::text THEN
      IF v_profile_program_id IS NOT NULL
         OR p_full_name_envelope IS NULL
         OR NOT securitres_private.is_valid_phase1_envelope(p_full_name_envelope)
         OR p_full_name_envelope ->> 'plaintextType' IS DISTINCT FROM 'string' THEN
        RAISE EXCEPTION 'The new Student profile is already assigned or incomplete.'
          USING ERRCODE = '23514';
      END IF;
      UPDATE public.profiles
      SET program_id = v_request.home_program_id,
          full_name = NULL,
          full_name_envelope = p_full_name_envelope
      WHERE id = p_auth_user_id
        AND role = 'student'
        AND program_id IS NULL;
      IF NOT FOUND THEN
        RAISE EXCEPTION 'The Student profile changed during registration.'
          USING ERRCODE = '40001';
      END IF;
      v_is_new_account := true;
    END IF;

    SELECT securitres_private.enroll_student_in_assigned_courses_core(
      p_auth_user_id,
      v_request.course_ids
    )
    INTO v_enrolled;
  END IF;

  UPDATE public.registration_requests
  SET state = 'completed',
      auth_user_id = p_auth_user_id,
      completed_at = pg_catalog.statement_timestamp()
  WHERE id = p_request_id
    AND state = 'pending';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Registration request changed during completion.'
      USING ERRCODE = '40001';
  END IF;

  RETURN jsonb_build_object(
    'status', CASE WHEN v_is_new_account THEN 'registered' ELSE 'completed' END,
    'role', v_request.requested_role,
    'user_id', p_auth_user_id,
    'enrolled', v_enrolled
  );
END;
$function$;

ALTER FUNCTION public.complete_registration_request(uuid, uuid, jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.complete_registration_request(uuid, uuid, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.complete_registration_request(uuid, uuid, jsonb)
  TO authenticated;

CREATE FUNCTION public.cancel_registration_request(p_request_id uuid)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF (SELECT auth.uid()) IS NULL THEN
    RAISE EXCEPTION 'Sign in to cancel this registration request.'
      USING ERRCODE = '42501';
  END IF;
  UPDATE public.registration_requests
  SET state = 'cancelled'
  WHERE id = p_request_id
    AND requested_by = (SELECT auth.uid())
    AND state = 'pending';
  RETURN FOUND;
END;
$function$;

ALTER FUNCTION public.cancel_registration_request(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.cancel_registration_request(uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.cancel_registration_request(uuid) TO authenticated;

CREATE FUNCTION public.is_registration_request_pending_for_caller(p_request_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT (SELECT auth.uid()) IS NOT NULL
    AND EXISTS (
      SELECT 1
      FROM public.registration_requests AS request
      WHERE request.id = p_request_id
        AND request.requested_by = (SELECT auth.uid())
        AND request.state = 'pending'
    );
$function$;

ALTER FUNCTION public.is_registration_request_pending_for_caller(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.is_registration_request_pending_for_caller(uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_registration_request_pending_for_caller(uuid)
  TO authenticated;

COMMENT ON TABLE public.registration_requests IS
  'Private invitation recovery state. No direct table access is granted; caller-scoped RPCs revalidate authorization at completion.';

COMMIT;

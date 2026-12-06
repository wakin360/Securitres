BEGIN;

DO $preflight$
DECLARE
  v_profile_column_count integer;
BEGIN
  IF pg_catalog.to_regclass('public.profiles') IS NULL
     OR pg_catalog.to_regclass('public.registration_requests') IS NULL
     OR pg_catalog.to_regclass('public.academic_programs') IS NULL
     OR pg_catalog.to_regprocedure('public.complete_registration_request(uuid,uuid,jsonb)') IS NULL
     OR pg_catalog.to_regprocedure('public.grant_professor_program_authorization(uuid,uuid)') IS NULL
     OR pg_catalog.to_regprocedure('public.assign_professor_to_course_offering(uuid,uuid)') IS NULL
     OR pg_catalog.to_regprocedure('securitres_private.can_dean_access_program(uuid)') IS NULL
     OR pg_catalog.to_regprocedure('securitres_private.can_professor_access_program(uuid)') IS NULL
     OR pg_catalog.to_regprocedure('securitres_private.lock_dean_program_authorizations(uuid[])') IS NULL
     OR pg_catalog.to_regprocedure('securitres_private.lock_professor_program_authorizations(uuid,uuid[])') IS NULL
     OR pg_catalog.to_regprocedure('securitres_private.enroll_student_in_assigned_courses_core(uuid,uuid[])') IS NULL
     OR pg_catalog.to_regprocedure('securitres_private.is_valid_phase1_envelope(jsonb)') IS NULL THEN
    RAISE EXCEPTION
      'Registration identity migration blocked: a required existing registration, authorization, enrollment, or encryption function is unavailable.';
  END IF;

  SELECT count(*)::integer
  INTO v_profile_column_count
  FROM pg_catalog.pg_attribute
  WHERE attrelid = 'public.profiles'::regclass
    AND attname = ANY (ARRAY[
      'role',
      'program_id',
      'full_name',
      'full_name_envelope',
      'student_number',
      'student_number_envelope',
      'student_number_index',
      'program',
      'program_envelope'
    ])
    AND attnum > 0
    AND NOT attisdropped;
  IF v_profile_column_count <> 9 THEN
    RAISE EXCEPTION
      'Registration identity migration blocked: expected encrypted identity columns are missing.';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_index AS index_info
    WHERE index_info.indexrelid = pg_catalog.to_regclass('public.profiles_student_number_index_key')
      AND index_info.indrelid = 'public.profiles'::regclass
      AND index_info.indisunique
      AND index_info.indisvalid
      AND pg_catalog.pg_get_expr(index_info.indpred, index_info.indrelid)
        = '(student_number_index IS NOT NULL)'
      AND pg_catalog.pg_get_indexdef(index_info.indexrelid)
        LIKE '%(student_number_index) WHERE (student_number_index IS NOT NULL)%'
  ) THEN
    RAISE EXCEPTION
      'Registration identity migration blocked: the reviewed unique student-number index is missing or differs.';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_constraint
    WHERE conrelid = 'public.profiles'::regclass
      AND conname = 'profiles_student_number_index_format_check'
      AND convalidated
  ) THEN
    RAISE EXCEPTION
      'Registration identity migration blocked: student-number index format validation is missing.';
  END IF;
END
$preflight$;

CREATE FUNCTION public.complete_registration_request_with_identity(
  p_actor_id uuid,
  p_request_id uuid,
  p_auth_user_id uuid,
  p_full_name_envelope jsonb,
  p_student_number_envelope jsonb,
  p_student_number_index text,
  p_program_envelope jsonb,
  p_update_existing_professor_name boolean
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_request public.registration_requests%ROWTYPE;
  v_profile public.profiles%ROWTYPE;
  v_auth_email text;
  v_user_metadata jsonb;
  v_is_new_account boolean := false;
  v_identity_updated boolean := false;
  v_name_updated boolean := false;
  v_enrolled integer := 0;
  v_program_id uuid;
  v_course_id uuid;
  v_valid_count integer;
  v_professor_program_ids uuid[];
  v_full_name text;
  v_full_name_envelope jsonb;
  v_student_number text;
  v_student_number_envelope jsonb;
  v_student_number_index text;
  v_program text;
  v_program_envelope jsonb;
  v_profile_program_id uuid;
BEGIN
  IF p_actor_id IS NULL
     OR p_request_id IS NULL
     OR p_auth_user_id IS NULL
     OR p_update_existing_professor_name IS NULL THEN
    RAISE EXCEPTION 'This registration operation must be completed by the trusted server.'
      USING ERRCODE = '42501';
  END IF;

  PERFORM pg_catalog.set_config('request.jwt.claim.sub', p_actor_id::text, true);
  PERFORM pg_catalog.set_config('request.jwt.claim.role', 'authenticated', true);
  PERFORM pg_catalog.set_config('request.jwt.claims', pg_catalog.jsonb_build_object(
    'sub', p_actor_id::text,
    'role', 'authenticated'
  )::text, true);

  IF (SELECT auth.uid()) IS NULL
     OR p_request_id IS NULL
     OR p_auth_user_id IS NULL
     OR p_update_existing_professor_name IS NULL THEN
    RAISE EXCEPTION 'Sign in and provide a valid registration request.'
      USING ERRCODE = '42501';
  END IF;

  SELECT request.*
  INTO v_request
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
      'enrolled', 0,
      'identity_updated', false,
      'name_updated', false
    );
  END IF;
  IF v_request.state <> 'pending' THEN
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

  SELECT profile.*
  INTO v_profile
  FROM public.profiles AS profile
  WHERE profile.id = p_auth_user_id
  FOR UPDATE;
  IF v_profile.id IS NULL THEN
    RAISE EXCEPTION 'The account profile is not available yet.'
      USING ERRCODE = 'P0001';
  END IF;

  IF v_request.requested_role = 'professor' THEN
    IF (SELECT public.current_profile_role()) IS DISTINCT FROM 'dean'
       OR v_profile.role NOT IN ('student', 'professor')
       OR v_request.home_program_id IS NOT NULL
       OR pg_catalog.cardinality(v_request.program_ids) = 0 THEN
      RAISE EXCEPTION 'Only an authorized Dean can complete this Professor registration.'
        USING ERRCODE = '42501';
    END IF;
    IF p_full_name_envelope IS NULL
       OR NOT securitres_private.is_valid_phase1_envelope(p_full_name_envelope)
       OR p_full_name_envelope ->> 'plaintextType' IS DISTINCT FROM 'string'
       OR p_student_number_envelope IS NOT NULL
       OR p_student_number_index IS NOT NULL
       OR p_program_envelope IS NOT NULL
       OR p_update_existing_professor_name IS DISTINCT FROM (v_profile.role = 'professor') THEN
      RAISE EXCEPTION 'The Professor identity details are invalid.'
        USING ERRCODE = '23514';
    END IF;

    IF NOT securitres_private.lock_dean_program_authorizations(v_request.program_ids) THEN
      RAISE EXCEPTION 'Dean authorization changed before Professor registration completed.'
        USING ERRCODE = '42501';
    END IF;
    SELECT count(*)::integer
    INTO v_valid_count
    FROM unnest(v_request.program_ids) AS selected(program_id)
    JOIN public.academic_programs AS program
      ON program.id = selected.program_id
     AND program.is_active IS TRUE
    WHERE securitres_private.can_dean_access_program(program.id);
    IF v_valid_count <> pg_catalog.cardinality(v_request.program_ids) THEN
      RAISE EXCEPTION 'Dean authorization changed before Professor registration completed.'
        USING ERRCODE = '42501';
    END IF;
    IF EXISTS (
      SELECT 1
      FROM unnest(v_request.course_ids) AS selected(course_id)
      LEFT JOIN public.course_offerings AS course
        ON course.id = selected.course_id
       AND course.program_id = ANY(v_request.program_ids)
      WHERE course.id IS NULL
    ) THEN
      RAISE EXCEPTION 'A selected course is outside the Dean-authorized programs.'
        USING ERRCODE = '42501';
    END IF;

    IF v_profile.role = 'student' THEN
      IF v_user_metadata ->> 'registration_request_id' IS DISTINCT FROM p_request_id::text
         OR v_profile.program_id IS NOT NULL
         OR NULLIF(pg_catalog.btrim(v_profile.full_name), '') IS NOT NULL
         OR v_profile.full_name_envelope IS NOT NULL
         OR p_update_existing_professor_name IS TRUE THEN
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
      v_name_updated := true;
    ELSIF p_update_existing_professor_name THEN
      SELECT coalesce(
        pg_catalog.array_agg(DISTINCT assignment.program_id ORDER BY assignment.program_id),
        '{}'::uuid[]
      )
      INTO v_professor_program_ids
      FROM public.professor_program_assignments AS assignment
      WHERE assignment.professor_id = p_auth_user_id
        AND assignment.revoked_at IS NULL;

      IF pg_catalog.cardinality(v_professor_program_ids) > 0
         AND (
           NOT securitres_private.lock_dean_program_authorizations(v_professor_program_ids)
           OR NOT securitres_private.lock_professor_program_authorizations(
             p_auth_user_id,
             v_professor_program_ids
           )
         ) THEN
        RAISE EXCEPTION 'A Dean must be authorized for every active program before changing this Professor name.'
          USING ERRCODE = '42501';
      END IF;
      UPDATE public.profiles
      SET full_name = NULL,
          full_name_envelope = p_full_name_envelope
      WHERE id = p_auth_user_id
        AND role = 'professor';
      IF NOT FOUND THEN
        RAISE EXCEPTION 'The Professor profile changed during registration.'
          USING ERRCODE = '40001';
      END IF;
      v_name_updated := true;
    END IF;

    FOREACH v_program_id IN ARRAY v_request.program_ids LOOP
      PERFORM public.grant_professor_program_authorization(p_auth_user_id, v_program_id);
    END LOOP;

    FOREACH v_course_id IN ARRAY v_request.course_ids LOOP
      PERFORM public.assign_professor_to_course_offering(v_course_id, p_auth_user_id);
    END LOOP;
  ELSE
    IF (SELECT public.current_profile_role()) IS DISTINCT FROM 'professor'
       OR v_profile.role <> 'student'
       OR p_update_existing_professor_name IS TRUE
       OR v_request.home_program_id IS NULL
       OR pg_catalog.cardinality(v_request.course_ids) = 0 THEN
      RAISE EXCEPTION 'Only an authorized Professor can complete this Student registration.'
        USING ERRCODE = '42501';
    END IF;
    IF p_full_name_envelope IS NULL
       OR NOT securitres_private.is_valid_phase1_envelope(p_full_name_envelope)
       OR p_full_name_envelope ->> 'plaintextType' IS DISTINCT FROM 'string'
       OR p_student_number_envelope IS NULL
       OR NOT securitres_private.is_valid_phase1_envelope(p_student_number_envelope)
       OR p_student_number_envelope ->> 'plaintextType' IS DISTINCT FROM 'string'
       OR p_student_number_index IS NULL
       OR p_student_number_index !~ '^[0-9a-f]{64}$'
       OR p_program_envelope IS NULL
       OR NOT securitres_private.is_valid_phase1_envelope(p_program_envelope)
       OR p_program_envelope ->> 'plaintextType' IS DISTINCT FROM 'string' THEN
      RAISE EXCEPTION 'The encrypted Student identity details are invalid.'
        USING ERRCODE = '23514';
    END IF;
    IF NOT securitres_private.lock_professor_program_authorizations(
         (SELECT auth.uid()),
         ARRAY[v_request.home_program_id]
       )
       OR NOT securitres_private.can_professor_access_program(v_request.home_program_id) THEN
      RAISE EXCEPTION 'Professor program authorization changed before Student registration completed.'
        USING ERRCODE = '42501';
    END IF;

    v_full_name := v_profile.full_name;
    v_full_name_envelope := v_profile.full_name_envelope;
    v_student_number := v_profile.student_number;
    v_student_number_envelope := v_profile.student_number_envelope;
    v_student_number_index := v_profile.student_number_index;
    v_program := v_profile.program;
    v_program_envelope := v_profile.program_envelope;
    v_profile_program_id := v_profile.program_id;

    IF v_user_metadata ->> 'registration_request_id' = p_request_id::text THEN
      IF v_profile.program_id IS NOT NULL
         OR NULLIF(pg_catalog.btrim(v_profile.full_name), '') IS NOT NULL
         OR v_profile.full_name_envelope IS NOT NULL
         OR NULLIF(pg_catalog.btrim(v_profile.student_number), '') IS NOT NULL
         OR v_profile.student_number_envelope IS NOT NULL
         OR v_profile.student_number_index IS NOT NULL
         OR NULLIF(pg_catalog.btrim(v_profile.program), '') IS NOT NULL
         OR v_profile.program_envelope IS NOT NULL THEN
        RAISE EXCEPTION 'The new Student profile already contains identity data.'
          USING ERRCODE = '23514';
      END IF;

      v_full_name := NULL;
      v_full_name_envelope := p_full_name_envelope;
      v_student_number := NULL;
      v_student_number_envelope := p_student_number_envelope;
      v_student_number_index := p_student_number_index;
      v_program := NULL;
      v_program_envelope := p_program_envelope;
      v_profile_program_id := v_request.home_program_id;
      v_is_new_account := true;
      v_identity_updated := true;
    ELSE
      IF v_full_name_envelope IS NULL THEN
        IF NULLIF(pg_catalog.btrim(v_full_name), '') IS NOT NULL THEN
          RAISE EXCEPTION 'The existing Student name must be encrypted through the profile repair workflow before registration can continue.'
            USING ERRCODE = '23514';
        END IF;
        v_full_name := NULL;
        v_full_name_envelope := p_full_name_envelope;
        v_identity_updated := true;
      END IF;

      IF v_student_number_envelope IS NULL THEN
        IF NULLIF(pg_catalog.btrim(v_student_number), '') IS NOT NULL
           OR v_student_number_index IS NOT NULL THEN
          RAISE EXCEPTION 'The existing Student number must be repaired through the profile workflow before registration can continue.'
            USING ERRCODE = '23514';
        END IF;
        v_student_number := NULL;
        v_student_number_envelope := p_student_number_envelope;
        v_student_number_index := p_student_number_index;
        v_identity_updated := true;
      ELSIF v_student_number_index IS NULL THEN
        IF p_student_number_envelope IS DISTINCT FROM v_student_number_envelope THEN
          RAISE EXCEPTION 'The existing Student number envelope changed during registration.'
            USING ERRCODE = '40001';
        END IF;
        v_student_number_index := p_student_number_index;
        v_identity_updated := true;
      ELSIF v_student_number_index IS DISTINCT FROM p_student_number_index THEN
        RAISE EXCEPTION 'The Student number does not match the existing account.'
          USING ERRCODE = '23514';
      END IF;

      IF v_profile_program_id IS NULL THEN
        IF v_program_envelope IS NOT NULL
           OR NULLIF(pg_catalog.btrim(v_program), '') IS NOT NULL THEN
          RAISE EXCEPTION 'The existing Student program identity must be repaired before its program assignment can be completed.'
            USING ERRCODE = '23514';
        END IF;
        v_profile_program_id := v_request.home_program_id;
        v_identity_updated := true;
      END IF;

      IF v_program_envelope IS NULL THEN
        IF NULLIF(pg_catalog.btrim(v_program), '') IS NOT NULL THEN
          RAISE EXCEPTION 'The existing Student program must be encrypted through the profile repair workflow before registration can continue.'
            USING ERRCODE = '23514';
        END IF;
        v_program := NULL;
        v_program_envelope := p_program_envelope;
        v_identity_updated := true;
      END IF;
    END IF;

    IF v_full_name_envelope IS NULL
       OR v_student_number_envelope IS NULL
       OR v_student_number_index IS NULL
       OR v_program_envelope IS NULL
       OR v_profile_program_id IS NULL THEN
      RAISE EXCEPTION 'The Student identity is incomplete.'
        USING ERRCODE = '23514';
    END IF;

    UPDATE public.profiles
    SET full_name = v_full_name,
        full_name_envelope = v_full_name_envelope,
        student_number = v_student_number,
        student_number_envelope = v_student_number_envelope,
        student_number_index = v_student_number_index,
        program = v_program,
        program_envelope = v_program_envelope,
        program_id = v_profile_program_id
    WHERE id = p_auth_user_id
      AND role = 'student';
    IF NOT FOUND THEN
      RAISE EXCEPTION 'The Student profile changed during registration.'
        USING ERRCODE = '40001';
    END IF;

    SELECT count(*)::integer
    INTO v_valid_count
    FROM unnest(v_request.course_ids) AS selected(course_id)
    JOIN public.course_offerings AS course
      ON course.id = selected.course_id
     AND course.professor_id = (SELECT auth.uid())
     AND course.program_id IS NOT NULL
    WHERE securitres_private.can_professor_access_program(course.program_id);
    IF v_valid_count <> pg_catalog.cardinality(v_request.course_ids)
       OR NOT securitres_private.lock_professor_program_authorizations(
         (SELECT auth.uid()),
         ARRAY(
           SELECT DISTINCT course.program_id
           FROM public.course_offerings AS course
           WHERE course.id = ANY(v_request.course_ids)
           ORDER BY course.program_id
         )
       ) THEN
      RAISE EXCEPTION 'One or more selected courses are no longer assigned to this Professor in an authorized program.'
        USING ERRCODE = '42501';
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
    'enrolled', v_enrolled,
    'identity_updated', v_identity_updated,
    'name_updated', v_name_updated
  );
END;
$function$;

ALTER FUNCTION public.complete_registration_request_with_identity(
  uuid, uuid, uuid, jsonb, jsonb, text, jsonb, boolean
) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.complete_registration_request_with_identity(
  uuid, uuid, uuid, jsonb, jsonb, text, jsonb, boolean
) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.complete_registration_request_with_identity(
  uuid, uuid, uuid, jsonb, jsonb, text, jsonb, boolean
) TO service_role;

COMMENT ON FUNCTION public.complete_registration_request_with_identity(
  uuid, uuid, uuid, jsonb, jsonb, text, jsonb, boolean
) IS
  'Completes caller-owned registration requests, provisions encrypted identity, and preserves caller-specific program and course authorization.';

COMMIT;

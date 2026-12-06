BEGIN;

DO $preflight$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM public.excuse_letters AS letter
    LEFT JOIN public.course_offerings AS course
      ON course.id = letter.course_id
    LEFT JOIN public.profiles AS professor
      ON professor.id = course.professor_id
    WHERE course.id IS NULL
       OR course.professor_id IS NULL
       OR professor.role IS DISTINCT FROM 'professor'
  ) THEN
    RAISE EXCEPTION
      'Academic workflow migration aborted: every existing letter must map to a valid Professor assignment.';
  END IF;
END;
$preflight$;

ALTER TABLE public.course_offerings
  ALTER COLUMN professor_id DROP NOT NULL;

ALTER TABLE public.excuse_letters
  ADD COLUMN recipient_professor_id uuid,
  ADD COLUMN student_section text;

UPDATE public.excuse_letters AS letter
SET recipient_professor_id = course.professor_id
FROM public.course_offerings AS course
WHERE course.id = letter.course_id;

ALTER TABLE public.excuse_letters
  ALTER COLUMN recipient_professor_id SET NOT NULL,
  ADD CONSTRAINT excuse_letters_recipient_professor_id_fkey
    FOREIGN KEY (recipient_professor_id)
    REFERENCES public.profiles (id)
    ON DELETE RESTRICT,
  ADD CONSTRAINT excuse_letters_student_section_check
    CHECK (
      student_section IS NULL
      OR (
        pg_catalog.btrim(student_section) <> ''
        AND pg_catalog.length(student_section) <= 40
      )
    );

CREATE INDEX excuse_letters_recipient_professor_approved_idx
  ON public.excuse_letters (recipient_professor_id, decided_at DESC, id)
  WHERE status = 'approved';

CREATE FUNCTION public.prevent_excuse_letter_recipient_changes()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF NEW.recipient_professor_id IS DISTINCT FROM OLD.recipient_professor_id
     OR NEW.student_section IS DISTINCT FROM OLD.student_section THEN
    RAISE EXCEPTION 'The letter recipient and student section cannot be changed.'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$function$;

ALTER FUNCTION public.prevent_excuse_letter_recipient_changes() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.prevent_excuse_letter_recipient_changes()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER excuse_letters_recipient_immutable
  BEFORE UPDATE OF recipient_professor_id, student_section
  ON public.excuse_letters
  FOR EACH ROW
  EXECUTE FUNCTION public.prevent_excuse_letter_recipient_changes();

CREATE OR REPLACE FUNCTION public.registration_options()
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
  v_professors jsonb;
BEGIN
  v_role := (SELECT public.current_profile_role());
  IF v_role NOT IN ('dean', 'professor') OR (SELECT auth.uid()) IS NULL THEN
    RAISE EXCEPTION 'Registration options are unavailable.'
      USING ERRCODE = '42501';
  END IF;

  IF v_role = 'dean' THEN
    SELECT coalesce(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'id', program.id,
          'canonical_name', program.canonical_name
        ) ORDER BY program.canonical_name
      ),
      '[]'::jsonb
    )
    INTO v_programs
    FROM public.academic_programs AS program
    WHERE program.is_active IS TRUE
      AND securitres_private.can_dean_access_program(program.id);

    SELECT coalesce(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'id', course.id,
          'course_code', course.course_code,
          'course_name', course.course_name,
          'section', course.section,
          'program_id', course.program_id,
          'professor_id', course.professor_id
        ) ORDER BY course.course_code, course.section
      ),
      '[]'::jsonb
    )
    INTO v_courses
    FROM public.course_offerings AS course
    WHERE course.program_id IS NOT NULL
      AND securitres_private.can_dean_access_program(course.program_id);

    SELECT coalesce(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'id', professor.id,
          'program_id', assignment.program_id,
          'full_name', professor.full_name,
          'full_name_envelope', professor.full_name_envelope
        ) ORDER BY professor.full_name, professor.id
      ),
      '[]'::jsonb
    )
    INTO v_professors
    FROM public.profiles AS professor
    JOIN public.professor_program_assignments AS assignment
      ON assignment.professor_id = professor.id
     AND assignment.revoked_at IS NULL
    WHERE professor.role = 'professor'
      AND securitres_private.can_dean_access_program(assignment.program_id);
  ELSE
    SELECT coalesce(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'id', program.id,
          'canonical_name', program.canonical_name
        ) ORDER BY program.canonical_name
      ),
      '[]'::jsonb
    )
    INTO v_programs
    FROM public.academic_programs AS program
    WHERE program.is_active IS TRUE
      AND securitres_private.can_professor_access_program(program.id);

    SELECT coalesce(
      pg_catalog.jsonb_agg(
        pg_catalog.jsonb_build_object(
          'id', course.id,
          'course_code', course.course_code,
          'course_name', course.course_name,
          'section', course.section,
          'program_id', course.program_id,
          'professor_id', course.professor_id
        ) ORDER BY course.course_code, course.section
      ),
      '[]'::jsonb
    )
    INTO v_courses
    FROM public.course_offerings AS course
    WHERE course.professor_id = (SELECT auth.uid())
      AND course.program_id IS NOT NULL
      AND securitres_private.can_professor_access_program(course.program_id);

    v_professors := '[]'::jsonb;
  END IF;

  RETURN pg_catalog.jsonb_build_object(
    'programs', v_programs,
    'courses', v_courses,
    'professors', v_professors
  );
END;
$function$;

ALTER FUNCTION public.registration_options() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.registration_options()
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.registration_options() TO authenticated;

CREATE OR REPLACE FUNCTION public.create_course_offering_for_program(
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
  v_section text;
  v_index integer := 1;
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
     OR pg_catalog.length(pg_catalog.btrim(p_course_code)) > 40
     OR pg_catalog.length(pg_catalog.btrim(p_course_name)) > 160 THEN
    RAISE EXCEPTION 'A valid course code and course name are required.'
      USING ERRCODE = '22023';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      p_program_id::text || ':' || pg_catalog.lower(pg_catalog.btrim(p_course_code)),
      0
    )
  );

  IF EXISTS (
    SELECT 1
    FROM public.course_offerings AS course
    WHERE course.program_id = p_program_id
      AND pg_catalog.lower(course.course_code) = pg_catalog.lower(pg_catalog.btrim(p_course_code))
  ) THEN
    RAISE EXCEPTION 'This course already exists. Assign or add a Professor to the existing course.'
      USING ERRCODE = '23505';
  END IF;

  IF p_professor_id IS NOT NULL AND (
    NOT EXISTS (
      SELECT 1 FROM public.profiles
      WHERE id = p_professor_id AND role = 'professor'
    )
    OR NOT securitres_private.lock_professor_program_authorizations(
      p_professor_id,
      ARRAY[p_program_id]
    )
    OR NOT EXISTS (
      SELECT 1
      FROM public.professor_program_assignments AS assignment
      WHERE assignment.professor_id = p_professor_id
        AND assignment.program_id = p_program_id
        AND assignment.revoked_at IS NULL
    )
  ) THEN
    RAISE EXCEPTION 'The Professor is not authorized for this program.'
      USING ERRCODE = '42501';
  END IF;

  v_section := nullif(pg_catalog.btrim(p_section), '');
  IF v_section IS NULL THEN
    LOOP
      v_section := 'OFFERING-' || v_index::text;
      EXIT WHEN NOT EXISTS (
        SELECT 1
        FROM public.course_offerings AS course
        WHERE pg_catalog.lower(course.course_code)
          = pg_catalog.lower(pg_catalog.btrim(p_course_code))
          AND course.section = v_section
      );
      v_index := v_index + 1;
    END LOOP;
  END IF;

  INSERT INTO public.course_offerings (
    course_code, course_name, section, professor_id, program_id
  )
  VALUES (
    pg_catalog.btrim(p_course_code),
    pg_catalog.btrim(p_course_name),
    v_section,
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

CREATE OR REPLACE FUNCTION public.assign_professor_to_course_offering(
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
  v_course_code text;
  v_course_name text;
  v_section text;
  v_existing_professor_id uuid;
  v_index integer := 1;
BEGIN
  IF (SELECT auth.uid()) IS NULL
     OR (SELECT public.current_profile_role()) IS DISTINCT FROM 'dean' THEN
    RAISE EXCEPTION 'Only an authenticated Dean can assign a Professor.'
      USING ERRCODE = '42501';
  END IF;

  SELECT course.program_id, course.course_code, course.course_name, course.professor_id
  INTO v_program_id, v_course_code, v_course_name, v_existing_professor_id
  FROM public.course_offerings AS course
  WHERE course.id = p_course_id
  FOR UPDATE;
  IF v_program_id IS NULL
     OR NOT securitres_private.lock_dean_program_authorizations(ARRAY[v_program_id])
     OR NOT securitres_private.can_dean_access_program(v_program_id) THEN
    RAISE EXCEPTION 'The course was not found or is outside the Dean''s authorized programs.'
      USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = p_professor_id AND role = 'professor'
  ) OR NOT securitres_private.lock_professor_program_authorizations(
    p_professor_id, ARRAY[v_program_id]
  ) OR NOT EXISTS (
    SELECT 1
    FROM public.professor_program_assignments AS assignment
    WHERE assignment.professor_id = p_professor_id
      AND assignment.program_id = v_program_id
      AND assignment.revoked_at IS NULL
  ) THEN
    RAISE EXCEPTION 'The Professor is not authorized for the course program.'
      USING ERRCODE = '42501';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      v_program_id::text || ':' || pg_catalog.lower(v_course_code),
      0
    )
  );

  IF EXISTS (
    SELECT 1
    FROM public.course_offerings AS other_course
    WHERE other_course.id <> p_course_id
      AND other_course.program_id = v_program_id
      AND pg_catalog.lower(other_course.course_code) = pg_catalog.lower(v_course_code)
      AND other_course.professor_id = p_professor_id
  ) THEN
    RAISE EXCEPTION 'This Professor is already assigned to this course.'
      USING ERRCODE = '23505';
  END IF;

  IF v_existing_professor_id IS NOT NULL
     AND v_existing_professor_id IS DISTINCT FROM p_professor_id THEN
    LOOP
      v_section := 'OFFERING-' || v_index::text;
      EXIT WHEN NOT EXISTS (
        SELECT 1
        FROM public.course_offerings AS course
        WHERE pg_catalog.lower(course.course_code) = pg_catalog.lower(v_course_code)
          AND course.section = v_section
      );
      v_index := v_index + 1;
    END LOOP;

    INSERT INTO public.course_offerings (
      course_code, course_name, section, professor_id, program_id
    )
    VALUES (
      v_course_code, v_course_name, v_section, p_professor_id, v_program_id
    );
    RETURN;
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

CREATE FUNCTION public.reassign_professor_to_course_offering(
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
  v_course_code text;
  v_current_professor_id uuid;
BEGIN
  IF (SELECT auth.uid()) IS NULL
     OR (SELECT public.current_profile_role()) IS DISTINCT FROM 'dean' THEN
    RAISE EXCEPTION 'Only an authenticated Dean can reassign a Professor.'
      USING ERRCODE = '42501';
  END IF;

  SELECT course.program_id, course.course_code, course.professor_id
  INTO v_program_id, v_course_code, v_current_professor_id
  FROM public.course_offerings AS course
  WHERE course.id = p_course_id
  FOR UPDATE;
  IF v_program_id IS NULL
     OR v_current_professor_id IS NULL
     OR NOT securitres_private.lock_dean_program_authorizations(ARRAY[v_program_id])
     OR NOT securitres_private.can_dean_access_program(v_program_id) THEN
    RAISE EXCEPTION 'The assigned course was not found or is outside the Dean''s authorized programs.'
      USING ERRCODE = '42501';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      v_program_id::text || ':' || pg_catalog.lower(v_course_code),
      0
    )
  );

  IF NOT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = p_professor_id AND role = 'professor'
  ) OR NOT securitres_private.lock_professor_program_authorizations(
    p_professor_id, ARRAY[v_program_id]
  ) OR NOT EXISTS (
    SELECT 1
    FROM public.professor_program_assignments AS assignment
    WHERE assignment.professor_id = p_professor_id
      AND assignment.program_id = v_program_id
      AND assignment.revoked_at IS NULL
  ) THEN
    RAISE EXCEPTION 'The Professor is not authorized for the course program.'
      USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.course_offerings AS other_course
    WHERE other_course.id <> p_course_id
      AND other_course.program_id = v_program_id
      AND pg_catalog.lower(other_course.course_code) = pg_catalog.lower(v_course_code)
      AND other_course.professor_id = p_professor_id
  ) THEN
    RAISE EXCEPTION 'This Professor is already assigned to this course.'
      USING ERRCODE = '23505';
  END IF;

  UPDATE public.course_offerings
  SET professor_id = p_professor_id
  WHERE id = p_course_id;
END;
$function$;

ALTER FUNCTION public.reassign_professor_to_course_offering(uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.reassign_professor_to_course_offering(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.reassign_professor_to_course_offering(uuid, uuid)
  TO authenticated;

CREATE FUNCTION public.add_professor_to_existing_course(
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
  v_course_code text;
  v_course_name text;
  v_section text;
  v_course_id uuid;
  v_index integer := 1;
BEGIN
  IF (SELECT auth.uid()) IS NULL
     OR (SELECT public.current_profile_role()) IS DISTINCT FROM 'dean' THEN
    RAISE EXCEPTION 'Only an authenticated Dean can add a Professor to a course.'
      USING ERRCODE = '42501';
  END IF;

  SELECT course.program_id, course.course_code, course.course_name
  INTO v_program_id, v_course_code, v_course_name
  FROM public.course_offerings AS course
  WHERE course.id = p_course_id
  FOR SHARE;
  IF v_program_id IS NULL
     OR NOT securitres_private.lock_dean_program_authorizations(ARRAY[v_program_id])
     OR NOT securitres_private.can_dean_access_program(v_program_id) THEN
    RAISE EXCEPTION 'The course was not found or is outside the Dean''s authorized programs.'
      USING ERRCODE = '42501';
  END IF;

  PERFORM pg_catalog.pg_advisory_xact_lock(
    pg_catalog.hashtextextended(
      v_program_id::text || ':' || pg_catalog.lower(v_course_code),
      0
    )
  );

  IF NOT EXISTS (
    SELECT 1 FROM public.profiles
    WHERE id = p_professor_id AND role = 'professor'
  ) OR NOT securitres_private.lock_professor_program_authorizations(
    p_professor_id, ARRAY[v_program_id]
  ) OR NOT EXISTS (
    SELECT 1
    FROM public.professor_program_assignments AS assignment
    WHERE assignment.professor_id = p_professor_id
      AND assignment.program_id = v_program_id
      AND assignment.revoked_at IS NULL
  ) THEN
    RAISE EXCEPTION 'The Professor is not authorized for the course program.'
      USING ERRCODE = '42501';
  END IF;

  IF EXISTS (
    SELECT 1
    FROM public.course_offerings AS course
    WHERE course.program_id = v_program_id
      AND pg_catalog.lower(course.course_code) = pg_catalog.lower(v_course_code)
      AND course.professor_id = p_professor_id
  ) THEN
    RAISE EXCEPTION 'This Professor is already assigned to this course.'
      USING ERRCODE = '23505';
  END IF;

  LOOP
    v_section := 'OFFERING-' || v_index::text;
    EXIT WHEN NOT EXISTS (
      SELECT 1
      FROM public.course_offerings AS course
      WHERE pg_catalog.lower(course.course_code) = pg_catalog.lower(v_course_code)
        AND course.section = v_section
    );
    v_index := v_index + 1;
  END LOOP;

  INSERT INTO public.course_offerings (
    course_code, course_name, section, professor_id, program_id
  )
  VALUES (
    v_course_code, v_course_name, v_section, p_professor_id, v_program_id
  )
  RETURNING id INTO v_course_id;

  RETURN v_course_id;
END;
$function$;

ALTER FUNCTION public.add_professor_to_existing_course(uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.add_professor_to_existing_course(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.add_professor_to_existing_course(uuid, uuid)
  TO authenticated;

CREATE OR REPLACE FUNCTION public.create_student_excuse_letter_encrypted(
  p_letter_id uuid,
  p_student_id uuid,
  p_course_id uuid,
  p_recipient_professor_id uuid,
  p_student_section text,
  p_absence_start_envelope jsonb,
  p_absence_end_envelope jsonb,
  p_reason_envelope jsonb,
  p_parent_guardian_phone_envelope jsonb
)
RETURNS TABLE (id uuid, status text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_letter public.excuse_letters;
BEGIN
  IF p_letter_id IS NULL
     OR p_student_id IS NULL
     OR p_course_id IS NULL
     OR p_recipient_professor_id IS NULL
     OR p_student_section IS NULL
     OR pg_catalog.btrim(p_student_section) = ''
     OR pg_catalog.length(pg_catalog.btrim(p_student_section)) > 40
     OR NOT securitres_private.is_valid_phase1_envelope(p_absence_start_envelope)
     OR NOT securitres_private.is_valid_phase1_envelope(p_absence_end_envelope)
     OR NOT securitres_private.is_valid_phase1_envelope(p_reason_envelope)
     OR NOT securitres_private.is_valid_phase1_envelope(p_parent_guardian_phone_envelope)
     OR p_absence_start_envelope ->> 'plaintextType' IS DISTINCT FROM 'string'
     OR p_absence_end_envelope ->> 'plaintextType' IS DISTINCT FROM 'string'
     OR p_reason_envelope ->> 'plaintextType' IS DISTINCT FROM 'string'
     OR p_parent_guardian_phone_envelope ->> 'plaintextType' IS DISTINCT FROM 'string' THEN
    RAISE EXCEPTION 'Encrypted letter fields or recipient details are invalid.'
      USING ERRCODE = '22023';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.profiles AS student
    JOIN public.course_enrollments AS enrollment
      ON enrollment.student_id = student.id
    JOIN public.course_offerings AS course
      ON course.id = enrollment.course_id
    JOIN public.profiles AS professor
      ON professor.id = course.professor_id
     AND professor.role = 'professor'
    WHERE student.id = p_student_id
      AND student.role = 'student'
      AND student.program_id IS NOT NULL
      AND course.id = p_course_id
      AND course.professor_id = p_recipient_professor_id
  ) THEN
    RAISE EXCEPTION 'The student is not enrolled in a course taught by the selected Professor.'
      USING ERRCODE = '42501';
  END IF;

  INSERT INTO public.excuse_letters (
    id,
    student_id,
    course_id,
    recipient_professor_id,
    student_section,
    absence_start,
    absence_start_envelope,
    absence_end,
    absence_end_envelope,
    reason,
    reason_envelope
  )
  VALUES (
    p_letter_id,
    p_student_id,
    p_course_id,
    p_recipient_professor_id,
    pg_catalog.btrim(p_student_section),
    NULL,
    p_absence_start_envelope,
    NULL,
    p_absence_end_envelope,
    NULL,
    p_reason_envelope
  )
  RETURNING * INTO v_letter;

  INSERT INTO public.excuse_letter_contacts (
    letter_id,
    parent_guardian_phone,
    parent_guardian_phone_envelope
  )
  VALUES (
    v_letter.id,
    NULL,
    p_parent_guardian_phone_envelope
  );

  RETURN QUERY SELECT v_letter.id, v_letter.status;
END;
$function$;

ALTER FUNCTION public.create_student_excuse_letter_encrypted(
  uuid, uuid, uuid, uuid, text, jsonb, jsonb, jsonb, jsonb
) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.create_student_excuse_letter_encrypted(
  uuid, uuid, uuid, uuid, text, jsonb, jsonb, jsonb, jsonb
) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.create_student_excuse_letter_encrypted(
  uuid, uuid, uuid, uuid, text, jsonb, jsonb, jsonb, jsonb
) TO service_role;

REVOKE ALL ON FUNCTION public.create_student_excuse_letter_encrypted(
  uuid, uuid, uuid, jsonb, jsonb, jsonb, jsonb
) FROM PUBLIC, anon, authenticated, service_role;

DROP POLICY letters_select_student_dean_or_assigned_professor
  ON public.excuse_letters;
CREATE POLICY letters_select_student_dean_or_assigned_professor
  ON public.excuse_letters
  FOR SELECT TO authenticated
  USING (
    student_id = (SELECT auth.uid())
    OR securitres_private.can_dean_access_letter(id)
    OR (
      status = 'approved'
      AND recipient_professor_id = (SELECT auth.uid())
      AND (SELECT public.current_profile_role()) = 'professor'
      AND EXISTS (
        SELECT 1
        FROM public.course_offerings AS course
        WHERE course.id = public.excuse_letters.course_id
          AND course.professor_id = (SELECT auth.uid())
      )
    )
  );

DROP POLICY letter_events_select_when_letter_is_visible
  ON public.letter_status_events;
CREATE POLICY letter_events_select_when_letter_is_visible
  ON public.letter_status_events
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.excuse_letters AS letter
      WHERE letter.id = letter_id
        AND (
          letter.student_id = (SELECT auth.uid())
          OR securitres_private.can_dean_access_letter(letter.id)
          OR (
            letter.status = 'approved'
            AND letter.recipient_professor_id = (SELECT auth.uid())
            AND (SELECT public.current_profile_role()) = 'professor'
            AND EXISTS (
              SELECT 1
              FROM public.course_offerings AS course
              WHERE course.id = letter.course_id
                AND course.professor_id = (SELECT auth.uid())
            )
          )
        )
    )
  );

DROP POLICY evidence_select_when_letter_is_visible
  ON public.excuse_evidence;
CREATE POLICY evidence_select_when_letter_is_visible
  ON public.excuse_evidence
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.excuse_letters AS letter
      WHERE letter.id = letter_id
        AND (
          letter.student_id = (SELECT auth.uid())
          OR securitres_private.can_dean_access_letter(letter.id)
          OR (
            letter.status = 'approved'
            AND letter.recipient_professor_id = (SELECT auth.uid())
            AND (SELECT public.current_profile_role()) = 'professor'
            AND EXISTS (
              SELECT 1
              FROM public.course_offerings AS course
              WHERE course.id = letter.course_id
                AND course.professor_id = (SELECT auth.uid())
            )
          )
        )
    )
  );

-- IF EXISTS: production never received 20261110130000, so this restrictive policy may be absent.
DROP POLICY IF EXISTS evidence_select_authorized_role_scope
  ON public.excuse_evidence;
CREATE POLICY evidence_select_authorized_role_scope
  ON public.excuse_evidence
  AS RESTRICTIVE
  FOR SELECT TO authenticated
  USING (
    EXISTS (
      SELECT 1
      FROM public.excuse_letters AS letter
      WHERE letter.id = letter_id
        AND (
          (
            (SELECT public.current_profile_role()) = 'student'
            AND letter.student_id = (SELECT auth.uid())
          )
          OR securitres_private.can_dean_access_letter(letter.id)
          OR (
            (SELECT public.current_profile_role()) = 'professor'
            AND letter.status = 'approved'
            AND letter.recipient_professor_id = (SELECT auth.uid())
            AND EXISTS (
              SELECT 1
              FROM public.course_offerings AS course
              WHERE course.id = letter.course_id
                AND course.professor_id = (SELECT auth.uid())
            )
          )
        )
    )
  );

DROP POLICY users_download_evidence_for_visible_letters
  ON storage.objects;
CREATE POLICY users_download_evidence_for_visible_letters
  ON storage.objects
  FOR SELECT TO authenticated
  USING (
    bucket_id = 'excuse-evidence'
    AND EXISTS (
      SELECT 1
      FROM public.excuse_evidence AS evidence
      JOIN public.excuse_letters AS letter
        ON letter.id = evidence.letter_id
      WHERE evidence.storage_path = objects.name
        AND (
          letter.student_id = (SELECT auth.uid())
          OR securitres_private.can_dean_access_letter(letter.id)
          OR (
            letter.status = 'approved'
            AND letter.recipient_professor_id = (SELECT auth.uid())
            AND (SELECT public.current_profile_role()) = 'professor'
            AND EXISTS (
              SELECT 1
              FROM public.course_offerings AS course
              WHERE course.id = letter.course_id
                AND course.professor_id = (SELECT auth.uid())
            )
          )
        )
    )
  );

-- IF EXISTS: production never received 20261110130000, so this restrictive policy may be absent.
DROP POLICY IF EXISTS users_download_evidence_authorized_role_scope
  ON storage.objects;
CREATE POLICY users_download_evidence_authorized_role_scope
  ON storage.objects
  AS RESTRICTIVE
  FOR SELECT TO authenticated
  USING (
    bucket_id <> 'excuse-evidence'
    OR EXISTS (
      SELECT 1
      FROM public.excuse_evidence AS evidence
      JOIN public.excuse_letters AS letter
        ON letter.id = evidence.letter_id
      WHERE evidence.storage_path = objects.name
        AND (
          (
            (SELECT public.current_profile_role()) = 'student'
            AND letter.student_id = (SELECT auth.uid())
          )
          OR securitres_private.can_dean_access_letter(letter.id)
          OR (
            (SELECT public.current_profile_role()) = 'professor'
            AND letter.status = 'approved'
            AND letter.recipient_professor_id = (SELECT auth.uid())
            AND EXISTS (
              SELECT 1
              FROM public.course_offerings AS course
              WHERE course.id = letter.course_id
                AND course.professor_id = (SELECT auth.uid())
            )
          )
        )
    )
  );

CREATE OR REPLACE FUNCTION public.get_professor_approved_letter_student_identity(
  p_letter_id uuid
)
RETURNS TABLE (
  full_name text,
  student_number text
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF (SELECT auth.uid()) IS NULL
     OR NOT EXISTS (
       SELECT 1
       FROM public.profiles AS professor
       WHERE professor.id = (SELECT auth.uid())
         AND professor.role = 'professor'
     ) THEN
    RAISE EXCEPTION 'Only an authenticated Professor can access student identity.'
      USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
  SELECT student.full_name, student.student_number
  FROM public.excuse_letters AS letter
  JOIN public.course_offerings AS course
    ON course.id = letter.course_id
  JOIN public.profiles AS student
    ON student.id = letter.student_id
   AND student.role = 'student'
  WHERE letter.id = p_letter_id
    AND letter.status = 'approved'
    AND letter.recipient_professor_id = (SELECT auth.uid())
    AND course.professor_id = (SELECT auth.uid());
END;
$function$;

ALTER FUNCTION public.get_professor_approved_letter_student_identity(uuid)
  OWNER TO postgres;
REVOKE ALL ON FUNCTION public.get_professor_approved_letter_student_identity(uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.get_professor_approved_letter_student_identity(uuid)
  TO authenticated;

COMMENT ON POLICY letters_select_student_dean_or_assigned_professor
  ON public.excuse_letters IS
  'Students read their own letters, Deans retain program-scoped oversight, and only the explicitly selected recipient Professor reads approved letters.';

COMMENT ON POLICY evidence_select_authorized_role_scope
  ON public.excuse_evidence IS
  'Restricts evidence to the owning student, an authorized Dean, or the explicitly selected recipient Professor of an approved letter.';

COMMENT ON POLICY users_download_evidence_authorized_role_scope
  ON storage.objects IS
  'Restricts excuse-evidence downloads to the owning student, an authorized Dean, or the explicitly selected recipient Professor of an approved letter.';

NOTIFY pgrst, 'reload schema';

COMMIT;

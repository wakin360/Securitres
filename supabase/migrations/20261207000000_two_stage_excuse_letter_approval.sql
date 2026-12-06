-- Two-stage excuse-letter approval.
--
--   pending --(Dean disapproves)--> disapproved            (final, Professor never sees it)
--   pending --(Dean approves)-----> dean_approved          (intermediate, routed to the
--                                                           assigned Professor)
--   dean_approved --(Professor)---> approved | disapproved (final, notifies the Student)
--
-- Professor visibility (enforced in SQL helper, RLS, Storage policies, the student-identity
-- function and the API):
--   dean_approved                       -> visible to the recorded recipient Professor only
--   approved (Professor- or legacy-approved, final) -> visible, read-only, to the recipient
--   disapproved (by the Dean OR by the Professor)   -> visible to NO Professor, ever
-- A Professor therefore loses access to a letter the moment they disapprove it. The Student
-- and the Dean keep access to the decision, the comments and the audit history.
-- Legacy single-stage approvals keep status = 'approved' with professor_decided_by NULL.
--
-- The recipient recorded on the letter when it was submitted (recipient_professor_id,
-- immutable) is the sole authority for Professor access and for the final decision.
-- Reassigning a course offering to another Professor only affects letters submitted
-- afterwards; it never transfers, hides, or re-routes an existing letter.
--
-- PREREQUISITES (checked below; the migration aborts, changing nothing, if one is missing):
--   * 20261204000000_simplify_academic_workflows.sql applied (recipient_professor_id,
--     student_section, trigger excuse_letters_recipient_immutable).
--   * Legacy constraints excuse_letters_status_check and excuse_letters_check1 present with
--     their reviewed definitions (verified read-only against the production catalog).
--   * claim_student_decision_notification(uuid, uuid) present with its reviewed result shape
--     and no dependent database object. Its only caller is api/notify-student-decision.js,
--     which must be deployed together with this migration (the parameter is renamed).
-- DEPLOYMENT COUPLING: this migration changes Dean approval from final to intermediate and
-- renames a parameter of the claim RPC. It is NOT compatible with the API code that is
-- currently in production; apply it only together with the matching API/front-end.

BEGIN;

DO $preflight$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'excuse_letters'
      AND column_name = 'recipient_professor_id'
  ) OR NOT EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'excuse_letters'
      AND column_name = 'student_section'
  ) THEN
    RAISE EXCEPTION
      'Two-stage approval migration aborted: apply 20261204000000_simplify_academic_workflows.sql first (excuse_letters.recipient_professor_id is missing).';
  END IF;

  IF pg_catalog.to_regprocedure('securitres_private.can_dean_access_letter(uuid)') IS NULL
     OR pg_catalog.to_regprocedure('securitres_private.is_valid_phase1_envelope(jsonb)') IS NULL THEN
    RAISE EXCEPTION
      'Two-stage approval migration aborted: required securitres_private helper functions are missing.';
  END IF;
END;
$preflight$;

DO $preflight_detail$
DECLARE
  v_name text;
  v_definition text;
  v_expected jsonb := jsonb_build_object(
    'excuse_letters_status_check',
    'check(status=any(array[''pending''::text,''approved''::text,''disapproved''::text]))',
    'excuse_letters_check1',
    'check(((status=''pending''::textanddecided_atisnullanddecided_byisnull)or(status=any(array[''approved''::text,''disapproved''::text])anddecided_atisnotnullanddecided_byisnotnull)))'
  );
  v_claim oid := pg_catalog.to_regprocedure('public.claim_student_decision_notification(uuid, uuid)');
  v_status_checks text[];
BEGIN
  -- Exact legacy constraints (by name AND normalized definition).
  FOR v_name IN SELECT jsonb_object_keys(v_expected) LOOP
    SELECT pg_catalog.regexp_replace(
             pg_catalog.lower(pg_catalog.pg_get_constraintdef(c.oid)), '[[:space:]()]', '', 'g')
    INTO v_definition
    FROM pg_catalog.pg_constraint AS c
    WHERE c.conrelid = 'public.excuse_letters'::regclass AND c.conname = v_name AND c.contype = 'c';

    IF v_definition IS NULL THEN
      RAISE EXCEPTION 'Two-stage approval migration aborted: expected legacy constraint % was not found on public.excuse_letters. Inspect the live constraint names before retrying.', v_name;
    END IF;
    IF v_definition <> pg_catalog.regexp_replace(v_expected ->> v_name, '[[:space:]()]', '', 'g') THEN
      RAISE EXCEPTION 'Two-stage approval migration aborted: legacy constraint % has an unreviewed definition (%).', v_name, v_definition;
    END IF;
  END LOOP;

  -- Any OTHER status-related check constraint is unexpected: refuse instead of guessing.
  SELECT pg_catalog.array_agg(c.conname::text ORDER BY c.conname)
  INTO v_status_checks
  FROM pg_catalog.pg_constraint AS c
  WHERE c.conrelid = 'public.excuse_letters'::regclass
    AND c.contype = 'c'
    AND pg_catalog.pg_get_constraintdef(c.oid) ~* '\mstatus\M'
    AND c.conname NOT IN ('excuse_letters_status_check', 'excuse_letters_check1');
  IF v_status_checks IS NOT NULL THEN
    RAISE EXCEPTION 'Two-stage approval migration aborted: unexpected additional status check constraints exist: %.', v_status_checks;
  END IF;

  -- Recipient immutability prerequisites (added by the simplify migration).
  IF NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_trigger AS t
       WHERE t.tgrelid = 'public.excuse_letters'::regclass
         AND t.tgname = 'excuse_letters_recipient_immutable' AND t.tgenabled = 'O' AND NOT t.tgisinternal)
     OR NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_attribute AS a
       WHERE a.attrelid = 'public.excuse_letters'::regclass
         AND a.attname = 'recipient_professor_id' AND a.attnotnull AND NOT a.attisdropped)
     OR NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_constraint AS c
       WHERE c.conrelid = 'public.excuse_letters'::regclass AND c.contype = 'f'
         AND c.confrelid = 'public.profiles'::regclass
         AND c.confdeltype = 'r'
         AND pg_catalog.pg_get_constraintdef(c.oid) LIKE 'FOREIGN KEY (recipient_professor_id)%') THEN
    RAISE EXCEPTION 'Two-stage approval migration aborted: recipient_professor_id is not NOT NULL / RESTRICT-protected / guarded by excuse_letters_recipient_immutable.';
  END IF;

  -- Claim RPC: reviewed shape, no dependents, no other SQL caller.
  IF v_claim IS NULL
     OR pg_catalog.pg_get_function_result(v_claim) IS DISTINCT FROM
        'TABLE(outcome text, student_name text, recipient_email text, submitted_at timestamp with time zone, decided_at timestamp with time zone, decision text, dean_comment text, claim_token uuid)' THEN
    RAISE EXCEPTION 'Two-stage approval migration aborted: claim_student_decision_notification(uuid, uuid) is missing or has an unreviewed result shape.';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_depend AS d WHERE d.refobjid = v_claim AND d.deptype = 'n')
     OR EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
       WHERE p.oid <> v_claim AND p.prosrc LIKE '%claim_student_decision_notification%') THEN
    RAISE EXCEPTION 'Two-stage approval migration aborted: a database object depends on or calls claim_student_decision_notification(uuid, uuid).';
  END IF;

  -- No other function may change letter status behind the new transition rules.
  IF EXISTS (
       SELECT 1 FROM pg_catalog.pg_proc AS p
       JOIN pg_catalog.pg_namespace AS n ON n.oid = p.pronamespace
       WHERE n.nspname IN ('public', 'securitres_private')
         AND p.proname NOT IN ('decide_excuse_letter', 'decide_excuse_letter_encrypted', 'decide_excuse_letter_as_professor_encrypted')
         AND p.prosrc ~* 'update\s+public\.excuse_letters[^;]*\mstatus\s*=') THEN
    RAISE EXCEPTION 'Two-stage approval migration aborted: another function updates excuse_letters.status; review it against the new transition rules.';
  END IF;
END;
$preflight_detail$;

-- ---------------------------------------------------------------------------
-- Columns for the Professor's (final) decision
-- ---------------------------------------------------------------------------

ALTER TABLE public.excuse_letters
  ADD COLUMN professor_decided_at timestamptz,
  ADD COLUMN professor_decided_by uuid,
  ADD COLUMN professor_comment_envelope jsonb,
  ADD COLUMN professor_decision_event_id uuid,
  ADD COLUMN professor_decision_event_comment_envelope jsonb;

ALTER TABLE public.excuse_letters
  ADD CONSTRAINT excuse_letters_professor_decided_by_fkey
    FOREIGN KEY (professor_decided_by)
    REFERENCES public.profiles (id)
    ON DELETE RESTRICT,
  ADD CONSTRAINT excuse_letters_professor_comment_envelope_check
    CHECK (
      professor_comment_envelope IS NULL
      OR securitres_private.is_valid_phase1_envelope(professor_comment_envelope)
    ),
  ADD CONSTRAINT excuse_letters_professor_event_comment_envelope_check
    CHECK (
      professor_decision_event_comment_envelope IS NULL
      OR securitres_private.is_valid_phase1_envelope(professor_decision_event_comment_envelope)
    );

-- ---------------------------------------------------------------------------
-- Status and state-consistency constraints
-- ---------------------------------------------------------------------------

-- Targeted removal of exactly the two reviewed legacy constraints (names and definitions
-- were verified by the preflight above). Nothing else is dropped.
ALTER TABLE public.excuse_letters
  DROP CONSTRAINT excuse_letters_status_check,
  DROP CONSTRAINT excuse_letters_check1;

ALTER TABLE public.excuse_letters
  ADD CONSTRAINT excuse_letters_two_stage_status_check
    CHECK (status IN ('pending', 'dean_approved', 'approved', 'disapproved')),
  ADD CONSTRAINT excuse_letters_two_stage_state_check
    CHECK (
      (
        status = 'pending'
        AND decided_at IS NULL
        AND decided_by IS NULL
        AND professor_decided_at IS NULL
        AND professor_decided_by IS NULL
        AND professor_comment_envelope IS NULL
        AND professor_decision_event_id IS NULL
        AND professor_decision_event_comment_envelope IS NULL
      )
      OR (
        status = 'dean_approved'
        AND decided_at IS NOT NULL
        AND decided_by IS NOT NULL
        AND professor_decided_at IS NULL
        AND professor_decided_by IS NULL
        AND professor_comment_envelope IS NULL
        AND professor_decision_event_id IS NULL
        AND professor_decision_event_comment_envelope IS NULL
      )
      OR (
        status IN ('approved', 'disapproved')
        AND decided_at IS NOT NULL
        AND decided_by IS NOT NULL
        AND (
          -- Dean rejection or legacy single-stage approval: no Professor decision at all.
          (
            professor_decided_at IS NULL
            AND professor_decided_by IS NULL
            AND professor_comment_envelope IS NULL
            AND professor_decision_event_id IS NULL
            AND professor_decision_event_comment_envelope IS NULL
          )
          -- Professor final decision: made by the recorded recipient, with its audit event.
          OR (
            professor_decided_at IS NOT NULL
            AND professor_decided_by IS NOT NULL
            AND professor_decided_by = recipient_professor_id
            AND professor_decision_event_id IS NOT NULL
            AND (professor_comment_envelope IS NULL)
              = (professor_decision_event_comment_envelope IS NULL)
          )
        )
      )
    );

DROP INDEX IF EXISTS public.excuse_letters_recipient_professor_approved_idx;
CREATE INDEX excuse_letters_recipient_professor_queue_idx
  ON public.excuse_letters (recipient_professor_id, status, decided_at DESC, id)
  WHERE status IN ('dean_approved', 'approved');

-- ---------------------------------------------------------------------------
-- Legal transitions and immutable decision fields
-- ---------------------------------------------------------------------------

CREATE FUNCTION public.enforce_excuse_letter_status_transition()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  -- The recipient (the Professor recorded at submission), the student's section and the
  -- letter's owner/course can never change, on ANY update, whoever issues it. This is
  -- enforced here in addition to excuse_letters_recipient_immutable (which only fires when
  -- the column is named in SET).
  IF NEW.recipient_professor_id IS DISTINCT FROM OLD.recipient_professor_id
     OR NEW.student_section IS DISTINCT FROM OLD.student_section THEN
    RAISE EXCEPTION 'The letter recipient and student section cannot be changed.'
      USING ERRCODE = '42501';
  END IF;
  IF NEW.student_id IS DISTINCT FROM OLD.student_id
     OR NEW.course_id IS DISTINCT FROM OLD.course_id THEN
    RAISE EXCEPTION 'The letter owner and course cannot be changed.'
      USING ERRCODE = '42501';
  END IF;

  IF OLD.status IS DISTINCT FROM NEW.status THEN
    IF NOT (
      (OLD.status = 'pending' AND NEW.status IN ('dean_approved', 'disapproved'))
      OR (OLD.status = 'dean_approved' AND NEW.status IN ('approved', 'disapproved'))
    ) THEN
      -- Includes every move out of a final status: 'approved' (including legacy
      -- single-stage approvals) and 'disapproved' are terminal.
      RAISE EXCEPTION 'This excuse-letter status change is not allowed.'
        USING ERRCODE = '23514';
    END IF;

    IF OLD.status = 'pending' THEN
      IF NEW.professor_decided_by IS NOT NULL
         OR NEW.professor_decided_at IS NOT NULL
         OR NEW.professor_comment_envelope IS NOT NULL
         OR NEW.professor_decision_event_id IS NOT NULL
         OR NEW.professor_decision_event_comment_envelope IS NOT NULL THEN
        RAISE EXCEPTION 'A Professor decision cannot be recorded before Dean approval.'
          USING ERRCODE = '23514';
      END IF;

      -- First-stage decisions must be attributed to a Dean account and carry an audit event.
      IF NEW.decided_by IS NULL
         OR NEW.decision_event_id IS NULL
         OR NOT EXISTS (
           SELECT 1 FROM public.profiles AS dean
           WHERE dean.id = NEW.decided_by AND dean.role = 'dean'
         ) THEN
        RAISE EXCEPTION 'Only a Dean can record the first-stage decision.'
          USING ERRCODE = '42501';
      END IF;

      -- Routing to a Professor requires the recorded recipient to still be a Professor.
      IF NEW.status = 'dean_approved' AND NOT EXISTS (
        SELECT 1 FROM public.profiles AS professor
        WHERE professor.id = OLD.recipient_professor_id AND professor.role = 'professor'
      ) THEN
        RAISE EXCEPTION 'The recorded Professor for this letter is unavailable.'
          USING ERRCODE = 'P0001';
      END IF;
    ELSE
      -- dean_approved -> approved | disapproved. Only the recorded recipient may finalize,
      -- and the whole first-stage (Dean) record must be byte-for-byte untouched.
      IF NEW.professor_decided_by IS NULL
         OR NEW.professor_decided_by IS DISTINCT FROM OLD.recipient_professor_id
         OR NEW.professor_decided_at IS NULL
         OR NEW.professor_decision_event_id IS NULL
         OR NOT EXISTS (
           SELECT 1 FROM public.profiles AS professor
           WHERE professor.id = NEW.professor_decided_by AND professor.role = 'professor'
         ) THEN
        RAISE EXCEPTION 'Only the recorded recipient Professor can make the final decision.'
          USING ERRCODE = '42501';
      END IF;

      IF NEW.decided_by IS DISTINCT FROM OLD.decided_by
         OR NEW.decided_at IS DISTINCT FROM OLD.decided_at
         OR NEW.decision_event_id IS DISTINCT FROM OLD.decision_event_id
         OR NEW.dean_comment IS DISTINCT FROM OLD.dean_comment
         OR NEW.dean_comment_envelope IS DISTINCT FROM OLD.dean_comment_envelope
         OR NEW.decision_event_comment_envelope IS DISTINCT FROM OLD.decision_event_comment_envelope THEN
        RAISE EXCEPTION 'The Dean decision and comment cannot be changed by the final decision.'
          USING ERRCODE = '42501';
      END IF;

      IF (NEW.professor_comment_envelope IS NULL)
         IS DISTINCT FROM (NEW.professor_decision_event_comment_envelope IS NULL) THEN
        RAISE EXCEPTION 'The Professor comment and its audit comment must be recorded together.'
          USING ERRCODE = '23514';
      END IF;
    END IF;
  ELSIF OLD.status <> 'pending' THEN
    -- Same-status update of a letter whose first (or final) decision is recorded. Actors,
    -- timestamps and event links are frozen. A comment can be neither added nor removed:
    -- an envelope may only (a) be re-wrapped (non-null -> non-null, key rotation) or
    -- (b) be created from a legacy plaintext Dean comment that is being encrypted.
    IF NEW.decided_by IS DISTINCT FROM OLD.decided_by
       OR NEW.decided_at IS DISTINCT FROM OLD.decided_at
       OR NEW.decision_event_id IS DISTINCT FROM OLD.decision_event_id
       OR NEW.professor_decided_by IS DISTINCT FROM OLD.professor_decided_by
       OR NEW.professor_decided_at IS DISTINCT FROM OLD.professor_decided_at
       OR NEW.professor_decision_event_id IS DISTINCT FROM OLD.professor_decision_event_id THEN
      RAISE EXCEPTION 'A recorded decision cannot be changed.'
        USING ERRCODE = '42501';
    END IF;

    IF (OLD.professor_comment_envelope IS NULL) IS DISTINCT FROM (NEW.professor_comment_envelope IS NULL)
       OR (OLD.professor_decision_event_comment_envelope IS NULL)
          IS DISTINCT FROM (NEW.professor_decision_event_comment_envelope IS NULL) THEN
      RAISE EXCEPTION 'A recorded Professor comment cannot be added, removed, or replaced.'
        USING ERRCODE = '42501';
    END IF;

    IF (OLD.dean_comment_envelope IS NOT NULL AND NEW.dean_comment_envelope IS NULL)
       OR (OLD.decision_event_comment_envelope IS NOT NULL AND NEW.decision_event_comment_envelope IS NULL)
       OR (OLD.dean_comment_envelope IS NULL AND NEW.dean_comment_envelope IS NOT NULL
           AND OLD.dean_comment IS NULL)
       OR (OLD.decision_event_comment_envelope IS NULL AND NEW.decision_event_comment_envelope IS NOT NULL
           AND OLD.dean_comment IS NULL)
       OR (NEW.dean_comment IS NOT NULL AND NEW.dean_comment IS DISTINCT FROM OLD.dean_comment)
       OR (OLD.dean_comment IS NOT NULL AND NEW.dean_comment IS NULL
           AND NEW.dean_comment_envelope IS NULL) THEN
      RAISE EXCEPTION 'A recorded Dean comment cannot be added, removed, or replaced.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  RETURN NEW;
END;
$function$;

ALTER FUNCTION public.enforce_excuse_letter_status_transition() OWNER TO postgres;
REVOKE ALL ON FUNCTION public.enforce_excuse_letter_status_transition()
  FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER excuse_letters_enforce_status_transition
  BEFORE UPDATE ON public.excuse_letters
  FOR EACH ROW
  EXECUTE FUNCTION public.enforce_excuse_letter_status_transition();

-- ---------------------------------------------------------------------------
-- Audit history: attribute each transition to the correct actor and event
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.record_letter_status_change()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_professor_stage boolean :=
    OLD.status = 'dean_approved' AND NEW.status IN ('approved', 'disapproved');
  v_event_id uuid := coalesce(
    CASE WHEN v_professor_stage THEN NEW.professor_decision_event_id
         ELSE NEW.decision_event_id END,
    pg_catalog.gen_random_uuid()
  );
  v_actor_id uuid := coalesce(
    (SELECT auth.uid()),
    CASE WHEN v_professor_stage THEN NEW.professor_decided_by
         ELSE NEW.decided_by END
  );
BEGIN
  IF OLD.status IS DISTINCT FROM NEW.status THEN
    IF v_actor_id IS NULL THEN
      RAISE EXCEPTION 'A status transition requires an authenticated actor.'
        USING ERRCODE = '42501';
    END IF;

    INSERT INTO public.letter_status_events (
      id,
      letter_id,
      actor_id,
      old_status,
      new_status,
      comment,
      comment_envelope
    )
    VALUES (
      v_event_id,
      NEW.id,
      v_actor_id,
      OLD.status,
      NEW.status,
      CASE
        WHEN v_professor_stage THEN NULL
        WHEN NEW.decision_event_comment_envelope IS NULL THEN NEW.dean_comment
        ELSE NULL
      END,
      CASE
        WHEN v_professor_stage THEN NEW.professor_decision_event_comment_envelope
        ELSE NEW.decision_event_comment_envelope
      END
    );
  END IF;
  RETURN NEW;
END;
$function$;

ALTER FUNCTION public.record_letter_status_change() OWNER TO postgres;

-- ---------------------------------------------------------------------------
-- Which letters a Professor may see (assigned recipient only, never Dean rejections)
-- ---------------------------------------------------------------------------

-- 'disapproved' is deliberately absent: a Dean rejection never reaches a Professor, and a
-- Professor who disapproves loses access to the letter at that moment.
CREATE FUNCTION securitres_private.professor_may_view_letter(p_status text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = ''
AS $function$
  SELECT p_status IN ('dean_approved', 'approved');
$function$;

ALTER FUNCTION securitres_private.professor_may_view_letter(text)
  OWNER TO postgres;
REVOKE ALL ON FUNCTION securitres_private.professor_may_view_letter(text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION securitres_private.professor_may_view_letter(text)
  TO authenticated;

-- Single definition of "this signed-in Professor may read this letter". SECURITY DEFINER so
-- that policies on OTHER tables (events, evidence, Storage) can evaluate it: `authenticated`
-- has only column-level SELECT on excuse_letters and not on recipient_professor_id, so an
-- inline sub-select of that column inside those policies fails with "permission denied"
-- (observed on the unmodified 20261204000000 policies). Same pattern as can_dean_access_letter.
CREATE FUNCTION securitres_private.can_professor_access_letter(p_letter_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  SELECT EXISTS (
    SELECT 1
    FROM public.excuse_letters AS letter
    JOIN public.profiles AS professor
      ON professor.id = (SELECT auth.uid())
     AND professor.role = 'professor'
    WHERE letter.id = p_letter_id
      AND letter.recipient_professor_id = professor.id
      AND securitres_private.professor_may_view_letter(letter.status)
  );
$function$;

ALTER FUNCTION securitres_private.can_professor_access_letter(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION securitres_private.can_professor_access_letter(uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION securitres_private.can_professor_access_letter(uuid)
  TO authenticated;

DROP POLICY letters_select_student_dean_or_assigned_professor
  ON public.excuse_letters;
CREATE POLICY letters_select_student_dean_or_assigned_professor
  ON public.excuse_letters
  FOR SELECT TO authenticated
  USING (
    student_id = (SELECT auth.uid())
    OR securitres_private.can_dean_access_letter(id)
    OR (
      securitres_private.professor_may_view_letter(status)
      AND recipient_professor_id = (SELECT auth.uid())
      AND (SELECT public.current_profile_role()) = 'professor'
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
          OR securitres_private.can_professor_access_letter(letter.id)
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
          OR securitres_private.can_professor_access_letter(letter.id)
        )
    )
  );

DROP POLICY evidence_select_authorized_role_scope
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
          OR securitres_private.can_professor_access_letter(letter.id)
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
          OR securitres_private.can_professor_access_letter(letter.id)
        )
    )
  );

DROP POLICY users_download_evidence_authorized_role_scope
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
          OR securitres_private.can_professor_access_letter(letter.id)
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
  JOIN public.profiles AS student
    ON student.id = letter.student_id
   AND student.role = 'student'
  WHERE letter.id = p_letter_id
    AND securitres_private.professor_may_view_letter(letter.status)
    AND letter.recipient_professor_id = (SELECT auth.uid());
END;
$function$;

-- Legacy single-stage plaintext decision function. Nothing in the application calls it. In
-- the reviewed production catalog it is EXECUTE-able by `authenticated`; with the transition
-- trigger above it can no longer record a legal decision (it never supplies an audit event
-- id), so it would only ever fail. Remove the direct client grant explicitly; the function
-- itself is left in place and untouched.
REVOKE ALL ON FUNCTION public.decide_excuse_letter(uuid, text, text)
  FROM PUBLIC, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Stage 1: Dean decision. Approval is intermediate; disapproval is final.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION public.decide_excuse_letter_encrypted(
  p_dean_id uuid,
  p_letter_id uuid,
  p_decision text,
  p_event_id uuid,
  p_dean_comment_envelope jsonb,
  p_event_comment_envelope jsonb
)
RETURNS TABLE (id uuid, status text, decided_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_student_program_id uuid;
  v_assignment_id uuid;
  v_new_status text;
  v_updated public.excuse_letters;
BEGIN
  IF p_dean_id IS NULL
     OR p_letter_id IS NULL
     OR p_event_id IS NULL
     OR p_decision IS NULL
     OR p_decision NOT IN ('approved', 'disapproved')
     OR (p_dean_comment_envelope IS NULL) IS DISTINCT FROM (p_event_comment_envelope IS NULL)
     OR (p_dean_comment_envelope IS NOT NULL
       AND (NOT securitres_private.is_valid_phase1_envelope(p_dean_comment_envelope)
         OR p_dean_comment_envelope ->> 'plaintextType' IS DISTINCT FROM 'string'))
     OR (p_event_comment_envelope IS NOT NULL
       AND (NOT securitres_private.is_valid_phase1_envelope(p_event_comment_envelope)
         OR p_event_comment_envelope ->> 'plaintextType' IS DISTINCT FROM 'string')) THEN
    RAISE EXCEPTION 'The encrypted decision is invalid.'
      USING ERRCODE = '22023';
  END IF;

  PERFORM 1
  FROM public.profiles AS dean
  WHERE dean.id = p_dean_id
    AND dean.role = 'dean'
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Only a Dean can decide excuse letters.'
      USING ERRCODE = '42501';
  END IF;

  SELECT student.program_id
  INTO v_student_program_id
  FROM public.excuse_letters AS letter
  JOIN public.profiles AS student
    ON student.id = letter.student_id
   AND student.role = 'student'
  WHERE letter.id = p_letter_id
  FOR UPDATE OF letter
  FOR SHARE OF student;

  IF v_student_program_id IS NULL THEN
    RAISE EXCEPTION 'This letter is not available to your Dean account.'
      USING ERRCODE = '42501';
  END IF;

  SELECT assignment.id
  INTO v_assignment_id
  FROM public.dean_program_assignments AS assignment
  JOIN public.academic_programs AS program
    ON program.id = assignment.program_id
   AND program.is_active IS TRUE
  WHERE assignment.dean_id = p_dean_id
    AND assignment.program_id = v_student_program_id
    AND assignment.revoked_at IS NULL
  FOR SHARE OF assignment, program;

  IF v_assignment_id IS NULL THEN
    RAISE EXCEPTION 'This letter is not available to your Dean account.'
      USING ERRCODE = '42501';
  END IF;

  -- A Dean approval routes the letter to the Professor recorded as its recipient at
  -- submission, even if the course offering has since been reassigned. Only refuse if
  -- that recorded recipient is no longer a Professor account.
  IF p_decision = 'approved' AND NOT EXISTS (
    SELECT 1
    FROM public.excuse_letters AS letter
    JOIN public.profiles AS professor
      ON professor.id = letter.recipient_professor_id
     AND professor.role = 'professor'
    WHERE letter.id = p_letter_id
      AND letter.status = 'pending'
  ) THEN
    RAISE EXCEPTION 'The recorded Professor for this letter is unavailable.'
      USING ERRCODE = 'P0001';
  END IF;

  v_new_status := CASE
    WHEN p_decision = 'approved' THEN 'dean_approved'
    ELSE 'disapproved'
  END;

  UPDATE public.excuse_letters AS letter
  SET status = v_new_status,
      dean_comment = NULL,
      dean_comment_envelope = p_dean_comment_envelope,
      decided_at = pg_catalog.statement_timestamp(),
      decided_by = p_dean_id,
      decision_event_id = p_event_id,
      decision_event_comment_envelope = p_event_comment_envelope
  WHERE letter.id = p_letter_id
    AND letter.status = 'pending'
  RETURNING * INTO v_updated;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Letter was not found or is no longer pending.'
      USING ERRCODE = 'P0001';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.letter_status_events AS event
    WHERE event.id = p_event_id
      AND event.letter_id = p_letter_id
      AND event.actor_id = p_dean_id
      AND event.old_status = 'pending'
      AND event.new_status = v_new_status
  ) THEN
    RAISE EXCEPTION 'The decision history could not be recorded.'
      USING ERRCODE = 'P0001';
  END IF;

  RETURN QUERY SELECT v_updated.id, v_updated.status, v_updated.decided_at;
END;
$function$;

ALTER FUNCTION public.decide_excuse_letter_encrypted(
  uuid, uuid, text, uuid, jsonb, jsonb
) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.decide_excuse_letter_encrypted(
  uuid, uuid, text, uuid, jsonb, jsonb
) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.decide_excuse_letter_encrypted(
  uuid, uuid, text, uuid, jsonb, jsonb
) TO service_role;

-- ---------------------------------------------------------------------------
-- Stage 2: the assigned Professor's final decision
-- ---------------------------------------------------------------------------

CREATE FUNCTION public.decide_excuse_letter_as_professor_encrypted(
  p_professor_id uuid,
  p_letter_id uuid,
  p_decision text,
  p_event_id uuid,
  p_professor_comment_envelope jsonb,
  p_event_comment_envelope jsonb
)
RETURNS TABLE (id uuid, status text, decided_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_recipient_professor_id uuid;
  v_updated public.excuse_letters;
BEGIN
  IF p_professor_id IS NULL
     OR p_letter_id IS NULL
     OR p_event_id IS NULL
     OR p_decision IS NULL
     OR p_decision NOT IN ('approved', 'disapproved')
     OR (p_professor_comment_envelope IS NULL) IS DISTINCT FROM (p_event_comment_envelope IS NULL)
     OR (p_professor_comment_envelope IS NOT NULL
       AND (NOT securitres_private.is_valid_phase1_envelope(p_professor_comment_envelope)
         OR p_professor_comment_envelope ->> 'plaintextType' IS DISTINCT FROM 'string'))
     OR (p_event_comment_envelope IS NOT NULL
       AND (NOT securitres_private.is_valid_phase1_envelope(p_event_comment_envelope)
         OR p_event_comment_envelope ->> 'plaintextType' IS DISTINCT FROM 'string')) THEN
    RAISE EXCEPTION 'The encrypted decision is invalid.'
      USING ERRCODE = '22023';
  END IF;

  PERFORM 1
  FROM public.profiles AS professor
  WHERE professor.id = p_professor_id
    AND professor.role = 'professor'
  FOR SHARE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Only a Professor can make the final decision.'
      USING ERRCODE = '42501';
  END IF;

  -- The recorded recipient is the only authority; the offering's current Professor is
  -- deliberately not consulted so a later course reassignment cannot transfer the letter.
  SELECT letter.recipient_professor_id
  INTO v_recipient_professor_id
  FROM public.excuse_letters AS letter
  WHERE letter.id = p_letter_id
  FOR UPDATE OF letter;

  IF NOT FOUND
     OR v_recipient_professor_id IS DISTINCT FROM p_professor_id THEN
    RAISE EXCEPTION 'This letter is not available to your Professor account.'
      USING ERRCODE = '42501';
  END IF;

  UPDATE public.excuse_letters AS letter
  SET status = p_decision,
      professor_decided_at = pg_catalog.statement_timestamp(),
      professor_decided_by = p_professor_id,
      professor_comment_envelope = p_professor_comment_envelope,
      professor_decision_event_id = p_event_id,
      professor_decision_event_comment_envelope = p_event_comment_envelope
  WHERE letter.id = p_letter_id
    AND letter.status = 'dean_approved'
    AND letter.recipient_professor_id = p_professor_id
  RETURNING * INTO v_updated;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Letter was not found or is no longer awaiting Professor review.'
      USING ERRCODE = 'P0001';
  END IF;

  IF NOT EXISTS (
    SELECT 1
    FROM public.letter_status_events AS event
    WHERE event.id = p_event_id
      AND event.letter_id = p_letter_id
      AND event.actor_id = p_professor_id
      AND event.old_status = 'dean_approved'
      AND event.new_status = p_decision
  ) THEN
    RAISE EXCEPTION 'The decision history could not be recorded.'
      USING ERRCODE = 'P0001';
  END IF;

  RETURN QUERY SELECT v_updated.id, v_updated.status, v_updated.professor_decided_at;
END;
$function$;

ALTER FUNCTION public.decide_excuse_letter_as_professor_encrypted(
  uuid, uuid, text, uuid, jsonb, jsonb
) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.decide_excuse_letter_as_professor_encrypted(
  uuid, uuid, text, uuid, jsonb, jsonb
) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.decide_excuse_letter_as_professor_encrypted(
  uuid, uuid, text, uuid, jsonb, jsonb
) TO service_role;

-- ---------------------------------------------------------------------------
-- Student notification: only the final reviewer may claim it, only for final
-- decisions. Idempotency (letter_id, notification_type) and retry timing are
-- unchanged. A Dean approval (dean_approved) never reaches the Student.
-- ---------------------------------------------------------------------------

DROP FUNCTION public.claim_student_decision_notification(uuid, uuid);

CREATE FUNCTION public.claim_student_decision_notification(
  p_letter_id uuid,
  p_actor_id uuid
)
RETURNS TABLE (
  outcome text,
  student_name text,
  recipient_email text,
  submitted_at timestamptz,
  decided_at timestamptz,
  decision text,
  dean_comment text,
  claim_token uuid,
  reviewer_role text
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_student_id uuid;
  v_program_id uuid;
  v_status text;
  v_student_name text;
  v_email text;
  v_email_confirmed boolean;
  v_submitted_at timestamptz;
  v_decided_at timestamptz;
  v_dean_comment text;
  v_dean_decided_by uuid;
  v_professor_decided_by uuid;
  v_recipient_professor_id uuid;
  v_reviewer_role text;
  v_claim_token uuid;
  v_existing_status text;
  v_notification_error_code text;
  v_last_attempt_at timestamptz;
  v_notification_recorded boolean;
  v_now timestamptz := pg_catalog.statement_timestamp();
BEGIN
  IF p_actor_id IS NULL OR NOT EXISTS (
    SELECT 1
    FROM public.profiles AS actor
    WHERE actor.id = p_actor_id
      AND actor.role IN ('dean', 'professor')
  ) THEN
    RAISE EXCEPTION 'Only the reviewer who made the final decision can request a decision notification.'
      USING ERRCODE = '42501';
  END IF;

  SELECT
    letter.student_id,
    student.program_id,
    letter.status,
    student.full_name,
    NULLIF(pg_catalog.btrim(auth_user.email), ''),
    auth_user.email_confirmed_at IS NOT NULL,
    letter.submitted_at,
    coalesce(letter.professor_decided_at, letter.decided_at),
    letter.dean_comment,
    letter.decided_by,
    letter.professor_decided_by,
    letter.recipient_professor_id
  INTO
    v_student_id,
    v_program_id,
    v_status,
    v_student_name,
    v_email,
    v_email_confirmed,
    v_submitted_at,
    v_decided_at,
    v_dean_comment,
    v_dean_decided_by,
    v_professor_decided_by,
    v_recipient_professor_id
  FROM public.excuse_letters AS letter
  JOIN public.profiles AS student
    ON student.id = letter.student_id
   AND student.role = 'student'
  JOIN auth.users AS auth_user
    ON auth_user.id = student.id
  WHERE letter.id = p_letter_id
    AND letter.status IN ('approved', 'disapproved');

  IF NOT FOUND THEN
    RAISE EXCEPTION 'The final decision was not found.'
      USING ERRCODE = '42501';
  END IF;

  v_reviewer_role := CASE
    WHEN v_professor_decided_by IS NOT NULL THEN 'professor'
    ELSE 'dean'
  END;

  IF v_reviewer_role = 'professor' THEN
    IF v_professor_decided_by IS DISTINCT FROM p_actor_id
       OR v_recipient_professor_id IS DISTINCT FROM p_actor_id
       OR NOT EXISTS (
         SELECT 1
         FROM public.profiles AS professor
         WHERE professor.id = p_actor_id
           AND professor.role = 'professor'
       ) THEN
      RAISE EXCEPTION 'The decision was not made by this Professor.'
        USING ERRCODE = '42501';
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM public.letter_status_events AS event
      WHERE event.letter_id = p_letter_id
        AND event.actor_id = p_actor_id
        AND event.old_status = 'dean_approved'
        AND event.new_status = v_status
    ) THEN
      RAISE EXCEPTION 'The letter decision could not be verified.'
        USING ERRCODE = '42501';
    END IF;
  ELSE
    IF v_dean_decided_by IS DISTINCT FROM p_actor_id
       OR NOT EXISTS (
         SELECT 1
         FROM public.profiles AS dean
         WHERE dean.id = p_actor_id
           AND dean.role = 'dean'
       ) THEN
      RAISE EXCEPTION 'The decision was not made by this Dean.'
        USING ERRCODE = '42501';
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM public.academic_programs AS program
      JOIN public.dean_program_assignments AS assignment
        ON assignment.program_id = program.id
       AND assignment.dean_id = p_actor_id
       AND assignment.revoked_at IS NULL
      WHERE program.id = v_program_id
        AND program.is_active IS TRUE
    ) THEN
      RAISE EXCEPTION 'This Dean is not currently assigned to the letter program.'
        USING ERRCODE = '42501';
    END IF;

    IF NOT EXISTS (
      SELECT 1
      FROM public.letter_status_events AS event
      WHERE event.letter_id = p_letter_id
        AND event.actor_id = p_actor_id
        AND event.old_status = 'pending'
        AND event.new_status = v_status
    ) THEN
      RAISE EXCEPTION 'The letter decision could not be verified.'
        USING ERRCODE = '42501';
    END IF;
  END IF;

  SELECT notification.status, notification.last_attempt_at
  INTO v_existing_status, v_last_attempt_at
  FROM public.student_decision_notifications AS notification
  WHERE notification.letter_id = p_letter_id
    AND notification.notification_type = v_status;

  IF v_existing_status = 'sent' THEN
    RETURN QUERY SELECT
      'already_sent'::text,
      v_student_name,
      v_email,
      v_submitted_at,
      v_decided_at,
      v_status,
      v_dean_comment,
      NULL::uuid,
      v_reviewer_role;
    RETURN;
  END IF;

  IF v_existing_status = 'sending'
     AND v_last_attempt_at > v_now - INTERVAL '15 minutes' THEN
    RETURN QUERY SELECT
      'in_progress'::text,
      v_student_name,
      v_email,
      v_submitted_at,
      v_decided_at,
      v_status,
      v_dean_comment,
      NULL::uuid,
      v_reviewer_role;
    RETURN;
  END IF;

  IF v_email IS NULL OR NOT v_email_confirmed THEN
    v_notification_error_code := CASE
      WHEN v_email IS NULL THEN 'MISSING_EMAIL'
      ELSE 'UNCONFIRMED_EMAIL'
    END;

    INSERT INTO public.student_decision_notifications AS existing (
      letter_id,
      student_id,
      notification_type,
      status,
      attempt_count,
      claim_token,
      last_attempt_at,
      sent_at,
      error_code
    )
    VALUES (
      p_letter_id,
      v_student_id,
      v_status,
      'failed',
      1,
      NULL,
      v_now,
      NULL,
      v_notification_error_code
    )
    ON CONFLICT (letter_id, notification_type) DO UPDATE
    SET student_id = EXCLUDED.student_id,
        status = 'failed',
        claim_token = NULL,
        last_attempt_at = v_now,
        sent_at = NULL,
        error_code = EXCLUDED.error_code
    WHERE existing.status = 'failed'
      OR (
        existing.status = 'sending'
        AND existing.last_attempt_at <= v_now - INTERVAL '15 minutes'
      )
    RETURNING existing.status INTO v_existing_status;

    v_notification_recorded := FOUND;
    IF NOT v_notification_recorded THEN
      SELECT notification.status
      INTO v_existing_status
      FROM public.student_decision_notifications AS notification
      WHERE notification.letter_id = p_letter_id
        AND notification.notification_type = v_status;
    END IF;

    RETURN QUERY SELECT
      CASE
        WHEN v_existing_status = 'sent' THEN 'already_sent'
        WHEN v_existing_status = 'sending' THEN 'in_progress'
        WHEN v_email IS NULL THEN 'missing_email'
        ELSE 'unconfirmed_email'
      END,
      v_student_name,
      NULL::text,
      v_submitted_at,
      v_decided_at,
      v_status,
      v_dean_comment,
      NULL::uuid,
      v_reviewer_role;
    RETURN;
  END IF;

  INSERT INTO public.student_decision_notifications AS existing (
    letter_id,
    student_id,
    notification_type,
    status,
    attempt_count,
    claim_token,
    last_attempt_at,
    sent_at,
    error_code
  )
  VALUES (
    p_letter_id,
    v_student_id,
    v_status,
    'sending',
    1,
    pg_catalog.gen_random_uuid(),
    v_now,
    NULL,
    NULL
  )
  ON CONFLICT (letter_id, notification_type) DO UPDATE
  SET student_id = EXCLUDED.student_id,
      status = 'sending',
      attempt_count = existing.attempt_count + 1,
      claim_token = EXCLUDED.claim_token,
      last_attempt_at = v_now,
      sent_at = NULL,
      error_code = NULL
  WHERE (
      existing.status = 'failed'
      AND existing.last_attempt_at <= v_now - INTERVAL '5 minutes'
    )
    OR (
      existing.status = 'sending'
      AND existing.last_attempt_at <= v_now - INTERVAL '15 minutes'
    )
  RETURNING existing.claim_token INTO v_claim_token;

  IF v_claim_token IS NOT NULL THEN
    RETURN QUERY SELECT
      'claimed'::text,
      v_student_name,
      v_email,
      v_submitted_at,
      v_decided_at,
      v_status,
      v_dean_comment,
      v_claim_token,
      v_reviewer_role;
    RETURN;
  END IF;

  SELECT notification.status, notification.last_attempt_at
  INTO v_existing_status, v_last_attempt_at
  FROM public.student_decision_notifications AS notification
  WHERE notification.letter_id = p_letter_id
    AND notification.notification_type = v_status;

  RETURN QUERY SELECT
    CASE
      WHEN v_existing_status = 'sent' THEN 'already_sent'
      WHEN v_existing_status = 'sending' THEN 'in_progress'
      ELSE 'retry_wait'
    END,
    v_student_name,
    v_email,
    v_submitted_at,
    v_decided_at,
    v_status,
    v_dean_comment,
    NULL::uuid,
    v_reviewer_role;
END;
$function$;

ALTER FUNCTION public.claim_student_decision_notification(uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.claim_student_decision_notification(uuid, uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.claim_student_decision_notification(uuid, uuid)
  TO service_role;

-- A Dean may read the delivery state of notifications for final decisions they made.
-- Professors get NO direct table access: after a disapproval they may not read the letter,
-- so their delivery state is served by the API's narrow professor-notifications endpoint
-- (service role, own final decisions only, no letter content).
DROP POLICY student_decision_notifications_select_own_dean_decisions
  ON public.student_decision_notifications;
CREATE FUNCTION securitres_private.can_dean_read_decision_notification(p_letter_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $function$
  -- `authenticated` has no column grant on professor_decided_by, so the policy cannot
  -- reference it inline; this definer helper does.
  SELECT EXISTS (
    SELECT 1
    FROM public.excuse_letters AS letter
    WHERE letter.id = p_letter_id
      AND letter.status IN ('approved', 'disapproved')
      AND letter.professor_decided_by IS NULL
      AND letter.decided_by = (SELECT auth.uid())
      AND securitres_private.can_dean_access_letter(letter.id)
  );
$function$;

ALTER FUNCTION securitres_private.can_dean_read_decision_notification(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION securitres_private.can_dean_read_decision_notification(uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION securitres_private.can_dean_read_decision_notification(uuid)
  TO authenticated;

CREATE POLICY student_decision_notifications_select_own_final_decisions
  ON public.student_decision_notifications
  FOR SELECT TO authenticated
  USING (securitres_private.can_dean_read_decision_notification(letter_id));

COMMENT ON COLUMN public.excuse_letters.professor_decided_by IS
  'The assigned Professor who made the final decision on a Dean-approved letter. NULL for Dean rejections and legacy single-stage approvals.';
COMMENT ON FUNCTION public.decide_excuse_letter_as_professor_encrypted(uuid, uuid, text, uuid, jsonb, jsonb) IS
  'Final decision by the Professor assigned to the letter. Only valid while status = dean_approved.';

NOTIFY pgrst, 'reload schema';

COMMIT;

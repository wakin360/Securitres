-- Multi-course excuse-letter submissions.
--
-- One submission creates ONE ordinary excuse letter per course. Each letter keeps exactly one
-- course and one recorded recipient Professor, so every existing rule (recipient immutability,
-- RLS and Storage policies, the two-stage transition trigger, Professor access loss after a
-- disapproval, notifications) applies to each course unchanged. The submission only groups them:
--   * all letters are created in one transaction, each through the existing
--     create_student_excuse_letter_encrypted (same enrollment, program and Professor checks);
--   * the Dean decides the submission once: the decision is recorded on every pending letter of
--     the submission in one transaction, each with its own audit event, through the existing
--     decide_excuse_letter_encrypted (same Dean program authorization);
--   * after Dean approval each Professor decides their own letter independently.
--
-- DATA: adds one empty table and one nullable column. Existing letters are untouched
-- (submission_id stays NULL: they are single-course letters, exactly as before).

BEGIN;

DO $preflight$
BEGIN
  IF pg_catalog.to_regprocedure('public.create_student_excuse_letter_encrypted(uuid,uuid,uuid,uuid,text,jsonb,jsonb,jsonb,jsonb)') IS NULL
     OR pg_catalog.to_regprocedure('public.decide_excuse_letter_encrypted(uuid,uuid,text,uuid,jsonb,jsonb)') IS NULL
     OR NOT EXISTS (
       SELECT 1 FROM pg_catalog.pg_constraint
       WHERE conrelid = 'public.excuse_letters'::regclass
         AND conname = 'excuse_letters_two_stage_state_check') THEN
    RAISE EXCEPTION 'Multi-course submission migration aborted: apply the two-stage approval migration first.';
  END IF;
  IF pg_catalog.to_regclass('public.excuse_submissions') IS NOT NULL
     OR EXISTS (
       SELECT 1 FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'excuse_letters' AND column_name = 'submission_id') THEN
    RAISE EXCEPTION 'Multi-course submission migration aborted: excuse_submissions or excuse_letters.submission_id already exists; review it first.';
  END IF;
END;
$preflight$;

CREATE TABLE public.excuse_submissions (
  id uuid PRIMARY KEY,
  student_id uuid NOT NULL REFERENCES public.profiles (id) ON DELETE RESTRICT,
  course_count integer NOT NULL,
  sealed boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT pg_catalog.statement_timestamp(),
  CONSTRAINT excuse_submissions_course_count_check CHECK (course_count BETWEEN 2 AND 8)
);

CREATE INDEX excuse_submissions_student_idx ON public.excuse_submissions (student_id, created_at DESC);

ALTER TABLE public.excuse_submissions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.excuse_submissions FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT ON public.excuse_submissions TO service_role;

COMMENT ON TABLE public.excuse_submissions IS
  'Groups the per-course excuse letters of one multi-course submission. Written only by create_student_excuse_submission_encrypted.';

-- A submission is sealed in the same transaction that creates it; after that it never changes
-- and is never deleted.
CREATE FUNCTION securitres_private.protect_excuse_submission()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $function$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Excuse submissions cannot be deleted.' USING ERRCODE = '42501';
  END IF;
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.student_id IS DISTINCT FROM OLD.student_id
     OR NEW.course_count IS DISTINCT FROM OLD.course_count
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR OLD.sealed
     OR NOT NEW.sealed THEN
    RAISE EXCEPTION 'Excuse submissions cannot be changed.' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$function$;

ALTER FUNCTION securitres_private.protect_excuse_submission() OWNER TO postgres;
REVOKE ALL ON FUNCTION securitres_private.protect_excuse_submission() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER excuse_submissions_protect
  BEFORE UPDATE OR DELETE ON public.excuse_submissions
  FOR EACH ROW EXECUTE FUNCTION securitres_private.protect_excuse_submission();

ALTER TABLE public.excuse_letters
  ADD COLUMN submission_id uuid REFERENCES public.excuse_submissions (id) ON DELETE RESTRICT;

CREATE INDEX excuse_letters_submission_idx
  ON public.excuse_letters (submission_id)
  WHERE submission_id IS NOT NULL;

COMMENT ON COLUMN public.excuse_letters.submission_id IS
  'Multi-course submission this letter belongs to (NULL for single-course letters). Set once, at creation, by create_student_excuse_submission_encrypted.';

-- A letter can only be linked to a submission while that submission is being created (not yet
-- sealed), only if both belong to the same Student and the letter is still pending, and never
-- moved or unlinked afterwards.
CREATE FUNCTION securitres_private.guard_excuse_letter_submission_link()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF TG_OP = 'UPDATE' AND NEW.submission_id IS NOT DISTINCT FROM OLD.submission_id THEN
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.submission_id IS NOT NULL THEN
    RAISE EXCEPTION 'A letter cannot be moved between submissions.' USING ERRCODE = '42501';
  END IF;
  IF NEW.submission_id IS NULL THEN
    RETURN NEW;
  END IF;
  IF NEW.status IS DISTINCT FROM 'pending'
     OR NOT EXISTS (
       SELECT 1 FROM public.excuse_submissions AS submission
       WHERE submission.id = NEW.submission_id
         AND submission.student_id = NEW.student_id
         AND NOT submission.sealed) THEN
    RAISE EXCEPTION 'A letter can only join its own Student''s submission while it is being created.'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$function$;

ALTER FUNCTION securitres_private.guard_excuse_letter_submission_link() OWNER TO postgres;
REVOKE ALL ON FUNCTION securitres_private.guard_excuse_letter_submission_link() FROM PUBLIC, anon, authenticated, service_role;

CREATE TRIGGER excuse_letters_guard_submission_link
  BEFORE INSERT OR UPDATE OF submission_id ON public.excuse_letters
  FOR EACH ROW EXECUTE FUNCTION securitres_private.guard_excuse_letter_submission_link();

-- ---------------------------------------------------------------------------
-- Create a submission: one letter per course, all or nothing.
-- p_letters: [{letter_id, course_id, professor_id, absence_start_envelope, absence_end_envelope,
--              reason_envelope, parent_guardian_phone_envelope}, ...] (2 to 8 entries).
-- Envelopes are encrypted by the API separately for each letter (each is bound to its own row).
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.create_student_excuse_submission_encrypted(
  p_submission_id uuid,
  p_student_id uuid,
  p_student_section text,
  p_letters jsonb
)
RETURNS TABLE (id uuid, course_id uuid, recipient_professor_id uuid, status text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_count integer;
  v_item jsonb;
BEGIN
  IF p_submission_id IS NULL OR p_student_id IS NULL
     OR p_letters IS NULL OR pg_catalog.jsonb_typeof(p_letters) <> 'array' THEN
    RAISE EXCEPTION 'The submission is invalid.' USING ERRCODE = '22023';
  END IF;
  v_count := pg_catalog.jsonb_array_length(p_letters);
  IF v_count NOT BETWEEN 2 AND 8 THEN
    RAISE EXCEPTION 'A multi-course submission covers 2 to 8 courses.' USING ERRCODE = '22023';
  END IF;
  IF (SELECT count(DISTINCT item ->> 'course_id') FROM pg_catalog.jsonb_array_elements(p_letters) AS item) <> v_count
     OR (SELECT count(DISTINCT item ->> 'letter_id') FROM pg_catalog.jsonb_array_elements(p_letters) AS item) <> v_count THEN
    RAISE EXCEPTION 'Each course can only appear once in a submission.' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.excuse_submissions (id, student_id, course_count)
  VALUES (p_submission_id, p_student_id, v_count);

  FOR v_item IN SELECT item FROM pg_catalog.jsonb_array_elements(p_letters) AS item LOOP
    -- Same validation as a single letter: Student, enrollment, program, Professor of the offering.
    PERFORM * FROM public.create_student_excuse_letter_encrypted(
      (v_item ->> 'letter_id')::uuid,
      p_student_id,
      (v_item ->> 'course_id')::uuid,
      (v_item ->> 'professor_id')::uuid,
      p_student_section,
      v_item -> 'absence_start_envelope',
      v_item -> 'absence_end_envelope',
      v_item -> 'reason_envelope',
      v_item -> 'parent_guardian_phone_envelope'
    );
    UPDATE public.excuse_letters AS letter
    SET submission_id = p_submission_id
    WHERE letter.id = (v_item ->> 'letter_id')::uuid
      AND letter.student_id = p_student_id;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'The submission could not be created.' USING ERRCODE = 'P0001';
    END IF;
  END LOOP;

  UPDATE public.excuse_submissions SET sealed = true WHERE excuse_submissions.id = p_submission_id;

  RETURN QUERY
  SELECT letter.id, letter.course_id, letter.recipient_professor_id, letter.status
  FROM public.excuse_letters AS letter
  WHERE letter.submission_id = p_submission_id
  ORDER BY letter.id;
END;
$function$;

ALTER FUNCTION public.create_student_excuse_submission_encrypted(uuid, uuid, text, jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.create_student_excuse_submission_encrypted(uuid, uuid, text, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.create_student_excuse_submission_encrypted(uuid, uuid, text, jsonb)
  TO service_role;

-- ---------------------------------------------------------------------------
-- Dean decision for a whole submission: applied to every still-pending letter of it, atomically.
-- p_items: [{letter_id, event_id, dean_comment_envelope, event_comment_envelope}, ...] and must
-- name exactly the submission's pending letters (otherwise the Dean is shown stale data).
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.decide_excuse_submission_encrypted(
  p_dean_id uuid,
  p_submission_id uuid,
  p_decision text,
  p_items jsonb
)
RETURNS TABLE (id uuid, status text, decided_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
DECLARE
  v_pending uuid[];
  v_named uuid[];
  v_item jsonb;
BEGIN
  IF p_submission_id IS NULL OR p_decision NOT IN ('approved', 'disapproved')
     OR p_items IS NULL OR pg_catalog.jsonb_typeof(p_items) <> 'array' THEN
    RAISE EXCEPTION 'The decision is invalid.' USING ERRCODE = '22023';
  END IF;

  SELECT pg_catalog.array_agg(letter.id ORDER BY letter.id)
  INTO v_pending
  FROM (
    SELECT excuse_letters.id
    FROM public.excuse_letters
    WHERE excuse_letters.submission_id = p_submission_id
      AND excuse_letters.status = 'pending'
    ORDER BY excuse_letters.id
    FOR UPDATE
  ) AS letter;

  IF v_pending IS NULL THEN
    RAISE EXCEPTION 'Submission was not found or is no longer pending.' USING ERRCODE = 'P0001';
  END IF;

  SELECT pg_catalog.array_agg(DISTINCT (item ->> 'letter_id')::uuid ORDER BY (item ->> 'letter_id')::uuid)
  INTO v_named
  FROM pg_catalog.jsonb_array_elements(p_items) AS item;
  IF v_named IS DISTINCT FROM v_pending
     OR pg_catalog.jsonb_array_length(p_items) <> pg_catalog.cardinality(v_pending) THEN
    RAISE EXCEPTION 'The submission changed since it was loaded.' USING ERRCODE = 'P0001';
  END IF;

  FOR v_item IN SELECT item FROM pg_catalog.jsonb_array_elements(p_items) AS item LOOP
    -- Same Dean program authorization, pending check and audit event as a single letter.
    PERFORM * FROM public.decide_excuse_letter_encrypted(
      p_dean_id,
      (v_item ->> 'letter_id')::uuid,
      p_decision,
      (v_item ->> 'event_id')::uuid,
      NULLIF(v_item -> 'dean_comment_envelope', 'null'::jsonb),
      NULLIF(v_item -> 'event_comment_envelope', 'null'::jsonb)
    );
  END LOOP;

  RETURN QUERY
  SELECT letter.id, letter.status, letter.decided_at
  FROM public.excuse_letters AS letter
  WHERE letter.id = ANY (v_pending)
  ORDER BY letter.id;
END;
$function$;

ALTER FUNCTION public.decide_excuse_submission_encrypted(uuid, uuid, text, jsonb) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.decide_excuse_submission_encrypted(uuid, uuid, text, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.decide_excuse_submission_encrypted(uuid, uuid, text, jsonb)
  TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;

BEGIN;

DO $compatibility$
DECLARE
  v_definition text;
  v_guard_lf text := 'IF (SELECT auth.role()) IS DISTINCT FROM ''service_role''' || chr(10)
    || '     OR p_actor_id IS NULL';
  v_guard_crlf text := 'IF (SELECT auth.role()) IS DISTINCT FROM ''service_role''' || chr(13) || chr(10)
    || '     OR p_actor_id IS NULL';
BEGIN
  SELECT pg_catalog.pg_get_functiondef(
    'public.complete_registration_request_with_identity(uuid,uuid,uuid,jsonb,jsonb,text,jsonb,boolean)'::regprocedure
  )
  INTO v_definition;

  IF pg_catalog.strpos(v_definition, v_guard_crlf) > 0 THEN
    v_definition := pg_catalog.replace(v_definition, v_guard_crlf, 'IF p_actor_id IS NULL');
  ELSIF pg_catalog.strpos(v_definition, v_guard_lf) > 0 THEN
    v_definition := pg_catalog.replace(v_definition, v_guard_lf, 'IF p_actor_id IS NULL');
  ELSE
    RAISE EXCEPTION
      'Registration identity compatibility migration blocked: the expected server-role guard was not found.';
  END IF;
  EXECUTE v_definition;
END
$compatibility$;

REVOKE ALL ON FUNCTION public.complete_registration_request_with_identity(
  uuid, uuid, uuid, jsonb, jsonb, text, jsonb, boolean
) FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.complete_registration_request_with_identity(
  uuid, uuid, uuid, jsonb, jsonb, text, jsonb, boolean
) TO service_role;

COMMIT;

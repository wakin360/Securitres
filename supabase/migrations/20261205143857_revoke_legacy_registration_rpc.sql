BEGIN;

REVOKE ALL ON FUNCTION public.complete_registration_request(uuid, uuid, jsonb)
  FROM PUBLIC, anon, authenticated, service_role;

COMMIT;

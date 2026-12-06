-- Password reset throttle.
--
-- /api/password-reset e-mails reset links through the project's Gmail sender. The endpoint is
-- public, so this throttle stops it being used to flood an inbox or exhaust the Gmail quota.
-- Only the SHA-256 of the e-mail address is stored, never the address, and rows older than a
-- day are removed. New table and function only; no existing row is changed.

CREATE TABLE securitres_private.password_reset_requests (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  email_hash text NOT NULL CHECK (email_hash ~ '^[0-9a-f]{64}$'),
  requested_at timestamptz NOT NULL DEFAULT pg_catalog.statement_timestamp()
);

CREATE INDEX password_reset_requests_email_idx
  ON securitres_private.password_reset_requests (email_hash, requested_at DESC);
CREATE INDEX password_reset_requests_time_idx
  ON securitres_private.password_reset_requests (requested_at);

ALTER TABLE securitres_private.password_reset_requests ENABLE ROW LEVEL SECURITY;
REVOKE ALL PRIVILEGES ON TABLE securitres_private.password_reset_requests
  FROM PUBLIC, anon, authenticated, service_role;

-- Returns true and records the request when a reset e-mail may be sent: at most one per address
-- every 2 minutes and 5 per address per hour, and at most 60 for the whole site per hour.
CREATE FUNCTION public.claim_password_reset_slot(p_email_hash text)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $function$
BEGIN
  IF p_email_hash IS NULL OR p_email_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'Invalid e-mail hash.' USING ERRCODE = '22023';
  END IF;

  -- Serialize claims so concurrent requests cannot both pass the limits.
  PERFORM pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended('securitres.password_reset', 0));

  DELETE FROM securitres_private.password_reset_requests
  WHERE requested_at < pg_catalog.statement_timestamp() - interval '1 day';

  IF EXISTS (
    SELECT 1 FROM securitres_private.password_reset_requests
    WHERE email_hash = p_email_hash
      AND requested_at > pg_catalog.statement_timestamp() - interval '2 minutes'
  ) OR (
    SELECT pg_catalog.count(*) FROM securitres_private.password_reset_requests
    WHERE email_hash = p_email_hash
      AND requested_at > pg_catalog.statement_timestamp() - interval '1 hour'
  ) >= 5 OR (
    SELECT pg_catalog.count(*) FROM securitres_private.password_reset_requests
    WHERE requested_at > pg_catalog.statement_timestamp() - interval '1 hour'
  ) >= 60 THEN
    RETURN false;
  END IF;

  INSERT INTO securitres_private.password_reset_requests (email_hash) VALUES (p_email_hash);
  RETURN true;
END;
$function$;

ALTER FUNCTION public.claim_password_reset_slot(text) OWNER TO postgres;
REVOKE ALL ON FUNCTION public.claim_password_reset_slot(text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.claim_password_reset_slot(text) TO service_role;

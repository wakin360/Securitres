ALTER TABLE public.registration_requests
  DROP CONSTRAINT registration_requests_completion_pair,
  ADD CONSTRAINT registration_requests_completion_pair
    CHECK (
      (state = 'completed' AND completed_at IS NOT NULL)
      OR (
        state <> 'completed'
        AND completed_at IS NULL
        AND auth_user_id IS NULL
      )
    );

ALTER TABLE public.registration_requests
  DROP CONSTRAINT registration_requests_auth_user_id_fkey,
  ADD CONSTRAINT registration_requests_auth_user_id_fkey
    FOREIGN KEY (auth_user_id)
    REFERENCES auth.users (id)
    ON DELETE SET NULL;

#!/usr/bin/env bash
# Replays the repository migrations on a DISPOSABLE LOCAL PostgreSQL, applies the two-stage
# approval migration, and runs supabase/tests/two_stage_approval.pg.sql against it.
#
#   PGHOST=/path/to/socket-or-localhost PGPORT=5432 PGUSER=postgres \
#     supabase/tests/run-real-pg.sh
#
# Safety: refuses any non-local host; always creates and drops its own database.
# This is a PostgreSQL harness, NOT a hosted Supabase stack: auth/storage are minimal stubs
# (harness/supabase-shim.sql). See supabase/tests/README.md for the exact workarounds.
set -euo pipefail

HOST="${PGHOST:-/var/run/postgresql}"
case "$HOST" in
  /*|localhost|127.0.0.1|::1) ;;
  *) echo "Refusing non-local PGHOST '$HOST'." >&2; exit 2 ;;
esac
export PGOPTIONS="-c client_min_messages=warning"
export PGHOST="$HOST" PGPORT="${PGPORT:-5432}" PGUSER="${PGUSER:-postgres}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DB="securitres_harness_$$"
TMP="$(mktemp -d)"
P="psql -v ON_ERROR_STOP=1 -q"
cleanup() { [ "${KEEP_DB:-}" = "1" ] && { echo "kept database $DB"; rm -rf "$TMP"; return; }; psql -q -d postgres -c "DROP DATABASE IF EXISTS $DB" >/dev/null 2>&1 || true; rm -rf "$TMP"; }
trap cleanup EXIT

psql -q -d postgres -c "CREATE DATABASE $DB" >/dev/null
$P -d "$DB" -f "$ROOT/supabase/tests/harness/supabase-shim.sql" >/dev/null

apply() { $P -d "$DB" -f "$1" >"$TMP/out" 2>&1 || { echo "FAILED: $2"; head -8 "$TMP/out"; exit 1; }; echo "ok    $2"; }

for f in $(ls "$ROOT"/supabase/migrations/*.sql | sort); do
  b="$(basename "$f")"
  case "$b" in 20261205150857*|20261206060432*) continue ;; esac   # registration-only; not needed for letters
  # Everything from the two-stage migration on is applied after the negative preflight cases.
  [[ "$b" > "20261206162520" ]] && continue

  # Workaround 1: reconciliation migrations only exist to repair production's historic drift;
  # on a fresh replay the repository chain already reaches their end state and they abort.
  if [[ "$b" == *reconciliation* && "$b" != 20261114211200* && "$b" != 20261112* ]]; then
    echo "SKIP  $b (harness: end state already reached by the repository chain)"; continue
  fi
  g="$TMP/$b"; cp "$f" "$g"
  # Workaround 2: PostgreSQL 16 plpgsql stops an IF condition at the first THEN inside a CASE.
  if [[ "$b" == 20261112220000* ]]; then
    python3 - "$g" <<'PY'
import sys
p=sys.argv[1]; s=open(p).read()
a="<> CASE v_key"; z="WHEN 'wrappedDek' THEN 43\n       END THEN"
assert s.count(a)==1 and z in s
open(p,"w").write(s.replace(a,"<> (CASE v_key").replace(z,"WHEN 'wrappedDek' THEN 43\n       END) THEN"))
PY
    echo "      (harness patch: parenthesised CASE in $b)"
  fi
  # Workaround 3: 'pg_catalog.boolean'::regtype is rejected by this PostgreSQL version.
  if grep -q "'pg_catalog.boolean'" "$g"; then sed -i "s/'pg_catalog.boolean'/'pg_catalog.bool'/g" "$g"; echo "      (harness patch: bool regtype in $b)"; fi
  # Workaround 4: the repair migration pins the validator body hash; allow the patched body.
  if [[ "$b" == 20261114194500* ]]; then
    H=$(psql -At -d "$DB" -c "select md5(regexp_replace(replace(replace(prosrc,E'\r\n',E'\n'),E'\r',E'\n'),'^[[:space:]]+|[[:space:]]+\$','','g')) from pg_proc where proname='is_valid_phase1_envelope'")
    sed -i "s/'3563efb83822012e615723fba37ac491'/'3563efb83822012e615723fba37ac491', '$H'/" "$g"; echo "      (harness patch: validator hash in $b)"
  fi
  # Workaround 5: the registration migration requires a TEST101 / Section A offering.
  if [[ "$b" == 20261115000000* ]]; then
    $P -d "$DB" >/dev/null <<'SQL'
INSERT INTO auth.users (id,email) VALUES ('00000000-0000-0000-0000-0000000000a1','harness-prof1@example.invalid');
INSERT INTO public.profiles (id,role,full_name) VALUES ('00000000-0000-0000-0000-0000000000a1','professor','Harness Professor One')
  ON CONFLICT (id) DO UPDATE SET role='professor', full_name='Harness Professor One';
INSERT INTO public.course_offerings (id,course_code,course_name,section,professor_id)
  VALUES ('00000000-0000-0000-0000-0000000000c0','TEST101','Harness Test','A','00000000-0000-0000-0000-0000000000a1');
SQL
    echo "      (harness seed: TEST101/A offering)"
  fi
  apply "$g" "$b"
done


MIG="$ROOT/supabase/migrations/20261206162521_two_stage_excuse_letter_approval.sql"
NEG_FAIL=0
echo "---- migration preflight (negative cases, real PostgreSQL) ----"
# expect_abort <label> <setup sql> <expected message fragment>
expect_abort() {
  local label="$1" setup="$2" fragment="$3" ndb="${DB}_neg"
  psql -q -d postgres -c "DROP DATABASE IF EXISTS $ndb" -c "CREATE DATABASE $ndb TEMPLATE $DB" >/dev/null
  psql -q -v ON_ERROR_STOP=1 -d "$ndb" -c "$setup" >/dev/null
  if psql -q -v ON_ERROR_STOP=1 -d "$ndb" -f "$MIG" >"$TMP/neg" 2>&1; then
    echo "FAIL  $label: migration unexpectedly succeeded"; NEG_FAIL=1
  elif ! grep -q "$fragment" "$TMP/neg"; then
    echo "FAIL  $label: aborted with an unexpected message:"; head -3 "$TMP/neg"; NEG_FAIL=1
  else
    # transactional: nothing may have been left behind
    left=$(psql -At -d "$ndb" -c "select (select count(*) from pg_constraint where conname like 'excuse_letters_two_stage_%' or conname like 'excuse_letters_professor_%') + (select count(*) from pg_class where relname = 'account_invitations')")
    cols=$(psql -At -d "$ndb" -c "select count(*) from information_schema.columns where table_name='excuse_letters' and column_name='professor_decided_by'")
    if [ "$left" != "0" ] || [ "$cols" != "0" ]; then echo "FAIL  $label: aborted but left changes behind"; NEG_FAIL=1; else echo "PASS  $label (aborted cleanly, nothing changed)"; fi
  fi
  psql -q -d postgres -c "DROP DATABASE IF EXISTS $ndb" >/dev/null
}
psql -q -d postgres -c "DROP DATABASE IF EXISTS ${DB}_pre" >/dev/null
expect_abort "legacy status constraint renamed" "ALTER TABLE public.excuse_letters RENAME CONSTRAINT excuse_letters_check1 TO some_other_name" "expected legacy constraint excuse_letters_check1 was not found"
expect_abort "legacy status constraint redefined" "ALTER TABLE public.excuse_letters DROP CONSTRAINT excuse_letters_status_check, ADD CONSTRAINT excuse_letters_status_check CHECK (status IN ('pending','approved','disapproved','cancelled'))" "unreviewed definition"
expect_abort "unexpected extra status CHECK constraint" "ALTER TABLE public.excuse_letters ADD CONSTRAINT extra_status_rule CHECK (status <> 'bogus')" "unexpected additional status check constraints"
expect_abort "recipient immutability trigger missing" "DROP TRIGGER excuse_letters_recipient_immutable ON public.excuse_letters" "recipient_professor_id is not NOT NULL"
expect_abort "recipient immutability trigger disabled" "ALTER TABLE public.excuse_letters DISABLE TRIGGER excuse_letters_recipient_immutable" "recipient_professor_id is not NOT NULL"
expect_abort "recipient_professor_id nullable" "ALTER TABLE public.excuse_letters ALTER COLUMN recipient_professor_id DROP NOT NULL" "recipient_professor_id is not NOT NULL"
expect_abort "unexpected SQL caller of the claim RPC" "CREATE FUNCTION public.zz_calls_claim() RETURNS void LANGUAGE sql AS \$\$ SELECT * FROM public.claim_student_decision_notification(NULL, NULL) \$\$" "depends on or calls claim_student_decision_notification"
expect_abort "claim RPC with an unreviewed result shape" "DROP FUNCTION public.claim_student_decision_notification(uuid, uuid); CREATE FUNCTION public.claim_student_decision_notification(p_letter_id uuid, p_dean_id uuid) RETURNS TABLE (outcome text) LANGUAGE sql AS \$\$ SELECT 'x'::text \$\$" "unreviewed result shape"
expect_abort "another function updates excuse_letters.status" "CREATE FUNCTION public.zz_sets_status() RETURNS void LANGUAGE sql AS \$\$ UPDATE public.excuse_letters SET status = 'approved' \$\$" "another function updates excuse_letters.status"
expect_abort "prerequisite migration (simplify) missing" "ALTER TABLE public.excuse_letters DROP COLUMN student_section CASCADE" "apply 20261204000000_simplify_academic_workflows.sql first"
MIG="$ROOT/supabase/migrations/20261206162637_account_invitations_and_program_scoping.sql"
expect_abort "20261208 before 20261207 (prerequisite missing)" "SELECT 1" "apply 20261207000000_two_stage_excuse_letter_approval.sql first"
MIG="$ROOT/supabase/migrations/20261206162521_two_stage_excuse_letter_approval.sql"
[ "$NEG_FAIL" = "0" ] || { echo "negative preflight cases FAILED"; exit 1; }

# Apply the two-stage migration and every later one, in name (= production) order.
for f in $(ls "$ROOT"/supabase/migrations/*.sql | sort); do
  b="$(basename "$f")"
  [[ "$b" > "20261206162520" ]] || continue
  apply "$f" "$b"
done
echo "---- scenarios (real PostgreSQL) ----"
$P -d "$DB" -f "$ROOT/supabase/tests/two_stage_approval.pg.sql" 2>&1 | grep -v "^NOTICE\|^DETAIL\|NOTICE:\|drop cascades\|^$" | tee "$TMP/report"
grep -q "ERROR" "$TMP/report" && exit 1
echo "---- invitations and program scoping (real PostgreSQL) ----"
$P -d "$DB" -f "$ROOT/supabase/tests/account_invitations.pg.sql" 2>&1 | grep -v "^NOTICE\|^DETAIL\|NOTICE:\|drop cascades\|^$" | tee "$TMP/report2"
grep -q "ERROR" "$TMP/report2" && exit 1
echo "---- multi-course submissions (real PostgreSQL) ----"
$P -d "$DB" -f "$ROOT/supabase/tests/multi_course_submissions.pg.sql" 2>&1 | grep -v "^NOTICE\|^DETAIL\|NOTICE:\|drop cascades\|^$" | tee "$TMP/report3"
grep -q "ERROR" "$TMP/report3" && exit 1 || exit 0

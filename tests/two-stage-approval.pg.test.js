// Runs the REAL-PostgreSQL scenarios (supabase/tests/run-real-pg.sh) from `node --test`.
//
// Skipped unless SECURITRES_REAL_PG=1 and PGHOST points at a LOCAL, disposable PostgreSQL
// server (superuser access required; the runner creates and drops its own database and
// refuses non-local hosts). Skipping is reported as "skipped", never as "passed".
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const enabled = process.env.SECURITRES_REAL_PG === '1';

test('two-stage approval scenarios on a real PostgreSQL server (migration chain + RLS + triggers + RPCs)', {
  skip: enabled ? false : 'set SECURITRES_REAL_PG=1 and PGHOST/PGPORT/PGUSER to a disposable local PostgreSQL',
  timeout: 600000,
}, () => {
  const result = spawnSync('bash', ['supabase/tests/run-real-pg.sh'], {
    cwd: new URL('..', import.meta.url).pathname,
    encoding: 'utf8',
    env: process.env,
  });
  const output = `${result.stdout}\n${result.stderr}`;
  assert.equal(result.status, 0, output.slice(-4000));
  assert.match(output, /\b0 \|\s+\d+\n/, 'failed column must be 0');
  assert.doesNotMatch(output, /^FAIL /m);
});

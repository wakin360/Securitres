// Developer admin page: API tests with MOCKED Supabase (no database, no network), plus static
// checks of the migration, routing and the removed Dean screen.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createAdminHandler, isDeveloper, parseAdminEmails } from '../api/admin.js';
import { ApiError } from '../api/_lib/secure-data.js';

const developerId = '11111111-1111-4111-8111-111111111111';
const programId = '22222222-2222-4222-8222-222222222222';
const professorId = '33333333-3333-4333-8333-333333333333';
const courseId = '44444444-4444-4444-8444-444444444444';
const confirmed = '2026-12-01T00:00:00Z';

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');
const migration = await read('../supabase/migrations/20261206191106_developer_admin_course_management.sql');

function makeRes() {
  const res = { statusCode: 0, body: undefined, headers: {} };
  res.setHeader = (name, value) => { res.headers[name] = value; };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
}

function setup({ user = { id: developerId, email: 'Dev@Example.com', email_confirmed_at: confirmed }, rpc = {}, env = {} } = {}) {
  const calls = [];
  const sent = [];
  const service = {
    rpc: async (name, args) => {
      calls.push({ name, args });
      return rpc[name] || { data: null, error: null };
    },
  };
  const handler = createAdminHandler({
    authenticate: async () => {
      if (!user) throw new ApiError(401, 'Sign in to continue.');
      return { user, supabase: service };
    },
    decrypt: (envelope, plaintext) => (envelope ? `decrypted:${envelope.v}` : plaintext),
    env: { ADMIN_EMAILS: ' dev@example.com , other@example.com', APP_URL: 'https://securitres.example', ...env },
    sendEmail: async (details) => { sent.push(details); },
  });
  const invoke = async (method, body, query = {}) => {
    const res = makeRes();
    await handler({ method, body, query, headers: {} }, res);
    return res;
  };
  return { calls, sent, invoke };
}

test('the allowlist is parsed case-insensitively and requires a confirmed e-mail', () => {
  assert.deepEqual([...parseAdminEmails(' A@x.com,,b@y.com ')], ['a@x.com', 'b@y.com']);
  assert.equal(parseAdminEmails(undefined).size, 0);
  const env = { ADMIN_EMAILS: 'dev@example.com' };
  assert.equal(isDeveloper({ email: 'DEV@example.com', email_confirmed_at: confirmed }, env), true);
  assert.equal(isDeveloper({ email: 'dev@example.com', email_confirmed_at: null }, env), false);
  assert.equal(isDeveloper({ email: 'someone@example.com', email_confirmed_at: confirmed }, env), false);
  assert.equal(isDeveloper({ email: 'dev@example.com', email_confirmed_at: confirmed }, {}), false);
});

test('non-developers, unconfirmed accounts and an empty allowlist get 403 with no database call', async () => {
  for (const options of [
    { user: { id: developerId, email: 'dean@example.com', email_confirmed_at: confirmed } },
    { user: { id: developerId, email: 'dev@example.com', email_confirmed_at: null } },
    { env: { ADMIN_EMAILS: '' } },
  ]) {
    const { calls, invoke } = setup(options);
    const res = await invoke('GET', undefined, { action: 'overview' });
    assert.equal(res.statusCode, 403);
    assert.equal(calls.length, 0);
  }
  const { invoke } = setup({ user: null });
  assert.equal((await invoke('GET', undefined, { action: 'overview' })).statusCode, 401);
});

test('the overview decrypts Professor names and never returns envelopes', async () => {
  const { invoke } = setup({
    rpc: {
      admin_overview: {
        data: {
          programs: [{ id: programId, canonical_name: 'BS Information Technology' }],
          courses: [{ id: courseId, course_code: 'IT101', professor_id: professorId, enrolled: 2 }],
          professors: [{ id: professorId, email: 'prof@example.com', full_name: '', full_name_envelope: { v: 'Ana' }, program_ids: [programId] }],
        },
        error: null,
      },
    },
  });
  const res = await invoke('GET', undefined, { action: 'overview' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.professors, [{ id: professorId, email: 'prof@example.com', fullName: 'decrypted:Ana', programIds: [programId] }]);
  assert.equal(JSON.stringify(res.body).includes('envelope'), false);
});

test('actions call the service-role functions with the developer as the actor', async () => {
  const { calls, invoke } = setup({ rpc: { admin_create_course: { data: courseId, error: null } } });
  let res = await invoke('POST', {
    action: 'create-course', courseCode: ' IT102 ', courseName: 'Networking', programId, professorId, actorId: professorId,
  });
  assert.equal(res.statusCode, 201);
  assert.deepEqual(calls.at(-1), {
    name: 'admin_create_course',
    args: { p_actor_id: developerId, p_course_code: 'IT102', p_course_name: 'Networking', p_program_id: programId, p_professor_id: professorId },
  });

  res = await invoke('POST', { action: 'create-course', courseCode: 'IT103', courseName: 'Databases', programId, professorId: '' });
  assert.equal(res.statusCode, 201);
  assert.equal(calls.at(-1).args.p_professor_id, null);

  res = await invoke('POST', { action: 'add-course-professor', courseId, professorId });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(calls.at(-1), { name: 'admin_add_professor_to_course', args: { p_actor_id: developerId, p_course_id: courseId, p_professor_id: professorId } });

  await invoke('POST', { action: 'grant-professor-program', professorId, programId });
  assert.equal(calls.at(-1).name, 'admin_grant_professor_program');
  await invoke('POST', { action: 'revoke-professor-program', professorId, programId });
  assert.equal(calls.at(-1).name, 'admin_revoke_professor_program');
  assert.ok(calls.every((call) => call.args.p_actor_id === developerId));
});

test('invalid input is rejected before any database call', async () => {
  const { calls, invoke } = setup();
  for (const body of [
    { action: 'create-course', courseCode: '', courseName: 'X', programId },
    { action: 'create-course', courseCode: 'X'.repeat(41), courseName: 'X', programId },
    { action: 'create-course', courseCode: 'IT1', courseName: 'X', programId: 'not-a-uuid' },
    { action: 'add-course-professor', courseId, professorId: 'bad' },
    { action: 'nope' },
  ]) {
    assert.equal((await invoke('POST', body)).statusCode, 400, JSON.stringify(body));
  }
  assert.equal(calls.length, 0);
});

test('database errors map to readable statuses', async () => {
  const { invoke } = setup({
    rpc: { admin_create_course: { data: null, error: { code: '23505', message: 'This course already exists in the program.' } } },
  });
  const res = await invoke('POST', { action: 'create-course', courseCode: 'IT101', courseName: 'X', programId });
  assert.equal(res.statusCode, 409);
  assert.match(res.body.error, /already exists/);
});

test('inviting a Professor e-mails a fragment link and records delivery', async () => {
  const { calls, sent, invoke } = setup({
    rpc: { create_professor_invitation: { data: [{ id: 'inv', email: 'new@example.com', expires_at: '2026-12-10T00:00:00Z' }], error: null } },
  });
  const res = await invoke('POST', { action: 'invite-professor', email: ' New@Example.com ' });
  assert.equal(res.statusCode, 201);
  assert.equal(res.body.emailed, true);
  assert.equal(res.body.link, undefined);
  assert.equal(calls[0].args.p_email, 'new@example.com');
  assert.match(calls[0].args.p_token_hash, /^[0-9a-f]{64}$/);
  assert.match(sent[0].link, /^https:\/\/securitres\.example\/register\.html#token=[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(calls.at(-1), { name: 'record_account_invitation_email', args: { p_invitation_id: 'inv', p_sent: true, p_error_code: null } });
});

test('migration: developer functions are service-role only and the Dean functions are revoked from clients', () => {
  for (const signature of [
    'admin_overview()',
    'admin_create_course(uuid, text, text, uuid, uuid)',
    'admin_add_professor_to_course(uuid, uuid, uuid)',
    'admin_grant_professor_program(uuid, uuid, uuid)',
    'admin_revoke_professor_program(uuid, uuid, uuid)',
  ]) {
    const escaped = signature.replace(/[()]/g, '\\$&');
    assert.match(migration, new RegExp(`REVOKE ALL ON FUNCTION public\\.${escaped}\\s+FROM PUBLIC, anon, authenticated, service_role;`));
    assert.match(migration, new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${escaped} TO service_role;`));
    assert.doesNotMatch(migration, new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${escaped}\\s+TO authenticated`));
  }
  for (const name of [
    'create_course_offering_for_program', 'assign_professor_to_course_offering',
    'reassign_professor_to_course_offering', 'add_professor_to_existing_course',
    'grant_professor_program_authorization', 'revoke_professor_program_authorization',
  ]) {
    assert.match(migration, new RegExp(`REVOKE EXECUTE ON FUNCTION public\\.${name}\\([^)]*\\)\\s+FROM authenticated;`));
  }
  assert.match(migration, /set_config\('securitres\.admin_actor', p_actor_id::text, true\)/);
  assert.match(migration, /coalesce\(v_admin_actor, \(SELECT auth\.uid\(\)\)\)/);
  assert.doesNotMatch(migration, /DELETE FROM|TRUNCATE|DROP TABLE/);
});

test('the admin page is a separate, unindexed page and the Dean Registration tab is gone', async () => {
  const [html, vercel, vite, app] = await Promise.all([
    read('../admin.html'), read('../vercel.json'), read('../vite.config.js'), read('../src/App.jsx'),
  ]);
  assert.match(html, /noindex/);
  assert.match(html, /src\/admin\.jsx/);
  assert.ok(JSON.parse(vercel).rewrites.some((rule) => rule.source === '/admin' && rule.destination === '/admin.html'));
  assert.match(vite, /admin: page\('\.\/admin\.html'\)/);
  assert.match(vite, /\['\/api\/admin'/);
  assert.match(app, /profileRole === 'professor' \? \[\['registration'/);
  assert.doesNotMatch(app, /profileRole === 'dean' \|\| profileRole === 'professor'/);
});

// The build uses the classic JSX transform, so every file that contains JSX must import React.
// A missing import builds fine but renders a blank page ("React is not defined").
test('every JSX file imports React', async () => {
  const { readdir } = await import('node:fs/promises');
  const files = [
    ...(await readdir(new URL('../src/', import.meta.url))).filter((name) => name.endsWith('.jsx')).map((name) => `../src/${name}`),
    ...(await readdir(new URL('../src/components/', import.meta.url))).filter((name) => name.endsWith('.jsx')).map((name) => `../src/components/${name}`),
  ];
  assert.ok(files.includes('../src/components/AdminConsole.jsx'));
  for (const file of files) {
    const source = await read(file);
    if (/<[A-Za-z]/.test(source)) assert.match(source, /^import React\b/m, file);
  }
});

// ---- Programs and Deans ----------------------------------------------------------------------
const deanId = '55555555-5555-4555-8555-555555555555';
const deanMigration = await read('../supabase/migrations/20261206200441_developer_dean_and_program_management.sql');

test('the overview lists Deans and per-program counts without envelopes', async () => {
  const { invoke } = setup({
    rpc: {
      admin_overview: {
        data: {
          programs: [{ id: programId, canonical_name: 'BS IT', dean_id: deanId, courses: 2, students: 30, pending_dean_invitation: null }],
          courses: [],
          professors: [],
          deans: [{ id: deanId, email: 'dean@example.com', full_name: '', full_name_envelope: { v: 'Rita' }, program_ids: [programId] }],
        },
        error: null,
      },
    },
  });
  const res = await invoke('GET', undefined, { action: 'overview' });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.programs, [{ id: programId, canonical_name: 'BS IT', dean_id: deanId, courses: 2, students: 30, pending_dean_invitation: null }]);
  assert.deepEqual(res.body.deans, [{ id: deanId, email: 'dean@example.com', fullName: 'decrypted:Rita', programIds: [programId] }]);
  assert.equal(JSON.stringify(res.body).includes('envelope'), false);
});

test('program and Dean actions call the service-role functions with the developer as the actor', async () => {
  const { calls, invoke } = setup({
    rpc: { admin_create_program: { data: programId, error: null }, admin_remove_dean: { data: true, error: null } },
  });
  let res = await invoke('POST', { action: 'create-program', name: '  BS Computer Science ' });
  assert.equal(res.statusCode, 201);
  assert.deepEqual(calls.at(-1), { name: 'admin_create_program', args: { p_actor_id: developerId, p_name: 'BS Computer Science' } });

  res = await invoke('POST', { action: 'assign-dean', deanId, programId });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(calls.at(-1), { name: 'admin_assign_dean', args: { p_actor_id: developerId, p_dean_id: deanId, p_program_id: programId } });

  res = await invoke('POST', { action: 'remove-dean', programId });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.removed, true);
  assert.deepEqual(calls.at(-1), { name: 'admin_remove_dean', args: { p_actor_id: developerId, p_program_id: programId } });
});

test('bad program and Dean input is rejected before any database call', async () => {
  const { calls, invoke } = setup();
  for (const body of [
    { action: 'create-program', name: '   ' },
    { action: 'create-program', name: 'X'.repeat(121) },
    { action: 'assign-dean', deanId: 'bad', programId },
    { action: 'remove-dean', programId: 'bad' },
    { action: 'invite-dean', email: 'dean@example.com', programId: 'bad' },
    { action: 'invite-dean', email: 'not-an-email', programId },
  ]) {
    assert.equal((await invoke('POST', body)).statusCode, 400, JSON.stringify(body));
  }
  assert.equal(calls.length, 0);
});

test('a program that already has a Dean answers 409 with the database message', async () => {
  const { invoke } = setup({
    rpc: { admin_assign_dean: { data: null, error: { code: '23505', message: 'This program already has a Dean. Remove the current Dean first.' } } },
  });
  const res = await invoke('POST', { action: 'assign-dean', deanId, programId });
  assert.equal(res.statusCode, 409);
  assert.match(res.body.error, /already has a Dean/);
});

test('inviting a Dean is for one program and the e-mail names it', async () => {
  const { calls, sent, invoke } = setup({
    rpc: {
      create_dean_invitation: { data: [{ id: 'inv', email: 'dean@example.com', expires_at: '2026-12-10T00:00:00Z' }], error: null },
      admin_overview: { data: { programs: [{ id: programId, canonical_name: 'BS Information Technology' }] }, error: null },
    },
  });
  const res = await invoke('POST', { action: 'invite-dean', email: 'Dean@Example.com', programId });
  assert.equal(res.statusCode, 201);
  assert.equal(res.body.emailed, true);
  assert.equal(calls[0].name, 'create_dean_invitation');
  assert.equal(calls[0].args.p_actor_id, developerId);
  assert.equal(calls[0].args.p_email, 'dean@example.com');
  assert.equal(calls[0].args.p_program_id, programId);
  assert.match(calls[0].args.p_token_hash, /^[0-9a-f]{64}$/);
  assert.equal(sent[0].role, 'dean');
  assert.equal(sent[0].programName, 'BS Information Technology');
});

test('the Dean invitation e-mail says Dean and names the program', async () => {
  const { buildInvitationEmail } = await import('../api/_lib/invitations.js');
  const email = buildInvitationEmail({
    role: 'dean', programName: 'BS Architecture', link: 'https://x.example/register.html#token=a', expiresAt: '2026-12-10T00:00:00Z', from: 'sender@example.com',
  });
  assert.match(email.subject, /Dean account invitation/);
  assert.match(email.text, /Dean account for BS Architecture/);
  const professor = buildInvitationEmail({
    role: 'professor', programName: 'BS Architecture', link: 'https://x.example/r#token=a', expiresAt: '2026-12-10T00:00:00Z', from: 'sender@example.com',
  });
  assert.doesNotMatch(professor.text, /for BS Architecture/);
});

test('migration: one Dean per program, Dean invitations, and service-role-only functions', () => {
  assert.match(deanMigration, /CREATE UNIQUE INDEX dean_program_assignments_one_dean_per_program_uidx\s+ON public\.dean_program_assignments \(program_id\)\s+WHERE revoked_at IS NULL;/);
  assert.match(deanMigration, /role IN \('student', 'professor', 'dean'\)/);
  assert.match(deanMigration, /role = 'dean' AND program_id IS NOT NULL/);
  for (const signature of [
    'admin_create_program(uuid, text)',
    'create_dean_invitation(uuid, text, text, uuid)',
    'admin_assign_dean(uuid, uuid, uuid)',
    'admin_remove_dean(uuid, uuid)',
    'complete_account_invitation(text, uuid, jsonb, jsonb, text, jsonb)',
    'admin_overview()',
  ]) {
    const escaped = signature.replace(/[()]/g, '\\$&');
    assert.match(deanMigration, new RegExp(`REVOKE ALL ON FUNCTION public\\.${escaped}\\s+FROM PUBLIC, anon, authenticated, service_role;`), signature);
    assert.match(deanMigration, new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${escaped}\\s+TO service_role;`), signature);
  }
  assert.doesNotMatch(deanMigration, /TO (authenticated|anon)\b/);
  assert.doesNotMatch(deanMigration, /DELETE FROM|TRUNCATE|DROP TABLE/);
});

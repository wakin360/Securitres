// Invitation API tests with MOCKED Supabase clients and mailer (no database, no network).
// Database behaviour is proven separately by supabase/tests/account_invitations.pg.sql.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  buildInvitationEmail,
  buildInvitationLink,
  createInvitationToken,
  hashInvitationToken,
} from '../api/_lib/invitations.js';
import { createInvitationsHandler } from '../api/invitations.js';
import { ApiError } from '../api/_lib/secure-data.js';

process.env.SECURITRES_STUDENT_NUMBER_HMAC_V1_B64URL = randomBytes(32).toString('base64url');

const professorId = '11111111-1111-4111-8111-111111111111';
const programId = '22222222-2222-4222-8222-222222222222';
const invitationId = '33333333-3333-4333-8333-333333333333';
const newUserId = '44444444-4444-4444-8444-444444444444';
const token = createInvitationToken();
const sha = (value) => createHash('sha256').update(value).digest('hex');

function makeRes() {
  const res = { statusCode: 0, body: undefined, headers: {} };
  res.setHeader = (name, value) => { res.headers[name] = value; };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
}

function makeService({ invitation = null, rpcResults = {}, rows = {} } = {}) {
  const calls = { rpc: [], createUser: [], updateUser: [], deleteUser: [] };
  const service = {
    calls,
    rpc: async (name, args) => {
      calls.rpc.push({ name, args });
      if (name === 'get_account_invitation') return { data: invitation ? [invitation] : [], error: null };
      return rpcResults[name] || { data: null, error: null };
    },
    from: (table) => {
      const builder = {
        select: () => builder, eq: () => builder, order: () => builder, limit: () => builder,
        maybeSingle: async () => ({ data: (rows[table] || [])[0] ?? null, error: null }),
        then: (resolve) => Promise.resolve({ data: rows[table] || [], error: null }).then(resolve),
      };
      return builder;
    },
    auth: {
      admin: {
        createUser: async (args) => { calls.createUser.push(args); return { data: { user: { id: newUserId, email: args.email, user_metadata: args.user_metadata } }, error: null }; },
        updateUserById: async (id, args) => { calls.updateUser.push({ id, args }); return { data: {}, error: null }; },
        deleteUser: async (id) => { calls.deleteUser.push(id); return { data: {}, error: null }; },
      },
    },
  };
  return service;
}

const fakeEncrypt = (value, table, rowId, field) => ({ encrypted: value, table, rowId, field });

function professorAuth(service, userRpc) {
  return async () => ({ user: { id: professorId }, supabase: service, userSupabase: { rpc: userRpc } });
}

// --- token, link and e-mail ---------------------------------------------------------------

test('tokens are 256-bit base64url and only their SHA-256 digest is ever sent to the database', () => {
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(hashInvitationToken(token), sha(token));
  assert.equal(hashInvitationToken('short'), null);
  assert.equal(hashInvitationToken(`${token}x`), null);
  assert.notEqual(createInvitationToken(), createInvitationToken());
});

test('the registration link is a separate page and carries the token only in the URL fragment', () => {
  const link = new URL(buildInvitationLink('https://app.example.edu', token));
  assert.equal(link.pathname, '/register.html');
  assert.equal(link.search, '', 'never in the query string (would reach server logs)');
  assert.equal(link.hash, `#token=${token}`);
});

test('the invitation e-mail contains the link and escapes untrusted text', () => {
  const message = buildInvitationEmail({
    role: 'student', programName: '<b>BSIT</b>', link: 'https://app.example.edu/register.html#token=abc', expiresAt: '2026-12-10T00:00:00Z', from: 'sender@example.edu',
  });
  assert.match(message.text, /register\.html#token=abc/);
  assert.match(message.html, /&lt;b&gt;BSIT&lt;\/b&gt;/);
  assert.doesNotMatch(message.html, /<b>BSIT<\/b>/);
  assert.match(message.subject, /Student account invitation/);
});

// --- Professor: invite a Student -----------------------------------------------------------

test('only a Professor can invite Students', async () => {
  const service = makeService();
  const handler = createInvitationsHandler({
    authenticate: professorAuth(service, async () => assert.fail('no RPC for non-Professors')),
    profileFor: async () => ({ id: professorId, role: 'student' }),
  });
  const res = makeRes();
  await handler({ method: 'POST', body: { action: 'invite-student', email: 'a@example.edu', programId } }, res);
  assert.equal(res.statusCode, 403);
});

test('an e-mail that already has an account is sent to the separate enrollment operation', async () => {
  const service = makeService();
  const handler = createInvitationsHandler({
    authenticate: professorAuth(service, async () => assert.fail('no invitation is created')),
    profileFor: async () => ({ id: professorId, role: 'professor' }),
    findUser: async () => ({ id: 'existing' }),
  });
  const res = makeRes();
  await handler({ method: 'POST', body: { action: 'invite-student', email: 'a@example.edu', programId } }, res);
  assert.equal(res.statusCode, 409);
  assert.match(res.body.error, /Enroll an existing Student/);
});

test('invite: RPC runs as the Professor with the token digest; e-mail gets the raw link; outcome recorded; token never returned', async () => {
  const service = makeService({ rows: { academic_programs: [{ canonical_name: 'BS Information Technology' }] } });
  const userRpc = [];
  const sent = [];
  const handler = createInvitationsHandler({
    authenticate: professorAuth(service, async (name, args) => {
      userRpc.push({ name, args });
      return { data: [{ id: invitationId, email: 'new@example.edu', expires_at: '2026-12-10T00:00:00Z' }], error: null };
    }),
    profileFor: async () => ({ id: professorId, role: 'professor' }),
    findUser: async () => null,
    makeToken: () => token,
    appOrigin: () => 'https://app.example.edu',
    sendEmail: async (details) => { sent.push(details); },
  });
  const res = makeRes();
  await handler({ method: 'POST', body: { action: 'invite-student', email: ' New@Example.edu ', programId, role: 'dean' } }, res);
  assert.equal(res.statusCode, 201);
  assert.deepEqual(userRpc, [{ name: 'create_student_invitation', args: { p_token_hash: sha(token), p_email: 'new@example.edu', p_program_id: programId } }]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, 'new@example.edu');
  assert.equal(sent[0].link, `https://app.example.edu/register.html#token=${token}`);
  assert.equal(sent[0].programName, 'BS Information Technology');
  assert.deepEqual(service.calls.rpc.at(-1), { name: 'record_account_invitation_email', args: { p_invitation_id: invitationId, p_sent: true, p_error_code: null } });
  assert.equal(JSON.stringify(res.body).includes(token), false, 'the token is never returned to the Professor');
  assert.equal(res.body.emailSent, true);
});

test('invite: a failed e-mail is reported and recorded, not hidden', async () => {
  const service = makeService();
  const handler = createInvitationsHandler({
    authenticate: professorAuth(service, async () => ({ data: [{ id: invitationId, email: 'new@example.edu', expires_at: '2026-12-10T00:00:00Z' }], error: null })),
    profileFor: async () => ({ id: professorId, role: 'professor' }),
    findUser: async () => null,
    makeToken: () => token,
    appOrigin: () => 'https://app.example.edu',
    sendEmail: async () => { const error = new Error('smtp down'); error.code = 'ECONNECTION'; throw error; },
  });
  const res = makeRes();
  await handler({ method: 'POST', body: { action: 'invite-student', email: 'new@example.edu', programId } }, res);
  assert.equal(res.statusCode, 201);
  assert.equal(res.body.emailSent, false);
  assert.match(res.body.message, /could not be sent/);
  assert.deepEqual(service.calls.rpc.at(-1).args, { p_invitation_id: invitationId, p_sent: false, p_error_code: 'ECONNECTION' });
});

test('invite: database authorization refusals become 403', async () => {
  const service = makeService();
  const handler = createInvitationsHandler({
    authenticate: professorAuth(service, async () => ({ data: null, error: { code: '42501' } })),
    profileFor: async () => ({ id: professorId, role: 'professor' }),
    findUser: async () => null,
    appOrigin: () => 'https://app.example.edu',
  });
  const res = makeRes();
  await handler({ method: 'POST', body: { action: 'invite-student', email: 'new@example.edu', programId } }, res);
  assert.equal(res.statusCode, 403);
});

// --- Public registration page ---------------------------------------------------------------

const studentInvitation = {
  id: invitationId, email: 'new@example.edu', role: 'student', program_id: programId,
  program_name: 'BS Information Technology', usable: true, expires_at: '2026-12-10T00:00:00Z',
};

test('page lookup: malformed, unknown and unusable links all get the same 410 answer', async () => {
  for (const [label, query, invitation] of [
    ['malformed', { action: 'describe-invitation', token: 'abc' }, studentInvitation],
    ['unknown', { action: 'describe-invitation', token }, null],
    ['used/expired', { action: 'describe-invitation', token }, { ...studentInvitation, usable: false }],
  ]) {
    const service = makeService({ invitation });
    const res = makeRes();
    await createInvitationsHandler({ serviceClient: () => service })({ method: 'POST', body: query }, res);
    assert.equal(res.statusCode, 410, label);
    assert.match(res.body.error, /invalid, has expired, or has already been used/);
  }
});

test('the token is never accepted from a URL query string', async () => {
  const service = makeService({ invitation: studentInvitation });
  const res = makeRes();
  await createInvitationsHandler({ serviceClient: () => service })({ method: 'GET', query: { action: 'invitation', token } }, res);
  assert.equal(res.statusCode, 400);
  assert.equal(service.calls.rpc.length, 0);
});

test('page lookup returns only what the page needs (no ids, no token digest)', async () => {
  const service = makeService({ invitation: studentInvitation });
  const res = makeRes();
  await createInvitationsHandler({ serviceClient: () => service })({ method: 'POST', body: { action: 'describe-invitation', token } }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body, { email: 'new@example.edu', role: 'student', program_name: 'BS Information Technology', expires_at: '2026-12-10T00:00:00Z' });
  assert.deepEqual(service.calls.rpc[0], { name: 'get_account_invitation', args: { p_token_hash: sha(token) } });
});

function acceptHandler(service, overrides = {}) {
  return createInvitationsHandler({ serviceClient: () => service, encrypt: fakeEncrypt, findUser: async () => null, ...overrides });
}

test('accept (Student): e-mail and role come from the invitation, identity is encrypted per new account, invitation completed', async () => {
  const service = makeService({ invitation: studentInvitation, rpcResults: { complete_account_invitation: { data: { status: 'completed', role: 'student' }, error: null } } });
  const res = makeRes();
  await acceptHandler(service)({ method: 'POST', body: {
    action: 'accept-invitation', token, fullName: ' Ana Cruz ', studentNumber: '2026-0001', password: 'correct horse', passwordConfirmation: 'correct horse',
    email: 'attacker@example.edu', role: 'dean', programId: 'other',
  } }, res);
  assert.equal(res.statusCode, 201);
  assert.deepEqual(res.body, { status: 'completed', role: 'student', email: 'new@example.edu' });
  assert.equal(service.calls.createUser.length, 1);
  assert.deepEqual(service.calls.createUser[0], {
    email: 'new@example.edu', password: 'correct horse', email_confirm: true, user_metadata: { invitation_id: invitationId },
  });
  const complete = service.calls.rpc.find((call) => call.name === 'complete_account_invitation').args;
  assert.equal(complete.p_token_hash, sha(token));
  assert.equal(complete.p_auth_user_id, newUserId);
  assert.deepEqual(complete.p_full_name_envelope, { encrypted: 'Ana Cruz', table: 'profiles', rowId: newUserId, field: 'full_name' });
  assert.deepEqual(complete.p_student_number_envelope, { encrypted: '2026-0001', table: 'profiles', rowId: newUserId, field: 'student_number' });
  assert.deepEqual(complete.p_program_envelope, { encrypted: 'BS Information Technology', table: 'profiles', rowId: newUserId, field: 'program' });
  assert.match(complete.p_student_number_index, /^[0-9a-f]{64}$/);
  assert.equal(JSON.stringify(service.calls.rpc).includes('correct horse'), false, 'the password goes only to Supabase Auth, never to an RPC/table');
});

test('accept (Professor): no Student fields are required or sent', async () => {
  const service = makeService({ invitation: { ...studentInvitation, role: 'professor', program_id: null, program_name: null }, rpcResults: { complete_account_invitation: { data: { status: 'completed', role: 'professor' }, error: null } } });
  const res = makeRes();
  await acceptHandler(service)({ method: 'POST', body: { action: 'accept-invitation', token, fullName: 'Prof Reyes', password: 'long enough pw', passwordConfirmation: 'long enough pw' } }, res);
  assert.equal(res.statusCode, 201);
  const complete = service.calls.rpc.find((call) => call.name === 'complete_account_invitation').args;
  assert.equal(complete.p_student_number_envelope, null);
  assert.equal(complete.p_student_number_index, null);
  assert.equal(complete.p_program_envelope, null);
});

test('accept: an existing unrelated account is never taken over or duplicated', async () => {
  const service = makeService({ invitation: studentInvitation });
  const res = makeRes();
  await acceptHandler(service, { findUser: async () => ({ id: 'someone', user_metadata: {} }) })({ method: 'POST', body: {
    action: 'accept-invitation', token, fullName: 'X', studentNumber: '1', password: 'password123', passwordConfirmation: 'password123',
  } }, res);
  assert.equal(res.statusCode, 409);
  assert.equal(service.calls.createUser.length, 0);
  assert.equal(service.calls.updateUser.length, 0);
});

test('accept: an interrupted earlier attempt for THIS invitation is resumed instead of creating a duplicate user', async () => {
  const service = makeService({ invitation: studentInvitation, rpcResults: { complete_account_invitation: { data: { role: 'student' }, error: null } } });
  const res = makeRes();
  await acceptHandler(service, { findUser: async () => ({ id: newUserId, user_metadata: { invitation_id: invitationId } }) })({ method: 'POST', body: {
    action: 'accept-invitation', token, fullName: 'Ana', studentNumber: '2026-1', password: 'password123', passwordConfirmation: 'password123',
  } }, res);
  assert.equal(res.statusCode, 201);
  assert.equal(service.calls.createUser.length, 0);
  assert.deepEqual(service.calls.updateUser, [{ id: newUserId, args: { password: 'password123' } }]);
});

test('accept: a link that turns out to be used/expired at completion removes the just-created empty account', async () => {
  const service = makeService({ invitation: studentInvitation, rpcResults: { complete_account_invitation: { data: null, error: { code: 'P0002' } } } });
  const res = makeRes();
  await acceptHandler(service)({ method: 'POST', body: { action: 'accept-invitation', token, fullName: 'Ana', studentNumber: '1', password: 'password123', passwordConfirmation: 'password123' } }, res);
  assert.equal(res.statusCode, 410);
  assert.deepEqual(service.calls.deleteUser, [newUserId]);
});

test('accept: a duplicate student number keeps the account for a corrected retry', async () => {
  const service = makeService({ invitation: studentInvitation, rpcResults: { complete_account_invitation: { data: null, error: { code: '23505' } } } });
  const res = makeRes();
  await acceptHandler(service)({ method: 'POST', body: { action: 'accept-invitation', token, fullName: 'Ana', studentNumber: '1', password: 'password123', passwordConfirmation: 'password123' } }, res);
  assert.equal(res.statusCode, 409);
  assert.match(res.body.error, /student number is already registered/);
  assert.deepEqual(service.calls.deleteUser, []);
});

test('accept: input validation happens before any account is created', async () => {
  for (const [label, body] of [
    ['short password', { fullName: 'A', studentNumber: '1', password: 'short', passwordConfirmation: 'short' }],
    ['mismatch', { fullName: 'A', studentNumber: '1', password: 'password123', passwordConfirmation: 'password124' }],
    ['missing name', { studentNumber: '1', password: 'password123', passwordConfirmation: 'password123' }],
    ['missing student number', { fullName: 'A', password: 'password123', passwordConfirmation: 'password123' }],
  ]) {
    const service = makeService({ invitation: studentInvitation });
    const res = makeRes();
    await acceptHandler(service)({ method: 'POST', body: { action: 'accept-invitation', token, ...body } }, res);
    assert.equal(res.statusCode, 400, label);
    assert.equal(service.calls.createUser.length, 0, label);
  }
});

test('Professor invitation list marks pending-but-expired links as expired', async () => {
  const service = makeService({ rows: { account_invitations: [
    { id: 'a', email: 'a@example.edu', status: 'pending', created_at: '2026-01-01T00:00:00Z', expires_at: '2026-01-04T00:00:00Z', email_sent_at: '2026-01-01T00:00:01Z', email_error_code: null, used_at: null, program: { canonical_name: 'BS IT' } },
    { id: 'b', email: 'b@example.edu', status: 'used', created_at: '2026-01-01T00:00:00Z', expires_at: '2099-01-04T00:00:00Z', email_sent_at: null, email_error_code: 'X', used_at: '2026-01-02T00:00:00Z', program: null },
  ] } });
  const res = makeRes();
  await createInvitationsHandler({ authenticate: professorAuth(service), profileFor: async () => ({ id: professorId, role: 'professor' }) })({ method: 'GET', query: { action: 'student-invitations' } }, res);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.map((row) => [row.email, row.status, row.email_delivery]), [['a@example.edu', 'expired', 'sent'], ['b@example.edu', 'used', 'failed']]);
  assert.equal('token_hash' in res.body[0], false);
});

// --- Static wiring checks (source text) ------------------------------------------------------

test('wiring: separate register page, Professor UI split, course-first student form', async () => {
  const [vite, vercel, registerPage, workspace, app] = await Promise.all([
    readFile(new URL('../vite.config.js', import.meta.url), 'utf8'),
    readFile(new URL('../vercel.json', import.meta.url), 'utf8'),
    readFile(new URL('../src/components/InvitationRegistration.jsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/components/RegistrationWorkspace.jsx', import.meta.url), 'utf8'),
    readFile(new URL('../src/App.jsx', import.meta.url), 'utf8'),
  ]);
  assert.match(vite, /register: page\('\.\/register\.html'\)/);
  assert.match(vite, /\['\/api\/invitations'/);
  assert.match(vercel, /"\/register\.html"/);
  assert.match(registerPage, /history\.replaceState/, 'token is removed from the address bar');
  assert.match(registerPage, /readOnly/, 'e-mail cannot be edited');
  assert.match(workspace, /Invite a Student/);
  assert.match(workspace, /Enroll an existing Student/);
  assert.doesNotMatch(workspace, /Register a new Student/);
  assert.ok(app.indexOf('id="course-key"') < app.indexOf('id="recipient-professor-id"'), 'course is chosen before the Professor');
  assert.ok(ApiError);
});

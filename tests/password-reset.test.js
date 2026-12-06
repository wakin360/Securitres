// Password reset and show-password: API tests with MOCKED Supabase and mailer, plus static checks.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  buildPasswordResetEmail,
  buildPasswordResetLink,
  createPasswordResetHandler,
  genericResetMessage,
  hashEmail,
} from '../api/password-reset.js';
import { readResetToken } from '../src/utils/resetToken.js';

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');
const env = { APP_URL: 'https://securitres.example', GMAIL_USER: 'sender@example.com' };

function makeRes() {
  const res = { statusCode: 0, body: undefined, headers: {} };
  res.setHeader = (name, value) => { res.headers[name] = value; };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
}

function setup({ allowed = true, link = { data: { properties: { hashed_token: 'abc123hashedtoken' } }, error: null }, sendFails = false, transporter = true, envOverride = {} } = {}) {
  const calls = { rpc: [], generateLink: [], sent: [] };
  const service = {
    rpc: async (name, args) => { calls.rpc.push({ name, args }); return { data: allowed, error: null }; },
    auth: { admin: { generateLink: async (args) => { calls.generateLink.push(args); return link; } } },
  };
  const mailer = {
    sendMail: async (message) => {
      if (sendFails) throw Object.assign(new Error('boom'), { code: 'EAUTH' });
      calls.sent.push(message);
    },
  };
  const handler = createPasswordResetHandler({
    env: { ...env, ...envOverride },
    serviceClient: () => service,
    transporter: () => (transporter ? mailer : null),
  });
  const invoke = async (method, body) => {
    const res = makeRes();
    await handler({ method, body, headers: {} }, res);
    return res;
  };
  return { calls, invoke };
}

test('a reset e-mail goes to an existing account with the token in the URL fragment', async () => {
  const { calls, invoke } = setup();
  const res = await invoke('POST', { email: ' Student@UA.edu.ph ' });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.message, genericResetMessage);
  assert.deepEqual(calls.rpc, [{
    name: 'claim_password_reset_slot',
    args: { p_email_hash: createHash('sha256').update('student@ua.edu.ph').digest('hex') },
  }]);
  assert.deepEqual(calls.generateLink, [{ type: 'recovery', email: 'student@ua.edu.ph' }]);
  assert.equal(calls.sent[0].to, 'student@ua.edu.ph');
  assert.match(calls.sent[0].text, /https:\/\/securitres\.example\/reset-password\.html#token_hash=abc123hashedtoken/);
  assert.equal(JSON.stringify(res.body).includes('abc123'), false);
});

test('unknown accounts, throttled requests and failed sends all get the same answer', async () => {
  for (const options of [
    { link: { data: null, error: { status: 404, message: 'User not found' } } },
    { allowed: false },
    { sendFails: true },
  ]) {
    const { invoke } = setup(options);
    const res = await invoke('POST', { email: 'someone@example.com' });
    assert.equal(res.statusCode, 200, JSON.stringify(options));
    assert.deepEqual(res.body, { message: genericResetMessage });
  }
  const throttled = setup({ allowed: false });
  await throttled.invoke('POST', { email: 'someone@example.com' });
  assert.equal(throttled.calls.generateLink.length, 0);
});

test('bad input, wrong method and missing e-mail settings are rejected before any lookup', async () => {
  let { calls, invoke } = setup();
  assert.equal((await invoke('POST', { email: 'not-an-email' })).statusCode, 400);
  assert.equal((await invoke('GET')).statusCode, 405);
  assert.equal(calls.rpc.length, 0);
  ({ calls, invoke } = setup({ transporter: false }));
  assert.equal((await invoke('POST', { email: 'a@b.co' })).statusCode, 503);
  assert.equal(calls.rpc.length, 0);
});

test('link, e-mail and token parsing helpers', () => {
  assert.equal(buildPasswordResetLink('https://x.example', 'tok_1-2'), 'https://x.example/reset-password.html#token_hash=tok_1-2');
  const email = buildPasswordResetEmail({ link: 'https://x.example/r#token_hash=a"b', from: 'sender@example.com' });
  assert.equal(email.from, 'Securitres Accounts <sender@example.com>');
  assert.match(email.html, /a&quot;b/);
  assert.equal(hashEmail('a@b.co').length, 64);
  assert.equal(readResetToken('#token_hash=abcdef123456'), 'abcdef123456');
  assert.equal(readResetToken('#token_hash=<script>'), null);
  assert.equal(readResetToken(''), null);
});

test('throttle migration stores only hashes and is server-only', async () => {
  const migration = await read('../supabase/migrations/20261207130000_password_reset_throttle.sql');
  assert.match(migration, /email_hash text NOT NULL CHECK \(email_hash ~ '\^\[0-9a-f\]\{64\}\$'\)/);
  assert.match(migration, /interval '2 minutes'/);
  assert.match(migration, />= 5/);
  assert.match(migration, />= 60/);
  assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.claim_password_reset_slot\(text\) TO service_role;/);
  assert.doesNotMatch(migration, /TO (authenticated|anon)/);
});

test('every password field has the show/hide button and the login links to reset', async () => {
  const [app, admin, invite, reset, vercel, vite] = await Promise.all([
    read('../src/App.jsx'), read('../src/components/AdminConsole.jsx'),
    read('../src/components/InvitationRegistration.jsx'), read('../src/components/PasswordReset.jsx'),
    read('../vercel.json'), read('../vite.config.js'),
  ]);
  for (const source of [app, admin, invite, reset]) {
    assert.doesNotMatch(source, /<input[^>]*type="password"/);
    assert.match(source, /<PasswordInput /);
  }
  assert.match(app, /href="\/reset-password\.html">Forgot your password\?/);
  assert.ok(JSON.parse(vercel).rewrites.some((rule) => rule.source === '/reset-password'));
  assert.match(vite, /'reset-password': page\('\.\/reset-password\.html'\)/);
  assert.match(vite, /\['\/api\/password-reset'/);
});

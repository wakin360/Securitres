// REAL-BROWSER tests (Chromium via Playwright) of the new account and submission screens.
// Real React components; Supabase auth and /api/* are mocked (see tests/browser/), so these
// prove UI behaviour and request shapes - the server/database rules are covered elsewhere.
// Skipped (reported as skipped) when Playwright or esbuild is unavailable.
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildEntries, json, launch, missingTools, openPage } from './browser/harness.js';

const skip = missingTools.length ? `unavailable: ${missingTools.join(', ')}` : false;
const token = 'A'.repeat(20) + 'b_-'.repeat(7) + '12';
assert.equal(token.length, 43);
const programId = '22222222-2222-4222-8222-222222222222';
let filesPromise;
const files = () => (filesPromise ||= buildEntries({ main: 'src/main.jsx', register: 'src/register.jsx' }));

function recorder(handler) {
  const requests = [];
  return {
    requests,
    api: async (route, request) => {
      const url = new URL(request.url());
      const body = request.postDataJSON?.() ?? null;
      requests.push({ method: request.method(), path: url.pathname, url: request.url(), query: Object.fromEntries(url.searchParams), body });
      return handler(route, { url, body, action: url.searchParams.get('action') || body?.action });
    },
  };
}

test('invited Student registers on the separate page; token leaves the address bar; e-mail is fixed', { skip, timeout: 120000 }, async () => {
  const browser = await launch();
  try {
    const backend = recorder((route, { action, body }) => {
      if (action === 'describe-invitation') {
        assert.equal(body.token, token);
        return json(route, 200, { email: 'ana@example.edu', role: 'student', program_name: 'BS Information Technology', expires_at: '2099-01-01T00:00:00Z' });
      }
      if (action === 'accept-invitation') return json(route, 201, { status: 'completed', role: 'student', email: 'ana@example.edu' });
      return json(route, 400, { error: 'unexpected' });
    });
    const { page, errors } = await openPage(browser, { files: await files(), pages: { '/register.html': 'register' }, api: backend.api, url: `http://app.test/register.html#token=${token}` });

    await page.getByRole('heading', { name: 'Create your Student account' }).waitFor({ timeout: 15000 });
    assert.equal(new URL(page.url()).hash, '', 'the token was removed from the address bar');
    assert.equal(await page.locator('#register-email').inputValue(), 'ana@example.edu');
    assert.equal(await page.locator('#register-email').getAttribute('readonly'), '');
    assert.match(await page.textContent('body'), /BS Information Technology/);
    assert.ok(backend.requests.every((r) => !r.url.includes(token)), 'the token never appears in any request URL');

    await page.fill('#register-full-name', 'Ana Cruz');
    await page.fill('#register-student-number', '2026-0001');
    await page.fill('#register-password', 'correct horse battery');
    await page.fill('#register-password-confirmation', 'different password');
    await page.getByRole('button', { name: 'Create account' }).click();
    await page.getByText('The passwords do not match.').waitFor();
    assert.equal(backend.requests.filter((r) => r.body?.action === 'accept-invitation').length, 0, 'nothing sent on mismatch');

    await page.fill('#register-password-confirmation', 'correct horse battery');
    await page.getByRole('button', { name: 'Create account' }).click();
    await page.getByRole('heading', { name: 'Your account is ready' }).waitFor({ timeout: 15000 });
    const accept = backend.requests.find((r) => r.body?.action === 'accept-invitation');
    assert.deepEqual(Object.keys(accept.body).sort(), ['action', 'fullName', 'password', 'passwordConfirmation', 'studentNumber', 'token']);
    assert.equal(accept.body.token, token);
    assert.equal(accept.body.fullName, 'Ana Cruz');
    assert.equal(accept.body.studentNumber, '2026-0001');
    assert.equal('email' in accept.body || 'role' in accept.body, false, 'the client never sends an e-mail or role');
    assert.equal(await page.getByRole('link', { name: 'Go to sign in' }).getAttribute('href'), '/');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('Professor invitation page: no Student number field, used/expired links and missing tokens are explained', { skip, timeout: 120000 }, async () => {
  const browser = await launch();
  try {
    let state = 'professor';
    const backend = recorder((route, { action }) => {
      if (action !== 'describe-invitation') return json(route, 400, { error: 'unexpected' });
      if (state === 'professor') return json(route, 200, { email: 'prof@example.edu', role: 'professor', program_name: null, expires_at: '2099-01-01T00:00:00Z' });
      return json(route, 410, { error: 'This invitation link is invalid, has expired, or has already been used. Ask for a new invitation.' });
    });
    const built = await files();
    let { page } = await openPage(browser, { files: built, pages: { '/register.html': 'register' }, api: backend.api, url: `http://app.test/register.html#token=${token}` });
    await page.getByRole('heading', { name: 'Create your Professor account' }).waitFor({ timeout: 15000 });
    assert.equal(await page.locator('#register-student-number').count(), 0);
    await page.close();

    state = 'used';
    ({ page } = await openPage(browser, { files: built, pages: { '/register.html': 'register' }, api: backend.api, url: `http://app.test/register.html#token=${token}` }));
    await page.getByRole('heading', { name: 'This invitation cannot be used' }).waitFor({ timeout: 15000 });
    assert.match(await page.textContent('body'), /expired, or has already been used/);
    assert.equal(await page.locator('form').count(), 0);
    await page.close();

    const before = backend.requests.length;
    ({ page } = await openPage(browser, { files: built, pages: { '/register.html': 'register' }, api: backend.api, url: 'http://app.test/register.html' }));
    await page.getByRole('heading', { name: 'Invitation link required' }).waitFor({ timeout: 15000 });
    assert.equal(backend.requests.length, before, 'no API call without a token');
  } finally {
    await browser.close();
  }
});

test('Professor dashboard: invite a Student and enroll an existing Student are separate operations', { skip, timeout: 120000 }, async () => {
  const browser = await launch();
  try {
    const invitations = [];
    const backend = recorder((route, { url, action, body }) => {
      if (url.pathname === '/api/secure-data') {
        if (action === 'profile') return json(route, 200, { id: 'p1', role: 'professor', full_name: 'Prof One', program_id: null });
        return json(route, 200, []);
      }
      if (url.pathname === '/api/registration') {
        return json(route, 200, { programs: [{ id: programId, canonical_name: 'BS Information Technology' }], courses: [{ id: 'c1', course_code: 'IT201', course_name: 'Databases', program_id: programId, professor_id: 'p1' }], professors: [] });
      }
      if (url.pathname === '/api/invitations') {
        if (action === 'student-invitations') return json(route, 200, invitations);
        if (action === 'invite-student') {
          invitations.unshift({ id: 'i1', email: body.email, program_name: 'BS Information Technology', status: 'pending', email_delivery: 'sent' });
          return json(route, 201, { invitation: { id: 'i1', email: body.email }, emailSent: true, message: `Invitation sent to ${body.email}.` });
        }
      }
      return json(route, 400, { error: 'unexpected' });
    });
    const { page, errors } = await openPage(browser, { files: await files(), pages: { '/': 'main' }, api: backend.api, fake: { userId: 'p1', tables: { profiles: [{ role: 'professor' }] } }, url: 'http://app.test/' });
    await page.getByRole('button', { name: /Registration/ }).click();
    await page.getByRole('heading', { name: 'Invite a Student' }).waitFor({ timeout: 15000 });
    assert.equal(await page.getByRole('heading', { name: 'Enroll an existing Student' }).count(), 1);
    assert.equal(await page.getByText('Temporary Password').count(), 0, 'Professors no longer set Student passwords');
    await page.getByText('No invitations yet.').waitFor();

    await page.fill('#invite-student-email', 'ana@example.edu');
    await page.getByRole('button', { name: 'Send invitation' }).click();
    await page.getByText('Invitation sent to ana@example.edu.').waitFor({ timeout: 15000 });
    await page.getByRole('list', { name: 'Student invitations' }).getByText('ana@example.edu').waitFor();
    const invite = backend.requests.find((r) => r.body?.action === 'invite-student');
    assert.deepEqual(invite.body, { action: 'invite-student', email: 'ana@example.edu', programId });
    assert.equal(backend.requests.some((r) => r.body?.action === 'enroll-existing-student'), false, 'inviting does not enroll');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('Student submission: course first, then only that course\'s Professors; a single Professor is auto-selected', { skip, timeout: 120000 }, async () => {
  const browser = await launch();
  try {
    const courses = [
      { id: 'off-1', course_code: 'IT101', course_name: 'Programming', section: 'A', professor_id: 'p1', professor_name: 'Professor One', program_id: programId },
      { id: 'off-2', course_code: 'IT101', course_name: 'Programming', section: 'B', professor_id: 'p2', professor_name: 'Professor Two', program_id: programId },
      { id: 'off-3', course_code: 'IT102', course_name: 'Networks', section: 'A', professor_id: 'p1', professor_name: 'Professor One', program_id: programId },
    ];
    const backend = recorder((route, { url, action }) => {
      if (url.pathname !== '/api/secure-data') return json(route, 400, { error: 'unexpected' });
      if (action === 'profile') return json(route, 200, { id: 's1', role: 'student', full_name: 'Ana Cruz', student_number: '2026-0001', program_id: programId, program: 'BS Information Technology' });
      if (action === 'student-course-options') return json(route, 200, courses);
      if (action === 'create-student-letter') return json(route, 200, { id: 'l1', status: 'pending' });
      return json(route, 200, []);
    });
    const { page, errors } = await openPage(browser, { files: await files(), pages: { '/': 'main' }, api: backend.api, fake: { userId: 's1', tables: {} }, url: 'http://app.test/' });
    await page.getByRole('button', { name: /New excuse letter/ }).first().click();
    await page.locator('#course-key').waitFor({ timeout: 15000 });
    assert.match(await page.locator('#student-program').textContent(), /BS Information Technology/);
    assert.ok(await page.locator('#recipient-professor-id').isDisabled(), 'Professor choice waits for a course');

    await page.locator('#course-key').selectOption({ label: 'IT102 · Networks' });
    assert.equal(await page.locator('#recipient-professor-id').inputValue(), 'off-3', 'single Professor auto-selected');

    await page.locator('#course-key').selectOption({ label: 'IT101 · Programming' });
    assert.equal(await page.locator('#recipient-professor-id').inputValue(), '', 'two Professors: the Student must choose');
    const labels = await page.locator('#recipient-professor-id option').allTextContents();
    assert.deepEqual(labels.slice(1), ['Professor One', 'Professor Two'], 'only this course\'s Professors are offered');
    await page.locator('#recipient-professor-id').selectOption({ label: 'Professor Two' });

    await page.fill('#student-section', 'IT 1B');
    await page.fill('#absence-start', '2026-12-01');
    await page.fill('#absence-end', '2026-12-01');
    await page.locator('textarea[name="reason"]').fill('Fever');
    await page.fill('#parent-guardian-phone', '0917 000 0000');
    await page.getByRole('button', { name: 'Submit excuse letter' }).click();
    await page.waitForFunction(() => true);
    await page.waitForTimeout(500);
    const create = backend.requests.find((r) => r.body?.action === 'create-student-letter');
    assert.ok(create, 'the letter was submitted');
    assert.equal(create.body.courseId, 'off-2');
    assert.equal(create.body.professorId, 'p2', 'the recorded recipient is the Professor of the chosen offering');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

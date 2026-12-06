// REAL-BROWSER test of the Professor UI (Chromium via Playwright) for:
//   * a Professor loses access to a letter after disapproving it (the UI does not re-read it), and
//   * a failed Student e-mail stays retryable after a full page reload (on both Professor
//     screens), then a retry succeeds.
//
// The real src/main.jsx is bundled with esbuild and rendered by real React. Supabase auth/table
// reads are faked (tests/browser/fake-supabase-js.js) and /api/* is served by a stateful mock
// standing in for the database, so this proves the UI wiring - NOT the server or database
// (those are covered by tests/two-stage-approval*.test.js and supabase/tests/).
//
// Skipped (reported as skipped) when `playwright` or `esbuild` cannot be loaded.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const require = createRequire(import.meta.url);
const root = fileURLToPath(new URL('..', import.meta.url));

async function load(name) {
  try { return await import(name); } catch { /* fall through */ }
  try { return require(name); } catch { return null; }
}
const playwright = await load('playwright');
const esbuild = await load('esbuild');
const missing = [!playwright && 'playwright', !esbuild && 'esbuild'].filter(Boolean);

const professorId = '11111111-1111-4111-8111-111111111111';
const studentId = '55555555-5555-4555-8555-555555555555';
const letterId = '44444444-4444-4444-8444-444444444444';
const course = { id: '66666666-6666-4666-8666-666666666666', professor_id: professorId, course_code: 'IT101', course_name: 'Intro', section: 'A' };

async function buildApp() {
  const result = await (esbuild.build ?? esbuild.default.build)({
    entryPoints: [`${root}src/main.jsx`],
    bundle: true,
    write: false,
    outdir: '/out',
    format: 'esm',
    jsx: 'automatic',
    loader: { '.css': 'css', '.png': 'dataurl' },
    alias: {
      '@supabase/supabase-js': `${root}tests/browser/fake-supabase-js.js`,
      qrcode: `${root}tests/browser/fake-qrcode.js`,
    },
    define: {
      'import.meta.env.VITE_SUPABASE_URL': '"https://project.supabase.invalid"',
      'import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY': '"browser-test-key"',
      'import.meta.env.DEV': 'false',
    },
    logLevel: 'silent',
  });
  const out = Object.fromEntries(result.outputFiles.map((file) => [file.path.split('/').pop(), file.text]));
  return { js: out['main.js'], css: out['main.css'] || '' };
}

// Stateful stand-in for the database + API, mirroring the server rules under test.
function makeBackend({ role }) {
  const state = {
    letter: {
      id: letterId, course_id: course.id, student_id: studentId, student_section: 'A',
      absence_start: '2026-12-01', absence_end: '2026-12-02', reason: 'Fever',
      status: 'dean_approved', submitted_at: '2026-12-01T01:00:00Z', decided_at: '2026-12-02T01:00:00Z',
      professor_decided_at: null, professor_comment: null, course,
    },
    delivery: null, // null = no notification row yet
    attempts: 0,
    requests: [],
  };
  const visible = () => ['dean_approved', 'approved'].includes(state.letter.status);
  const json = (route, status, body) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) });

  async function handle(route) {
    const request = route.request();
    const url = new URL(request.url());
    const body = request.postDataJSON?.() ?? null;
    state.requests.push({ method: request.method(), path: url.pathname, query: Object.fromEntries(url.searchParams), body, auth: request.headers().authorization });
    const action = url.searchParams.get('action') || body?.action;

    if (url.pathname === '/api/notify-student-decision') {
      assert.equal(body.letterId, letterId);
      state.attempts += 1;
      if (state.attempts === 1) {
        state.delivery = 'failed';
        return json(route, 502, { error: 'The student email could not be sent. Retry in a few minutes.' });
      }
      state.delivery = 'sent';
      return json(route, 200, { sent: true });
    }
    if (url.pathname !== '/api/secure-data') return json(route, 404, { error: 'not found' });

    if (action === 'profile') return json(route, 200, { id: role === 'professor' ? professorId : studentId, role, full_name: 'Browser Test User', program_id: null, student_number: null, program: null });
    if (role !== 'professor') return json(route, 200, []);
    if (action === 'professor-letters') {
      const requested = url.searchParams.get('letterId');
      if (requested) return visible() ? json(route, 200, { ...state.letter, contact: null }) : json(route, 404, { error: 'The letter was not found or is not accessible.' });
      return json(route, 200, visible() ? [state.letter] : []);
    }
    if (action === 'professor-identity') return visible() ? json(route, 200, { full_name: 'Test Student', student_number: '2026-0001' }) : json(route, 404, { error: 'The letter was not found or is not accessible.' });
    if (action === 'professor-evidence') return json(route, 200, []);
    if (action === 'professor-notifications') {
      if (!state.letter.professor_decided_at) return json(route, 200, []);
      const delivery = state.delivery === 'sent' ? 'sent' : state.delivery === 'failed' ? 'failed' : 'not_sent';
      return json(route, 200, [{ letter_id: letterId, decision: state.letter.status, decided_at: state.letter.professor_decided_at, delivery, attempt_count: state.attempts, last_attempt_at: null, can_retry: delivery !== 'sent' }]);
    }
    if (action === 'professor-decide-letter') {
      if (state.letter.status !== 'dean_approved') return json(route, 409, { error: 'This letter is no longer awaiting your review.' });
      state.letter.status = body.decision;
      state.letter.professor_decided_at = new Date().toISOString();
      return json(route, 200, { id: letterId, status: body.decision, decided_at: state.letter.professor_decided_at });
    }
    return json(route, 400, { error: `unexpected action ${action}` });
  }
  return { state, handle };
}

async function openApp(browser, app, backend, { role }) {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('dialog', (dialog) => dialog.accept());
  await page.addInitScript(([userId, tables]) => { window.__SECURITRES_FAKE__ = { userId, tables }; },
    [role === 'professor' ? professorId : studentId, { profiles: [{ role }], course_offerings: role === 'professor' ? [course] : [] }]);
  await page.route('http://app.test/**', async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith('/api/')) return backend.handle(route);
    if (path === '/main.js') return route.fulfill({ contentType: 'text/javascript', body: app.js });
    if (path === '/main.css') return route.fulfill({ contentType: 'text/css', body: app.css });
    return route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="/main.css"></head><body><div id="root"></div><script type="module" src="/main.js"></script></body></html>' });
  });
  await page.route(/^(?!http:\/\/app\.test\/).*/, (route) => route.abort());
  await page.goto('http://app.test/');
  return { page, errors };
}

test('Professor: disapproval removes access, a failed student e-mail survives a reload, and the retry succeeds', {
  skip: missing.length ? `unavailable: ${missing.join(', ')}` : false,
  timeout: 120000,
}, async () => {
  const app = await buildApp();
  const browser = await (playwright.chromium ?? playwright.default.chromium).launch();
  try {
    const backend = makeBackend({ role: 'professor' });
    let { page, errors } = await openApp(browser, app, backend, { role: 'professor' });
    const panel = () => page.getByRole('region', { name: 'Student email delivery' });

    await page.getByRole('button', { name: 'Review', exact: true }).first().waitFor();
    assert.equal(await panel().count(), 0, 'no delivery panel or retry control before any decision');

    await page.getByRole('button', { name: 'Review', exact: true }).first().click();
    await page.locator('#professor-decision-comment').fill('Documentation is insufficient.');
    const decisionAt = backend.state.requests.length;
    await page.getByRole('button', { name: 'Disapprove' }).click();

    await panel().getByText('Email not delivered').waitFor({ timeout: 15000 });
    assert.equal(await panel().getByRole('button', { name: 'Retry student email' }).count(), 1);
    assert.equal(await page.locator('#professor-decision-comment').count(), 0, 'the letter detail was closed');
    assert.equal(await page.getByRole('button', { name: 'Review', exact: true }).count(), 0, 'the letter left the queue');
    const after = backend.state.requests.slice(decisionAt);
    assert.equal(after.some((r) => r.query.action === 'professor-letters' && r.query.letterId === letterId), false,
      'the UI never re-reads the disapproved letter');
    assert.equal(after.some((r) => r.query.action === 'professor-identity' && r.query.letterId === letterId), false);
    assert.equal(backend.state.attempts, 1);

    // Full reload: nothing survives in memory; the retry must come back from the "database".
    await page.close();
    ({ page, errors } = await openApp(browser, app, backend, { role: 'professor' }));
    await panel().getByText('Email not delivered').waitFor({ timeout: 15000 });
    assert.equal(await panel().getByRole('button', { name: 'Retry student email' }).count(), 1, 'retry is restored after reload (Overview)');
    // The same state is shown on the "Letters for review" screen.
    await page.getByRole('button', { name: /Letters for review/ }).click();
    await panel().getByText('Email not delivered').waitFor({ timeout: 15000 });
    const retry = panel().getByRole('button', { name: 'Retry student email' });
    assert.equal(await retry.count(), 1, 'retry is restored after reload (Letters for review)');

    await retry.click();
    await panel().waitFor({ state: 'detached', timeout: 15000 });
    assert.equal(backend.state.attempts, 2);
    assert.equal(backend.state.delivery, 'sent');
    const notifies = backend.state.requests.filter((r) => r.path === '/api/notify-student-decision');
    assert.equal(notifies.length, 2);
    assert.ok(notifies.every((r) => r.body.letterId === letterId && r.auth === 'Bearer browser-test-token'));

    // After another reload there is nothing left to retry.
    await page.reload();
    await page.getByText('Browser Test User').first().waitFor({ timeout: 15000 }).catch(() => {});
    await page.waitForLoadState('networkidle');
    assert.equal(await panel().count(), 0);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('a Student never gets Professor delivery controls and never calls the Professor endpoint', {
  skip: missing.length ? `unavailable: ${missing.join(', ')}` : false,
  timeout: 120000,
}, async () => {
  const app = await buildApp();
  const browser = await (playwright.chromium ?? playwright.default.chromium).launch();
  try {
    const backend = makeBackend({ role: 'student' });
    const { page } = await openApp(browser, app, backend, { role: 'student' });
    await page.waitForLoadState('networkidle');
    assert.ok(backend.state.requests.some((r) => r.query.action === 'profile'), 'the student session loaded');
    assert.equal(await page.getByRole('region', { name: 'Student email delivery' }).count(), 0);
    assert.equal(backend.state.requests.some((r) => r.query.action === 'professor-notifications'), false);
  } finally {
    await browser.close();
  }
});

test('Professor: after approving, the letter stays readable and its failed e-mail is retryable from the letter after a reload', {
  skip: missing.length ? `unavailable: ${missing.join(', ')}` : false,
  timeout: 120000,
}, async () => {
  const app = await buildApp();
  const browser = await (playwright.chromium ?? playwright.default.chromium).launch();
  try {
    const backend = makeBackend({ role: 'professor' });
    let { page, errors } = await openApp(browser, app, backend, { role: 'professor' });
    await page.getByRole('button', { name: 'Review', exact: true }).first().click();
    await page.locator('#professor-decision-comment').fill('Approved.');
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    await page.getByText('Your final decision is recorded and cannot be changed.').waitFor({ timeout: 15000 });
    assert.equal(backend.state.letter.status, 'approved');
    assert.equal(backend.state.delivery, 'failed');

    await page.close();
    ({ page, errors } = await openApp(browser, app, backend, { role: 'professor' }));
    await page.getByRole('button', { name: 'Details', exact: true }).first().click();
    const modalRetry = page.locator('.modal-actions').getByRole('button', { name: 'Retry student email' });
    await modalRetry.waitFor({ timeout: 15000 });
    assert.equal(await page.locator('#professor-decision-comment').count(), 0, 'no second decision is offered');
    await modalRetry.click();
    await modalRetry.waitFor({ state: 'detached', timeout: 15000 });
    assert.equal(backend.state.delivery, 'sent');
    assert.equal(backend.state.attempts, 2);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

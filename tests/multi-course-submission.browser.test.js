// REAL-BROWSER tests (Chromium via Playwright) of the multi-course submission screens.
// Real React components; Supabase auth and /api/* are mocked (tests/browser/), so these prove
// UI behaviour and request shapes. Server/database rules are covered by the API and real-PG tests.
// Skipped (reported as skipped) when Playwright or esbuild is unavailable.
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildEntries, json, launch, missingTools, openPage } from './browser/harness.js';

const skip = missingTools.length ? `unavailable: ${missingTools.join(', ')}` : false;
const programId = '22222222-2222-4222-8222-222222222222';
let filesPromise;
const files = () => (filesPromise ||= buildEntries({ main: 'src/main.jsx' }));

function recorder(handler) {
  const requests = [];
  return {
    requests,
    api: async (route, request) => {
      const url = new URL(request.url());
      const body = request.postDataJSON?.() ?? null;
      requests.push({ method: request.method(), path: url.pathname, query: Object.fromEntries(url.searchParams), body });
      return handler(route, { url, body, action: url.searchParams.get('action') || body?.action });
    },
  };
}

const courses = [
  { id: 'off-1', course_code: 'IT101', course_name: 'Programming', section: 'A', professor_id: 'p1', professor_name: 'Professor One', program_id: programId },
  { id: 'off-2', course_code: 'IT102', course_name: 'Networks', section: 'A', professor_id: 'p2', professor_name: 'Professor Two', program_id: programId },
  { id: 'off-3', course_code: 'IT103', course_name: 'Security', section: 'A', professor_id: 'p3', professor_name: 'Professor Three', program_id: programId },
];

test('Student: one form submits the same absence for several courses, each with its own Professor', { skip, timeout: 120000 }, async () => {
  const browser = await launch();
  try {
    const backend = recorder((route, { url, action, body }) => {
      if (url.pathname !== '/api/secure-data') return json(route, 400, { error: 'unexpected' });
      if (action === 'profile') return json(route, 200, { id: 's1', role: 'student', full_name: 'Ana Cruz', student_number: '2026-0001', program_id: programId, program: 'BS Information Technology' });
      if (action === 'student-course-options') return json(route, 200, courses);
      if (action === 'create-student-submission') {
        return json(route, 201, { submission_id: 'sub-1', letters: body.courses.map((course, index) => ({ id: `l${index + 1}`, course_id: course.courseId, recipient_professor_id: course.professorId, status: 'pending', submission_id: 'sub-1' })) });
      }
      return json(route, 200, []);
    });
    const { page, errors } = await openPage(browser, { files: await files(), pages: { '/': 'main' }, api: backend.api, fake: { userId: 's1', tables: {} }, url: 'http://app.test/' });
    await page.getByRole('button', { name: /New excuse letter/ }).first().click();
    await page.locator('#course-key').waitFor({ timeout: 15000 });
    assert.equal(await page.getByRole('button', { name: '+ Add another course' }).count(), 0, 'offered only after the first course is chosen');

    await page.locator('#course-key').selectOption({ label: 'IT101 · Programming' });
    await page.getByRole('button', { name: '+ Add another course' }).click();
    const secondOptions = await page.locator('#extra-course-key-0 option').allTextContents();
    assert.deepEqual(secondOptions.slice(1), ['IT102 · Networks', 'IT103 · Security'], 'an already chosen course is not offered again');
    await page.locator('#extra-course-key-0').selectOption({ label: 'IT102 · Networks' });
    assert.equal(await page.locator('#extra-professor-0').inputValue(), 'off-2', 'single Professor auto-selected for the added course');

    await page.getByRole('button', { name: '+ Add another course' }).click();
    await page.getByRole('button', { name: 'Remove this course' }).nth(1).click();
    assert.equal(await page.locator('#extra-course-key-1').count(), 0, 'an added row can be removed');

    await page.fill('#student-section', 'IT 2A');
    await page.fill('#absence-start', '2026-12-09');
    await page.fill('#absence-end', '2026-12-10');
    await page.locator('textarea[name="reason"]').fill('Fever');
    await page.fill('#parent-guardian-phone', '0917 000 0000');
    await page.getByRole('button', { name: 'Submit excuse letter' }).click();
    await page.getByText('Your excuse letter was submitted for 2 courses.').waitFor({ timeout: 15000 });

    const create = backend.requests.find((r) => r.body?.action === 'create-student-submission');
    assert.deepEqual(create.body.courses, [{ courseId: 'off-1', professorId: 'p1' }, { courseId: 'off-2', professorId: 'p2' }]);
    assert.equal(create.body.studentSection, 'IT 2A');
    assert.equal(create.body.reason, 'Fever');
    assert.equal(backend.requests.some((r) => r.body?.action === 'create-student-letter'), false, 'not sent as single letters');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('Student: a single course still uses the original single-letter path', { skip, timeout: 120000 }, async () => {
  const browser = await launch();
  try {
    const backend = recorder((route, { url, action }) => {
      if (url.pathname !== '/api/secure-data') return json(route, 400, { error: 'unexpected' });
      if (action === 'profile') return json(route, 200, { id: 's1', role: 'student', full_name: 'Ana Cruz', student_number: '2026-0001', program_id: programId, program: 'BS Information Technology' });
      if (action === 'student-course-options') return json(route, 200, courses);
      if (action === 'create-student-letter') return json(route, 201, { id: 'l1', status: 'pending' });
      return json(route, 200, []);
    });
    const { page, errors } = await openPage(browser, { files: await files(), pages: { '/': 'main' }, api: backend.api, fake: { userId: 's1', tables: {} }, url: 'http://app.test/' });
    await page.getByRole('button', { name: /New excuse letter/ }).first().click();
    await page.locator('#course-key').selectOption({ label: 'IT103 · Security' });
    await page.fill('#student-section', 'IT 2A');
    await page.fill('#absence-start', '2026-12-09');
    await page.fill('#absence-end', '2026-12-09');
    await page.locator('textarea[name="reason"]').fill('Fever');
    await page.fill('#parent-guardian-phone', '0917');
    await page.getByRole('button', { name: 'Submit excuse letter' }).click();
    await page.waitForFunction(() => true);
    await page.getByText(/submitted for review/).waitFor({ timeout: 15000 });
    assert.equal(backend.requests.filter((r) => r.body?.action === 'create-student-letter').length, 1);
    assert.equal(backend.requests.some((r) => r.body?.action === 'create-student-submission'), false);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test('Dean: a multi-course submission is shown as one decision covering all its pending courses', { skip, timeout: 120000 }, async () => {
  const browser = await launch();
  try {
    const letter = (id, code) => ({
      id, status: 'pending', submission_id: 'sub-1', submitted_at: '2026-12-08T01:00:00Z',
      absence_start: '2026-12-09', absence_end: '2026-12-10', reason: 'Fever', student_section: 'IT 2A',
      student: { full_name: 'Ana Cruz', student_number: '2026-0001', program: 'BS Information Technology' },
      course: { course_code: code, course_name: code, professor: { full_name: 'Prof' } },
      contact: { parent_guardian_phone: '0917' }, final_reviewer: 'dean', statusEvents: [], evidence: [],
    });
    const letters = [letter('l1', 'IT101'), letter('l2', 'IT102'), { ...letter('l9', 'IT109'), submission_id: null }];
    const backend = recorder((route, { url, action, body, ...rest }) => {
      if (url.pathname === '/api/notify-student-decision') return json(route, 200, { sent: true });
      if (url.pathname !== '/api/secure-data') return json(route, 400, { error: 'unexpected' });
      if (action === 'profile') return json(route, 200, { id: 'd1', role: 'dean', full_name: 'Dean One' });
      if (action === 'dean-letters') {
        const id = url.searchParams.get('letterId');
        return json(route, 200, id ? letters.find((item) => item.id === id) : letters);
      }
      if (action === 'decide-letter') {
        for (const item of letters) if (item.submission_id === 'sub-1') item.status = 'dean_approved';
        return json(route, 200, { id: body.letterId, status: 'dean_approved', submission_id: 'sub-1', letters: [{ id: 'l1', status: 'dean_approved' }, { id: 'l2', status: 'dean_approved' }] });
      }
      return json(route, 200, []);
    });
    const { page, errors } = await openPage(browser, { files: await files(), pages: { '/': 'main' }, api: backend.api, fake: { userId: 'd1', tables: { profiles: [{ role: 'dean' }] } }, url: 'http://app.test/' });
    await page.getByRole('button', { name: /^Review$/ }).first().waitFor({ timeout: 15000 }).catch(() => {});
    const reviewButtons = page.getByRole('button', { name: 'Review', exact: true });
    await reviewButtons.first().waitFor({ timeout: 15000 });
    await reviewButtons.first().click();
    const note = page.getByRole('note');
    await note.waitFor({ timeout: 15000 });
    assert.match(await note.textContent(), /Multi-course submission \(2 courses: IT101, IT102\)/);
    assert.match(await note.textContent(), /applies to every course/);

    page.removeAllListeners('dialog');
    let confirmText = '';
    page.on('dialog', (dialog) => { confirmText = dialog.message(); dialog.accept(); });
    await page.getByRole('button', { name: 'Approve', exact: true }).click();
    await page.getByText(/Submission approved\. Each of its 2 courses was sent to its own Professor/).waitFor({ timeout: 15000 });
    assert.match(confirmText, /this submission \(2 courses\)/);
    const decide = backend.requests.filter((r) => r.body?.action === 'decide-letter');
    assert.equal(decide.length, 1, 'one request decides the whole submission');
    assert.equal(backend.requests.some((r) => r.path === '/api/notify-student-decision'), false, 'approval is intermediate: no student email');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

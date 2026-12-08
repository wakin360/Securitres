// Multi-course submission API tests with MOCKED Supabase clients (no database, no network).
// The database rules are proven separately by supabase/tests/multi_course_submissions.pg.sql.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { decryptText } from '../api/_lib/secure-data.js';
import {
  handleDeanDecision,
  handleShareSubmissionEvidence,
  handleStudentSubmission,
} from '../api/secure-data.js';

const studentId = '55555555-5555-4555-8555-555555555555';
const deanId = '33333333-3333-4333-8333-333333333333';
const courseA = '66666666-6666-4666-8666-666666666661';
const courseB = '66666666-6666-4666-8666-666666666662';
const profA = '11111111-1111-4111-8111-111111111111';
const profB = '22222222-2222-4222-8222-222222222222';
const submissionId = '77777777-7777-4777-8777-777777777777';
const letter1 = '44444444-4444-4444-8444-444444444441';
const letter2 = '44444444-4444-4444-8444-444444444442';
const letter3 = '44444444-4444-4444-8444-444444444443';
const evidenceId = '88888888-8888-4888-8888-888888888888';

async function withKeys(run) {
  const names = ['VERCEL_ENV', 'NODE_ENV', 'SECURITRES_ENCRYPTION_CONTEXT', 'SECURITRES_ENCRYPTION_MODE', 'SECURITRES_KEK_ACTIVE_VERSION', 'SECURITRES_KEK_V1_B64URL'];
  const previous = new Map(names.map((name) => [name, process.env[name]]));
  delete process.env.VERCEL_ENV;
  delete process.env.SECURITRES_ENCRYPTION_CONTEXT;
  process.env.NODE_ENV = 'test';
  process.env.SECURITRES_ENCRYPTION_MODE = 'legacy';
  process.env.SECURITRES_KEK_ACTIVE_VERSION = '1';
  process.env.SECURITRES_KEK_V1_B64URL = randomBytes(32).toString('base64url');
  try { await run(); } finally {
    for (const [name, value] of previous) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  }
}

// Minimal PostgREST-like fake: eq/neq/in filters over in-memory tables, records rpc and storage calls.
function makeClient({ tables = {}, rpc = {} } = {}) {
  const calls = { rpc: [], copy: [] };
  const client = {
    calls,
    rpc: async (name, args) => {
      calls.rpc.push({ name, args });
      const handler = rpc[name];
      return typeof handler === 'function' ? handler(args) : (handler || { data: null, error: null });
    },
    from(table) {
      const filters = [];
      const builder = {
        select: () => builder,
        eq: (column, value) => { filters.push((row) => row[column] === value); return builder; },
        neq: (column, value) => { filters.push((row) => row[column] !== value); return builder; },
        in: (column, values) => { filters.push((row) => values.includes(row[column])); return builder; },
        order: () => builder,
        maybeSingle: async () => ({ data: (tables[table] || []).filter((row) => filters.every((f) => f(row)))[0] ?? null, error: null }),
        then: (resolve) => Promise.resolve({ data: (tables[table] || []).filter((row) => filters.every((f) => f(row))), error: null }).then(resolve),
      };
      return builder;
    },
    storage: { from: (bucket) => ({ copy: async (from, to) => { calls.copy.push({ bucket, from, to }); return { data: {}, error: null }; } }) },
  };
  return client;
}

const student = { id: studentId, role: 'student' };
const dean = { id: deanId, role: 'dean' };
const shared = { studentSection: 'IT 2A', absenceStart: '2026-12-09', absenceEnd: '2026-12-10', reason: 'Fever', parentGuardianPhone: '0917 000 0000' };

test('submission: one encrypted letter per course, each envelope bound to its own letter', async () => {
  await withKeys(async () => {
    let sent;
    const client = makeClient({ rpc: { create_student_excuse_submission_encrypted: (args) => {
      sent = args;
      return { data: args.p_letters.map((item) => ({ id: item.letter_id, course_id: item.course_id, recipient_professor_id: item.professor_id, status: 'pending' })).reverse(), error: null };
    } } });
    const result = await handleStudentSubmission({ ...shared, courses: [{ courseId: courseA, professorId: profA }, { courseId: courseB, professorId: profB }] }, client, { id: studentId }, student);

    assert.equal(sent.p_student_id, studentId, 'the Student id comes from the session, never the body');
    assert.equal(sent.p_student_section, 'IT 2A');
    assert.equal(sent.p_letters.length, 2);
    assert.notEqual(sent.p_letters[0].letter_id, sent.p_letters[1].letter_id);
    for (const item of sent.p_letters) {
      assert.equal(decryptText(item.reason_envelope, null, 'excuse_letters', item.letter_id, 'reason'), 'Fever');
      assert.equal(decryptText(item.parent_guardian_phone_envelope, null, 'excuse_letter_contacts', item.letter_id, 'parent_guardian_phone'), '0917 000 0000');
    }
    const other = sent.p_letters[1];
    assert.throws(() => decryptText(sent.p_letters[0].reason_envelope, null, 'excuse_letters', other.letter_id, 'reason'),
      'an envelope cannot be replayed on another letter');
    assert.deepEqual(result.letters.map((letter) => letter.course_id), [courseA, courseB], 'returned in the order chosen');
    assert.ok(result.letters.every((letter) => letter.submission_id === result.submission_id));
    assert.equal(JSON.stringify(sent).includes('Fever'), false, 'no plaintext reaches the database');
  });
});

test('submission: invalid course lists are rejected before anything is encrypted or sent', async () => {
  for (const [label, courses] of [
    ['one course', [{ courseId: courseA, professorId: profA }]],
    ['duplicate course', [{ courseId: courseA, professorId: profA }, { courseId: courseA, professorId: profA }]],
    ['nine courses', Array.from({ length: 9 }, (_, index) => ({ courseId: `66666666-6666-4666-8666-66666666666${index}`, professorId: profA }))],
    ['missing Professor', [{ courseId: courseA, professorId: profA }, { courseId: courseB }]],
    ['not an array', 'x'],
  ]) {
    const client = makeClient();
    await assert.rejects(() => handleStudentSubmission({ ...shared, courses }, client, { id: studentId }, student),
      (error) => error.status === 400, label);
    assert.equal(client.calls.rpc.length, 0, label);
  }
  await assert.rejects(() => handleStudentSubmission({ ...shared, courses: [{ courseId: courseA, professorId: profA }, { courseId: courseB, professorId: profB }] }, makeClient(), { id: deanId }, dean),
    (error) => error.status === 403, 'only Students submit');
});

test('submission: a database refusal for any course is reported and nothing is half-created', async () => {
  await withKeys(async () => {
    const client = makeClient({ rpc: { create_student_excuse_submission_encrypted: { data: null, error: { code: '42501' } } } });
    await assert.rejects(() => handleStudentSubmission({ ...shared, courses: [{ courseId: courseA, professorId: profA }, { courseId: courseB, professorId: profB }] }, client, { id: studentId }, student),
      (error) => error.status === 403 && /Nothing was submitted/.test(error.message));
  });
});

test('evidence: one upload is copied to every other pending letter of the submission, re-encrypted per copy, idempotently', async () => {
  await withKeys(async () => {
    const { encryptText } = await import('../api/_lib/secure-data.js');
    const sourcePath = `${studentId}/${letter1}/aaaa.pdf`;
    const tables = {
      excuse_evidence: [{ id: evidenceId, letter_id: letter1, storage_path: sourcePath, original_filename: null,
        original_filename_envelope: encryptText('medical-note.pdf', 'excuse_evidence', evidenceId, 'original_filename'), mime_type: 'application/pdf', size_bytes: 1000 }],
      excuse_letters: [
        { id: letter1, student_id: studentId, submission_id: submissionId, status: 'pending', course_id: courseA, recipient_professor_id: profA },
        { id: letter2, student_id: studentId, submission_id: submissionId, status: 'pending', course_id: courseB, recipient_professor_id: profB },
        { id: letter3, student_id: studentId, submission_id: submissionId, status: 'dean_approved', course_id: 'c3', recipient_professor_id: profB },
      ],
    };
    const client = makeClient({ tables, rpc: { create_student_evidence_record_encrypted: (args) => {
      tables.excuse_evidence.push({ id: args.p_evidence_id, letter_id: args.p_letter_id, storage_path: args.p_storage_path });
      return { data: [{}], error: null };
    } } });
    const first = await handleShareSubmissionEvidence({ evidenceId }, client, { id: studentId }, student);
    assert.deepEqual(first, { shared: 1 }, 'only the other PENDING letter receives a copy');
    assert.deepEqual(client.calls.copy, [{ bucket: 'excuse-evidence', from: sourcePath, to: `${studentId}/${letter2}/${evidenceId}.pdf` }]);
    const record = client.calls.rpc.find((call) => call.name === 'create_student_evidence_record_encrypted').args;
    assert.equal(record.p_letter_id, letter2);
    assert.equal(record.p_student_id, studentId);
    assert.notEqual(record.p_evidence_id, evidenceId);
    assert.equal(decryptText(record.p_original_filename_envelope, null, 'excuse_evidence', record.p_evidence_id, 'original_filename'), 'medical-note.pdf');

    const second = await handleShareSubmissionEvidence({ evidenceId }, client, { id: studentId }, student);
    assert.deepEqual(second, { shared: 0 }, 'a retry does not create duplicates');
    assert.equal(client.calls.copy.length, 1);
  });
});

test('evidence: another Student\'s file, or a letter outside a submission, cannot be shared', async () => {
  const tables = {
    excuse_evidence: [{ id: evidenceId, letter_id: letter1, storage_path: 'x/y/z.pdf', mime_type: 'application/pdf', size_bytes: 1 }],
    excuse_letters: [{ id: letter1, student_id: 'someone-else', submission_id: submissionId, status: 'pending' }],
  };
  await assert.rejects(() => handleShareSubmissionEvidence({ evidenceId }, makeClient({ tables }), { id: studentId }, student),
    (error) => error.status === 404);
  tables.excuse_letters[0].student_id = studentId;
  tables.excuse_letters[0].submission_id = null;
  await assert.rejects(() => handleShareSubmissionEvidence({ evidenceId }, makeClient({ tables }), { id: studentId }, student),
    (error) => error.status === 409);
});

test('Dean: deciding any letter of a pending submission decides every pending course together', async () => {
  await withKeys(async () => {
    const tables = { excuse_letters: [
      { id: letter1, submission_id: submissionId, status: 'pending' },
      { id: letter2, submission_id: submissionId, status: 'pending' },
      { id: letter3, submission_id: submissionId, status: 'disapproved' },
    ] };
    let sent;
    const client = makeClient({ tables, rpc: { decide_excuse_submission_encrypted: (args) => {
      sent = args;
      return { data: args.p_items.map((item) => ({ id: item.letter_id, status: 'dean_approved', decided_at: '2026-12-08T00:00:00Z' })), error: null };
    } } });
    const result = await handleDeanDecision({ letterId: letter2, decision: 'approved', comment: 'Valid' }, client, { id: deanId }, dean);
    assert.equal(sent.p_dean_id, deanId);
    assert.equal(sent.p_submission_id, submissionId);
    assert.deepEqual(sent.p_items.map((item) => item.letter_id).sort(), [letter1, letter2], 'only the still-pending courses');
    for (const item of sent.p_items) {
      assert.equal(decryptText(item.dean_comment_envelope, null, 'excuse_letters', item.letter_id, 'dean_comment'), 'Valid');
      assert.equal(decryptText(item.event_comment_envelope, null, 'letter_status_events', item.event_id, 'comment'), 'Valid');
    }
    assert.equal(new Set(sent.p_items.map((item) => item.event_id)).size, 2, 'one audit event per letter');
    assert.equal(result.id, letter2);
    assert.equal(result.status, 'dean_approved');
    assert.equal(result.letters.length, 2);
    assert.equal(client.calls.rpc.some((call) => call.name === 'decide_excuse_letter_encrypted'), false);
  });
});

test('Dean: authorization and stale-data refusals map to 404 and 409', async () => {
  await withKeys(async () => {
    const tables = { excuse_letters: [{ id: letter1, submission_id: submissionId, status: 'pending' }] };
    await assert.rejects(() => handleDeanDecision({ letterId: letter1, decision: 'approved' },
      makeClient({ tables, rpc: { decide_excuse_submission_encrypted: { data: null, error: { code: '42501' } } } }), { id: deanId }, dean),
    (error) => error.status === 404);
    await assert.rejects(() => handleDeanDecision({ letterId: letter1, decision: 'approved' },
      makeClient({ tables, rpc: { decide_excuse_submission_encrypted: { data: null, error: { code: 'P0001', message: 'The submission changed since it was loaded.' } } } }), { id: deanId }, dean),
    (error) => error.status === 409 && /Reload/.test(error.message));
  });
});

test('Dean: a single-course letter still uses the single-letter decision', async () => {
  await withKeys(async () => {
    const tables = { excuse_letters: [{ id: letter1, submission_id: null, status: 'pending' }] };
    const client = makeClient({ tables, rpc: { decide_excuse_letter_encrypted: { data: [{ id: letter1, status: 'disapproved' }], error: null } } });
    await handleDeanDecision({ letterId: letter1, decision: 'disapproved' }, client, { id: deanId }, dean);
    assert.deepEqual(client.calls.rpc.map((call) => call.name), ['decide_excuse_letter_encrypted']);
  });
});

test('wiring: form adds courses, submit uses the submission path, Dean sees the submission note', async () => {
  const app = await readFile(new URL('../src/App.jsx', import.meta.url), 'utf8');
  const service = await readFile(new URL('../src/services/studentLetters.js', import.meta.url), 'utf8');
  assert.match(app, /\+ Add another course/);
  assert.match(app, /if \(selections\.length > 1\) \{\s*const submission = await createStudentSubmissionWithEvidence\(/);
  assert.match(app, /Multi-course submission \(\{courses\.length\} courses/);
  assert.match(service, /postSecureData\('create-student-submission'/);
  assert.match(service, /postSecureData\('share-submission-evidence', \{ evidenceId: evidence\.id \}\)/);
});

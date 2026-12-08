import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { ApiError, professorMayViewLetter } from '../api/_lib/secure-data.js';
import {
  getProfessorLetters,
  getProfessorNotificationDeliveries,
  handleDeanDecision,
  handleProfessorDecision,
} from '../api/secure-data.js';

const migration = await readFile(
  new URL('../supabase/migrations/20261206162521_two_stage_excuse_letter_approval.sql', import.meta.url),
  'utf8',
);
const notifyApi = await readFile(new URL('../api/notify-student-decision.js', import.meta.url), 'utf8');
const secureDataApi = await readFile(new URL('../api/secure-data.js', import.meta.url), 'utf8');
const professorService = await readFile(new URL('../src/services/professorLetters.js', import.meta.url), 'utf8');
const app = await readFile(new URL('../src/App.jsx', import.meta.url), 'utf8');

const professorId = '11111111-1111-4111-8111-111111111111';
const otherProfessorId = '22222222-2222-4222-8222-222222222222';
const deanId = '33333333-3333-4333-8333-333333333333';
const letterId = '44444444-4444-4444-8444-444444444444';
const course = { id: 'course-a', professor_id: professorId, course_code: 'CS101', course_name: 'Programming', section: 'A' };

const encryptionEnvironmentNames = [
  'VERCEL_ENV',
  'NODE_ENV',
  'SECURITRES_ENCRYPTION_CONTEXT',
  'SECURITRES_ENCRYPTION_MODE',
  'SECURITRES_KEK_ACTIVE_VERSION',
  'SECURITRES_KEK_V1_B64URL',
];

async function withTestEncryptionKey(run) {
  const previous = new Map(encryptionEnvironmentNames.map((name) => [name, process.env[name]]));
  delete process.env.VERCEL_ENV;
  delete process.env.SECURITRES_ENCRYPTION_CONTEXT;
  process.env.NODE_ENV = 'test';
  process.env.SECURITRES_ENCRYPTION_MODE = 'legacy';
  process.env.SECURITRES_KEK_ACTIVE_VERSION = '1';
  process.env.SECURITRES_KEK_V1_B64URL = randomBytes(32).toString('base64url');
  try {
    await run();
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

function makeLetter(id, status, overrides = {}) {
  return {
    id,
    course_id: course.id,
    recipient_professor_id: professorId,
    absence_start: '2026-10-10',
    absence_end: '2026-10-11',
    reason: 'Medical appointment',
    status,
    submitted_at: '2026-10-12T10:00:00Z',
    decided_at: '2026-10-13T10:00:00Z',
    professor_decided_by: null,
    professor_decided_at: null,
    course: { id: course.id, course_code: course.course_code, course_name: course.course_name, section: course.section },
    ...overrides,
  };
}

function makeProfessorApiClient({ letters, courses = [course], notifications = [] }) {
  const tables = [];
  const selections = [];
  return {
    tables,
    selections,
    from(table) {
      tables.push(table);
      const request = { selection: '', filters: [], inFilters: [], range: null, limit: null, orders: [] };
      const builder = {
        select(selection) { request.selection = selection; selections.push({ table, selection }); return builder; },
        limit(count) { request.limit = count; return builder; },
        eq(column, value) { request.filters.push({ column, value }); return builder; },
        in(column, values) { request.inFilters.push({ column, values }); return builder; },
        order(column, options = {}) { request.orders.push({ column, ascending: options.ascending !== false }); return builder; },
        range(from, to) { request.range = [from, to]; return builder; },
        maybeSingle() { return execute().then(({ data, error }) => ({ data: data?.[0] ?? null, error })); },
        single() { return execute().then(({ data, error }) => ({ data: data?.[0] ?? null, error })); },
        then(resolve, reject) { return execute().then(resolve, reject); },
      };
      async function execute() {
        let rows = table === 'course_offerings' ? courses
          : table === 'excuse_letters' ? letters
            : table === 'student_decision_notifications' ? notifications : [];
        rows = rows.filter((row) => request.filters.every(({ column, value }) => row[column] === value));
        rows = rows.filter((row) => request.inFilters.every(({ column, values }) => values.includes(row[column])));
        for (const { column, ascending } of [...request.orders].reverse()) {
          rows = [...rows].sort((left, right) => {
            const l = left[column] ?? ''; const r = right[column] ?? '';
            return (l < r ? -1 : l > r ? 1 : 0) * (ascending ? 1 : -1);
          });
        }
        if (request.range) rows = rows.slice(request.range[0], request.range[1] + 1);
        if (request.limit !== null) rows = rows.slice(0, request.limit);
        rows = rows.map((row) => {
          const projected = { ...row };
          if (!request.selection.includes('contact:')) delete projected.contact;
          if (!request.selection.includes('course:')) delete projected.course;
          return projected;
        });
        return { data: rows, error: null };
      }
      return builder;
    },
  };
}

function makeRpcClient(result) {
  const calls = [];
  return {
    calls,
    client: {
      rpc: async (name, args) => {
        calls.push({ name, args });
        return result;
      },
      // Single-course letters: the grouping lookup finds no submission.
      from: () => {
        const builder = { select: () => builder, eq: () => builder, maybeSingle: async () => ({ data: null, error: null }) };
        return builder;
      },
    },
  };
}

// --- Professor visibility: Dean rejection skips Professor review ------------------------

test('a disapproved letter is never visible to any Professor; Dean-approved and approved letters are', () => {
  assert.equal(professorMayViewLetter({ status: 'pending' }), false);
  assert.equal(professorMayViewLetter({ status: 'disapproved', professor_decided_by: null }), false, 'Dean rejection');
  assert.equal(professorMayViewLetter({ status: 'disapproved', professor_decided_by: professorId }), false, 'Professor disapproval: access is lost');
  assert.equal(professorMayViewLetter({ status: 'dean_approved' }), true);
  assert.equal(professorMayViewLetter({ status: 'approved', professor_decided_by: professorId }), true);
  assert.equal(professorMayViewLetter({ status: 'approved', professor_decided_by: null }), true, 'legacy single-stage approvals stay visible');
  assert.equal(professorMayViewLetter(undefined), false);
});

test('Professor queue lists Dean-approved and approved letters; pending and ALL disapproved letters are excluded', async () => {
  await withTestEncryptionKey(async () => {
    const letters = [
      makeLetter('awaiting', 'dean_approved'),
      makeLetter('final-approved', 'approved', { professor_decided_by: professorId }),
      makeLetter('legacy-approved', 'approved'),
      makeLetter('professor-rejected', 'disapproved', { professor_decided_by: professorId }),
      makeLetter('dean-rejected', 'disapproved'),
      makeLetter('still-pending', 'pending'),
      makeLetter('other-professor', 'dean_approved', { recipient_professor_id: otherProfessorId }),
    ];
    const client = makeProfessorApiClient({ letters });
    const result = await getProfessorLetters(client, professorId);

    assert.deepEqual(result.map((letter) => letter.id).sort(), ['awaiting', 'final-approved', 'legacy-approved']);
    assert.equal(
      client.selections.some(({ selection }) => selection.includes('professor_decided_by')),
      false,
      'the Professor queue never asks for (or leaks) who decided: that column is not even selected',
    );
  });
});

test('a Professor-disapproved letter returns 404 to its former recipient (list, detail, evidence, identity all use the same check)', async () => {
  await withTestEncryptionKey(async () => {
    const letters = [makeLetter(letterId, 'disapproved', { professor_decided_by: professorId, professor_decided_at: '2026-10-14T10:00:00Z' })];
    await assert.rejects(
      () => getProfessorLetters(makeProfessorApiClient({ letters }), professorId, letterId),
      (error) => error instanceof ApiError && error.status === 404,
    );
    await assert.rejects(
      () => getProfessorLetters(makeProfessorApiClient({ letters }), otherProfessorId, letterId),
      (error) => error instanceof ApiError && error.status === 404,
    );
    assert.deepEqual(await getProfessorLetters(makeProfessorApiClient({ letters }), professorId), []);
  });
});

test('a Dean-rejected, pending, or foreign letter returns 404 to the Professor detail endpoint', async () => {
  await withTestEncryptionKey(async () => {
    const letters = [
      makeLetter('dean-rejected', 'disapproved'),
      makeLetter('still-pending', 'pending'),
      makeLetter('other-professor', 'dean_approved', { recipient_professor_id: otherProfessorId }),
    ];
    for (const id of ['dean-rejected', 'still-pending', 'other-professor']) {
      await assert.rejects(
        getProfessorLetters(makeProfessorApiClient({ letters }), professorId, id),
        (error) => error instanceof ApiError && error.status === 404,
        id,
      );
    }
  });
});

test('the assigned Professor can open a letter awaiting their decision', async () => {
  await withTestEncryptionKey(async () => {
    const letters = [makeLetter('awaiting', 'dean_approved')];
    const result = await getProfessorLetters(makeProfessorApiClient({ letters }), professorId, 'awaiting');
    assert.equal(result.status, 'dean_approved');
  });
});

// --- Course reassignment after Dean approval ---------------------------------------------------

const reassignedCourse = { ...course, professor_id: otherProfessorId };

test('after the course is reassigned, the original recipient keeps the list and detail access', async () => {
  await withTestEncryptionKey(async () => {
    const letters = [
      makeLetter('routed-before-reassignment', 'dean_approved'),
      makeLetter('decided-before-reassignment', 'approved', { professor_decided_by: professorId }),
    ];
    const client = makeProfessorApiClient({ letters, courses: [reassignedCourse] });

    const list = await getProfessorLetters(client, professorId);
    assert.deepEqual(list.map((letter) => letter.id).sort(), ['decided-before-reassignment', 'routed-before-reassignment']);

    const detail = await getProfessorLetters(client, professorId, 'routed-before-reassignment');
    assert.equal(detail.status, 'dean_approved');
    assert.equal(client.tables.includes('course_offerings'), false);
  });
});

test('after the course is reassigned, the newly assigned Professor cannot list or open the existing letter', async () => {
  await withTestEncryptionKey(async () => {
    const letters = [makeLetter('routed-before-reassignment', 'dean_approved')];
    const client = makeProfessorApiClient({ letters, courses: [reassignedCourse] });

    assert.deepEqual(await getProfessorLetters(client, otherProfessorId), []);
    await assert.rejects(
      getProfessorLetters(client, otherProfessorId, 'routed-before-reassignment'),
      (error) => error instanceof ApiError && error.status === 404,
    );
  });
});

test('Professor letter authorization never consults the current course-offering Professor', async () => {
  await withTestEncryptionKey(async () => {
    const letters = [makeLetter('routed', 'dean_approved')];
    const client = makeProfessorApiClient({ letters, courses: [reassignedCourse] });
    await getProfessorLetters(client, professorId);
    await getProfessorLetters(client, professorId, 'routed');
    assert.equal(client.tables.includes('course_offerings'), false);
  });
});

test('a Dean rejection stays hidden from the original recipient and from the new Professor after reassignment', async () => {
  await withTestEncryptionKey(async () => {
    const letters = [makeLetter('dean-rejected', 'disapproved')];
    const client = makeProfessorApiClient({ letters, courses: [reassignedCourse] });
    for (const id of [professorId, otherProfessorId]) {
      assert.deepEqual(await getProfessorLetters(client, id), []);
      await assert.rejects(
        getProfessorLetters(client, id, 'dean-rejected'),
        (error) => error instanceof ApiError && error.status === 404,
      );
    }
  });
});

// --- Dean stage ----------------------------------------------------------------------------

test('Dean decisions are sent to the stage-one RPC and an unavailable recorded recipient is reported as a conflict', async () => {
  await withTestEncryptionKey(async () => {
    const { client, calls } = makeRpcClient({ data: [{ id: letterId, status: 'dean_approved' }], error: null });
    const result = await handleDeanDecision(
      { letterId, decision: 'approved', comment: 'Looks valid' },
      client,
      { id: deanId },
      { role: 'dean' },
    );
    assert.equal(result.status, 'dean_approved');
    assert.equal(calls[0].name, 'decide_excuse_letter_encrypted');
    assert.equal(calls[0].args.p_dean_id, deanId);

    const unavailable = makeRpcClient({
      data: null,
      error: { code: 'P0001', message: 'The recorded Professor for this letter is unavailable.' },
    });
    await assert.rejects(
      handleDeanDecision({ letterId, decision: 'approved' }, unavailable.client, { id: deanId }, { role: 'dean' }),
      (error) => error instanceof ApiError && error.status === 409,
    );
  });
});

// --- Professor stage ----------------------------------------------------------------------------

test('a Professor decision uses the authenticated Professor, never a client-supplied ID, and encrypts the comment', async () => {
  await withTestEncryptionKey(async () => {
    const { client, calls } = makeRpcClient({ data: [{ id: letterId, status: 'approved' }], error: null });
    const result = await handleProfessorDecision(
      { letterId, decision: 'approved', comment: 'Verified with clinic', professorId: otherProfessorId },
      client,
      { id: professorId },
      { role: 'professor' },
    );

    assert.equal(result.status, 'approved');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].name, 'decide_excuse_letter_as_professor_encrypted');
    assert.equal(calls[0].args.p_professor_id, professorId);
    assert.equal(calls[0].args.p_letter_id, letterId);
    assert.equal(calls[0].args.p_decision, 'approved');
    assert.ok(calls[0].args.p_professor_comment_envelope);
    assert.ok(calls[0].args.p_event_comment_envelope);
    assert.doesNotMatch(JSON.stringify(calls[0].args), /Verified with clinic/);
  });
});

test('only a Professor can decide at stage two; Deans and Students are refused before any RPC runs', async () => {
  await withTestEncryptionKey(async () => {
    for (const role of ['dean', 'student']) {
      const { client, calls } = makeRpcClient({ data: [], error: null });
      await assert.rejects(
        handleProfessorDecision({ letterId, decision: 'approved' }, client, { id: deanId }, { role }),
        (error) => error instanceof ApiError && error.status === 403,
      );
      assert.equal(calls.length, 0);
    }
  });
});

test('Professor decision rejects invalid input and maps authorization and state errors', async () => {
  await withTestEncryptionKey(async () => {
    const profile = { role: 'professor' };
    const user = { id: professorId };
    const idle = makeRpcClient({ data: [], error: null });
    for (const body of [
      { letterId: 'not-a-uuid', decision: 'approved' },
      { letterId, decision: 'dean_approved' },
      { letterId, decision: 'pending' },
      { letterId },
    ]) {
      await assert.rejects(
        handleProfessorDecision(body, idle.client, user, profile),
        (error) => error instanceof ApiError && error.status === 400,
      );
    }
    assert.equal(idle.calls.length, 0);

    const notAssigned = makeRpcClient({ data: null, error: { code: '42501', message: 'x' } });
    await assert.rejects(
      handleProfessorDecision({ letterId, decision: 'approved' }, notAssigned.client, user, profile),
      (error) => error instanceof ApiError && error.status === 404,
    );

    const alreadyDecided = makeRpcClient({
      data: null,
      error: { code: 'P0001', message: 'Letter was not found or is no longer awaiting Professor review.' },
    });
    await assert.rejects(
      handleProfessorDecision({ letterId, decision: 'disapproved' }, alreadyDecided.client, user, profile),
      (error) => error instanceof ApiError && error.status === 409,
    );
  });
});

// --- Migration -------------------------------------------------------------------------------------

test('migration refuses to run before the recipient-Professor schema exists', () => {
  assert.match(migration, /apply 20261204000000_simplify_academic_workflows\.sql first/);
  assert.match(migration, /column_name = 'recipient_professor_id'/);
});

test('migration adds the intermediate status and keeps Dean and Professor decisions consistent', () => {
  assert.match(migration, /status IN \('pending', 'dean_approved', 'approved', 'disapproved'\)/);
  assert.match(migration, /status = 'dean_approved'[\s\S]*?professor_decided_at IS NULL\s+AND professor_decided_by IS NULL/);
  assert.match(migration, /ADD COLUMN professor_decided_by uuid/);
  assert.match(migration, /professor_comment_envelope jsonb/);
  assert.match(migration, /professor_decision_event_id uuid/);
});

test('status transitions are enforced in the database: Dean rejection is terminal and Professor review requires Dean approval', () => {
  assert.match(migration, /OLD\.status = 'pending' AND NEW\.status IN \('dean_approved', 'disapproved'\)/);
  assert.match(migration, /OLD\.status = 'dean_approved' AND NEW\.status IN \('approved', 'disapproved'\)/);
  assert.match(migration, /A Professor decision cannot be recorded before Dean approval/);
  assert.match(migration, /A recorded decision cannot be changed/);
  assert.match(migration, /CREATE TRIGGER excuse_letters_enforce_status_transition\s+BEFORE UPDATE ON public\.excuse_letters/);
});

test('Dean approval becomes dean_approved while Dean disapproval stays final', () => {
  const deanFunction = migration.slice(
    migration.indexOf('CREATE OR REPLACE FUNCTION public.decide_excuse_letter_encrypted('),
    migration.indexOf('CREATE FUNCTION public.decide_excuse_letter_as_professor_encrypted('),
  );
  assert.match(deanFunction, /WHEN p_decision = 'approved' THEN 'dean_approved'\s+ELSE 'disapproved'/);
  assert.match(deanFunction, /AND letter\.status = 'pending'/);
  assert.match(deanFunction, /assignment\.revoked_at IS NULL/, 'Dean program authorization is preserved');
  assert.match(deanFunction, /professor\.id = letter\.recipient_professor_id\s+AND professor\.role = 'professor'/);
  assert.doesNotMatch(deanFunction, /course_offerings/, 'routing uses the recorded recipient, not the current offering Professor');
  assert.match(deanFunction, /event\.old_status = 'pending'\s+AND event\.new_status = v_new_status/);
});

test('only the assigned Professor can finalize a dean_approved letter and the decision is audited', () => {
  const professorFunction = migration.slice(
    migration.indexOf('CREATE FUNCTION public.decide_excuse_letter_as_professor_encrypted('),
    migration.indexOf('DROP FUNCTION public.claim_student_decision_notification'),
  );
  assert.match(professorFunction, /professor\.role = 'professor'/);
  assert.match(professorFunction, /v_recipient_professor_id IS DISTINCT FROM p_professor_id/);
  assert.doesNotMatch(professorFunction, /course_offerings|v_course_professor_id/);
  assert.match(professorFunction, /AND letter\.status = 'dean_approved'\s+AND letter\.recipient_professor_id = p_professor_id/);
  assert.match(professorFunction, /event\.old_status = 'dean_approved'\s+AND event\.new_status = p_decision/);
  assert.match(professorFunction, /TO service_role/);
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.decide_excuse_letter_as_professor_encrypted\([\s\S]*?FROM PUBLIC, anon, authenticated, service_role/);
});

test('audit trigger attributes each stage to the right actor, event, and encrypted comment', () => {
  assert.match(migration, /OLD\.status = 'dean_approved' AND NEW\.status IN \('approved', 'disapproved'\)/);
  assert.match(migration, /CASE WHEN v_professor_stage THEN NEW\.professor_decision_event_id/);
  assert.match(migration, /CASE WHEN v_professor_stage THEN NEW\.professor_decided_by/);
  assert.match(migration, /WHEN v_professor_stage THEN NEW\.professor_decision_event_comment_envelope/);
});

test('Professor reads of letters, events, evidence, and storage use one visibility rule and the recorded recipient', () => {
  assert.match(migration, /FUNCTION securitres_private\.professor_may_view_letter\(p_status text\)/);
  assert.match(migration, /SELECT p_status IN \('dean_approved', 'approved'\);/);
  assert.doesNotMatch(migration, /p_status = 'disapproved'/, 'disapproved is never Professor-visible');
  assert.match(migration, /FUNCTION securitres_private\.can_professor_access_letter\(p_letter_id uuid\)[\s\S]*?SECURITY DEFINER/);
  for (const policy of [
    'letters_select_student_dean_or_assigned_professor',
    'letter_events_select_when_letter_is_visible',
    'evidence_select_when_letter_is_visible',
    'evidence_select_authorized_role_scope',
    'users_download_evidence_for_visible_letters',
    'users_download_evidence_authorized_role_scope',
  ]) {
    assert.match(migration, new RegExp(`DROP POLICY ${policy}`), policy);
  }
  const uses = migration.match(/securitres_private\.can_professor_access_letter\(letter\.id\)/g) || [];
  assert.equal(uses.length, 5, 'events, evidence x2 and storage x2 policies use the definer helper');
  assert.match(migration, /securitres_private\.professor_may_view_letter\(status\)\s+AND recipient_professor_id = \(SELECT auth\.uid\(\)\)/, 'letters policy');
  assert.match(migration, /AND letter\.recipient_professor_id = \(SELECT auth\.uid\(\)\);\s+END;/, 'identity function');
  assert.doesNotMatch(migration, /status = 'approved'\s+AND recipient_professor_id/);
});

test('no policy, function, or trigger in the migration depends on the current course-offering Professor', () => {
  assert.doesNotMatch(migration, /course\.professor_id/);
  assert.doesNotMatch(migration, /FROM public\.course_offerings/);
  const identity = migration.slice(
    migration.indexOf('CREATE OR REPLACE FUNCTION public.get_professor_approved_letter_student_identity'),
    migration.indexOf('Stage 1: Dean decision'),
  );
  assert.match(identity, /letter\.recipient_professor_id = \(SELECT auth\.uid\(\)\)/);
  assert.doesNotMatch(identity, /course_offerings/);
});

test('legacy approved letters stay final and read-only; no second decision is possible or required', () => {
  assert.match(migration, /Dean rejection or legacy single-stage approval: no Professor decision at all/, 'legacy rows satisfy the state check unchanged');
  assert.match(migration, /SELECT p_status IN \('dean_approved', 'approved'\);/, 'legacy approvals remain visible to the recipient');
  const transitions = migration.match(/\(OLD\.status = '[a-z_]+' AND NEW\.status IN \([^)]*\)\)/g) || [];
  assert.equal(transitions.length, 2, 'only pending and dean_approved can change status');
  assert.doesNotMatch(migration, /OLD\.status = 'approved'/);
  assert.match(migration, /Includes every move out of a final status/);
  assert.doesNotMatch(migration, /UPDATE public\.excuse_letters\s+SET status[^;]*WHERE[^;]*status = 'approved'/, 'no backfill touches legacy rows');
});

test('the transition trigger lets only the recorded recipient finalize and freezes decision actors, events, and comments', () => {
  assert.match(migration, /NEW\.professor_decided_by IS DISTINCT FROM OLD\.recipient_professor_id/);
  assert.match(migration, /Only the recorded recipient Professor can make the final decision/);
  assert.match(migration, /NEW\.decision_event_id IS DISTINCT FROM OLD\.decision_event_id/);
  assert.match(migration, /NEW\.professor_decision_event_id IS DISTINCT FROM OLD\.professor_decision_event_id/);
  assert.match(migration, /\(OLD\.professor_comment_envelope IS NULL\) IS DISTINCT FROM \(NEW\.professor_comment_envelope IS NULL\)/);
  assert.match(migration, /OLD\.dean_comment_envelope IS NOT NULL AND NEW\.dean_comment_envelope IS NULL/);
  assert.match(migration, /NEW\.dean_comment IS NOT NULL AND NEW\.dean_comment IS DISTINCT FROM OLD\.dean_comment/);
  assert.match(migration, /NEW\.professor_comment_envelope IS NOT NULL\s+OR NEW\.professor_decision_event_id IS NOT NULL/);
  // v3 hardening of the dean_approved -> final transition
  assert.match(migration, /NEW\.dean_comment IS DISTINCT FROM OLD\.dean_comment\s+OR NEW\.dean_comment_envelope IS DISTINCT FROM OLD\.dean_comment_envelope\s+OR NEW\.decision_event_comment_envelope IS DISTINCT FROM OLD\.decision_event_comment_envelope/);
  assert.match(migration, /NEW\.professor_decided_by IS NULL\s+OR NEW\.professor_decided_by IS DISTINCT FROM OLD\.recipient_professor_id/);
  assert.match(migration, /NEW\.recipient_professor_id IS DISTINCT FROM OLD\.recipient_professor_id\s+OR NEW\.student_section IS DISTINCT FROM OLD\.student_section/);
});

test('student notification is only claimable by the reviewer who made the final decision', () => {
  const claim = migration.slice(migration.indexOf('CREATE FUNCTION public.claim_student_decision_notification('));
  assert.match(claim, /letter\.status IN \('approved', 'disapproved'\)/);
  assert.doesNotMatch(claim, /'dean_approved'\)/, 'a Dean approval never produces a student notification');
  assert.match(claim, /v_professor_decided_by IS DISTINCT FROM p_actor_id/);
  assert.match(claim, /event\.old_status = 'dean_approved'/);
  assert.match(claim, /event\.old_status = 'pending'/);
  assert.match(claim, /dean_program_assignments AS assignment/, 'Dean program authorization is preserved for Dean-final decisions');
  assert.match(claim, /ON CONFLICT \(letter_id, notification_type\) DO UPDATE/, 'retry and idempotency are preserved');
  assert.match(claim, /existing\.last_attempt_at <= v_now - INTERVAL '5 minutes'/);
  assert.match(claim, /REVOKE ALL ON FUNCTION public\.claim_student_decision_notification\(uuid, uuid\)\s+FROM PUBLIC, anon, authenticated, service_role/);
  assert.match(claim, /GRANT EXECUTE ON FUNCTION public\.claim_student_decision_notification\(uuid, uuid\)\s+TO service_role/);
});

// --- Notification API and UI ----------------------------------------------------------------------

test('notification endpoint claims as the signed-in reviewer and sends the final reviewer remarks', () => {
  assert.match(notifyApi, /p_actor_id: user\.id/);
  assert.doesNotMatch(notifyApi, /p_dean_id/);
  assert.match(notifyApi, /professor_comment_envelope/);
  assert.match(notifyApi, /claim\.reviewer_role === 'professor'/);
});

test('Dean approval in the UI routes to the Professor without emailing the student; final decisions do email', () => {
  assert.match(app, /const routedToProfessor = result\?\.status === 'dean_approved'/);
  assert.match(app, /if \(!routedToProfessor\) \{[\s\S]*?setDeanNotificationStates[\s\S]*?for \(const id of decidedIds\) void deliverStudentDecisionNotification\(id\);/);
  assert.match(app, /await submitProfessorDecision\(\{ letterId, decision, comment: decisionComment \}\)/);
  assert.match(app, /void deliverProfessorStudentNotification\(letterId\)/);
  assert.match(app, /professorDetail\?\.status !== 'dean_approved'/);
});

// --- v3: Professor notification delivery state (MOCKED Supabase client; not a database test) ----------

const deliveryLetter = (id, status, overrides = {}) => makeLetter(id, status, {
  professor_decided_by: professorId,
  professor_decided_at: '2026-10-14T10:00:00Z',
  ...overrides,
});
const notificationRow = (id, status, overrides = {}) => ({
  letter_id: id,
  notification_type: 'disapproved',
  status,
  attempt_count: 1,
  last_attempt_at: new Date().toISOString(),
  sent_at: null,
  error_code: null,
  ...overrides,
});

test('delivery state for a Professor-disapproved letter is available even though the letter itself is not', async () => {
  const letters = [deliveryLetter('gone', 'disapproved')];
  const notifications = [notificationRow('gone', 'failed', { error_code: 'SEND_FAILED' })];
  const client = makeProfessorApiClient({ letters, notifications });

  await withTestEncryptionKey(async () => {
    await assert.rejects(
      () => getProfessorLetters(client, professorId, 'gone'),
      (error) => error instanceof ApiError && error.status === 404,
      'the Professor cannot open the letter',
    );
  });
  const deliveries = await getProfessorNotificationDeliveries(client, professorId);
  assert.deepEqual(deliveries.map(({ letter_id, decision, delivery, can_retry }) => ({ letter_id, decision, delivery, can_retry })),
    [{ letter_id: 'gone', decision: 'disapproved', delivery: 'failed', can_retry: true }]);
  assert.deepEqual(Object.keys(deliveries[0]).sort(),
    ['attempt_count', 'can_retry', 'decided_at', 'decision', 'delivery', 'last_attempt_at', 'letter_id'],
    'only delivery metadata is returned: no student, reason, evidence, comment, or error detail');
});

test('delivery state is read from stored data on every call: failure, reload, then successful retry', async () => {
  const letters = [deliveryLetter('a', 'disapproved'), deliveryLetter('b', 'approved', { professor_decided_at: '2026-10-15T10:00:00Z' })];
  const notifications = [notificationRow('a', 'failed', { error_code: 'SEND_FAILED' })];
  const client = makeProfessorApiClient({ letters, notifications });

  const first = await getProfessorNotificationDeliveries(client, professorId);
  assert.deepEqual(first.map((row) => [row.letter_id, row.delivery, row.can_retry]), [['b', 'not_sent', true], ['a', 'failed', true]],
    'a decision that never reached the e-mail step is also retryable');

  // "Page reload": a brand-new call with no client-side state returns the same retryable rows.
  const afterReload = await getProfessorNotificationDeliveries(client, professorId);
  assert.deepEqual(afterReload, first);

  // The retry (claim + send, performed by the notify endpoint) succeeds and is recorded.
  notifications[0].status = 'sent';
  notifications[0].attempt_count = 2;
  notifications.push(notificationRow('b', 'sent', { notification_type: 'approved' }));
  const afterRetry = await getProfessorNotificationDeliveries(client, professorId);
  assert.deepEqual(afterRetry.map((row) => [row.letter_id, row.delivery, row.can_retry]), [['b', 'sent', false], ['a', 'sent', false]]);
  assert.equal(afterRetry.find((row) => row.letter_id === 'a').attempt_count, 2);
});

test('an in-flight send is not retryable, but a send abandoned for more than 15 minutes is', async () => {
  const letters = [deliveryLetter('fresh', 'approved'), deliveryLetter('stale', 'approved')];
  const old = new Date(Date.now() - 16 * 60 * 1000).toISOString();
  const notifications = [
    notificationRow('fresh', 'sending', { notification_type: 'approved' }),
    notificationRow('stale', 'sending', { notification_type: 'approved', last_attempt_at: old }),
  ];
  const rows = await getProfessorNotificationDeliveries(makeProfessorApiClient({ letters, notifications }), professorId);
  assert.deepEqual(rows.map((row) => [row.letter_id, row.delivery, row.can_retry]), [['fresh', 'sending', false], ['stale', 'failed', true]]);
});

test('delivery state is limited to final decisions made BY the requesting recipient Professor', async () => {
  const letters = [
    deliveryLetter('mine', 'disapproved'),
    deliveryLetter('someone-elses', 'disapproved', { recipient_professor_id: otherProfessorId, professor_decided_by: otherProfessorId }),
    makeLetter('dean-only', 'disapproved'),
    makeLetter('awaiting', 'dean_approved'),
    deliveryLetter('mismatch', 'approved', { professor_decided_by: otherProfessorId }),
  ];
  const client = makeProfessorApiClient({ letters });
  assert.deepEqual((await getProfessorNotificationDeliveries(client, professorId)).map((row) => row.letter_id), ['mine']);
  assert.deepEqual((await getProfessorNotificationDeliveries(client, otherProfessorId)).map((row) => row.letter_id), ['someone-elses']);
  assert.deepEqual(await getProfessorNotificationDeliveries(client, deanId), [], 'a Dean id yields nothing');
});

test('the delivery endpoint is Professor-only and the retry endpoint stays reviewer-bound (static checks)', () => {
  assert.match(
    secureDataApi,
    /action === 'professor-notifications'\) \{\s*requireRole\(profile, 'professor'\);\s*return sendJson\(res, 200, await getProfessorNotificationDeliveries\(supabase, user\.id\)\);/,
  );
  assert.match(notifyApi, /p_actor_id: user\.id/, 'claim is still bound to the signed-in reviewer');
  assert.doesNotMatch(secureDataApi, /professor_decided_by'\)\s*\n?.*professor-letters/);
});

// --- v3: UI behaviour after a Professor disapproves (source assertions; React tests cannot run here) ---

test('after a Professor disapproves, the UI closes the letter instead of re-reading it, and tracks delivery from the database', () => {
  const decide = app.slice(app.indexOf('async function decideProfessorLetter'), app.indexOf('async function reloadProfessorDeliveries'));
  assert.match(decide, /if \(decision === 'disapproved'\) \{[\s\S]*?closeLetter\(\);[\s\S]*?return;\s*\}/);
  const disapprovedBranch = decide.slice(decide.indexOf("if (decision === 'disapproved')"), decide.indexOf('return;'));
  assert.doesNotMatch(disapprovedBranch, /getProfessorLetterDetails/);
  assert.match(decide.slice(decide.indexOf('return;')), /getProfessorLetterDetails\(letterId\)/, 'approved letters stay readable and are refreshed');
  assert.match(app, /getProfessorNotificationDeliveries\(\)\s*\.then\(\(rows\) => \{[\s\S]*?setProfessorDeliveries\(/, 'delivery state is loaded from the API when the dashboard loads');
  assert.match(app, /aria-label="Student email delivery"/);
  assert.equal((app.match(/\{professorDeliveryPanel\}/g) || []).length, 2, 'panel is rendered on Overview and on Letters for review');
  assert.match(app, /const professorDeliveryPanel = profileRole !== 'professor' \? null :/, 'never rendered for Students or Deans');
  assert.match(app, /retryProfessorStudentNotification\(delivery\.letter_id\)/);
  assert.match(app, /\{delivery\.can_retry && !sending && <button/, 'no retry control unless the server reports the delivery as retryable');
  assert.match(app, /finally \{\s*\/\/ Always re-read the authoritative state from the database\.\s*await reloadProfessorDeliveries\(\);/);
});

test('the Professor evidence link check only selects granted columns and never accepts a disapproved letter', () => {
  assert.match(professorService, /\.select\('id, status'\)[\s\S]*?\.in\('status', \['dean_approved', 'approved'\]\)/);
  assert.doesNotMatch(professorService, /professor_decided_by/);
});

// --- v3: migration safety (SQL TEXT checks only; the behaviour is proven by supabase/tests/*.pg.sql) --

test('migration removes exactly the two reviewed legacy constraints by name and never uses a LIKE on status', () => {
  assert.match(migration, /DROP CONSTRAINT excuse_letters_status_check,\s+DROP CONSTRAINT excuse_letters_check1;/);
  assert.doesNotMatch(migration, /LIKE '%status%'/);
  assert.doesNotMatch(migration, /DROP CONSTRAINT %I/);
  assert.match(migration, /legacy constraint % has an unreviewed definition/);
  assert.match(migration, /unexpected additional status check constraints exist/);
});

test('migration states and checks its prerequisites and assumptions explicitly', () => {
  for (const fragment of [
    /excuse_letters_recipient_immutable' AND t\.tgenabled = 'O'/,
    /a\.attnotnull/,
    /c\.confdeltype = 'r'/,
    /claim_student_decision_notification\(uuid, uuid\) is missing or has an unreviewed result shape/,
    /depends on or calls claim_student_decision_notification/,
    /another function updates excuse_letters\.status/,
    /DEPLOYMENT COUPLING/,
  ]) assert.match(migration, fragment);
  assert.match(migration, /REVOKE ALL ON FUNCTION public\.decide_excuse_letter\(uuid, uuid, text\)|REVOKE ALL ON FUNCTION public\.decide_excuse_letter\(uuid, text, text\)/);
});

test('recipient immutability is enforced by the transition trigger as well as the legacy trigger', () => {
  const trigger = migration.slice(migration.indexOf('CREATE FUNCTION public.enforce_excuse_letter_status_transition'), migration.indexOf('ALTER FUNCTION public.enforce_excuse_letter_status_transition'));
  assert.match(trigger, /NEW\.recipient_professor_id IS DISTINCT FROM OLD\.recipient_professor_id/);
  assert.match(trigger, /NEW\.student_id IS DISTINCT FROM OLD\.student_id/);
  assert.match(migration, /CREATE TRIGGER excuse_letters_enforce_status_transition\s+BEFORE UPDATE ON public\.excuse_letters/, 'no UPDATE OF column list: fires on every update');
});

test('policies never reference columns the authenticated role cannot read (definer helpers are used instead)', () => {
  const start = migration.indexOf('DROP POLICY letter_events_select_when_letter_is_visible');
  const policies = migration.slice(start, migration.indexOf('CREATE OR REPLACE FUNCTION public.get_professor_approved_letter_student_identity'));
  assert.ok(policies.includes('CREATE POLICY users_download_evidence_authorized_role_scope'), 'slice covers every non-letters policy');
  assert.doesNotMatch(policies, /recipient_professor_id|professor_decided_by/, 'policies outside excuse_letters itself');
  assert.match(migration, /can_dean_read_decision_notification\(letter_id\)/);
});

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createRegistrationHandler } from '../api/registration.js';

// These tests cover the legacy Professor-created Student path, which is now off by default
// (invitation-only). It is re-enabled here so its existing safeguards stay tested.
process.env.SECURITRES_ALLOW_PROFESSOR_CREATED_STUDENTS = '1';

const deanId = '00000000-0000-4000-8000-000000000001';
const professorId = '00000000-0000-4000-8000-000000000002';
const studentId = '00000000-0000-4000-8000-000000000003';
const programId = '00000000-0000-4000-8000-000000000004';
const courseId = '00000000-0000-4000-8000-000000000005';
const requestId = '00000000-0000-4000-8000-000000000006';
process.env.SECURITRES_STUDENT_NUMBER_HMAC_V1_B64URL = Buffer.alloc(32).toString('base64url');
const registrationApiSource = await readFile(
  new URL('../api/registration.js', import.meta.url),
  'utf8',
);

function createResponse() {
  const headers = new Map();
  return {
    statusCode: 200,
    body: null,
    setHeader(name, value) {
      headers.set(name.toLowerCase(), value);
    },
    getHeader(name) {
      return headers.get(name.toLowerCase());
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(body) {
      this.body = body;
      return this;
    },
  };
}

function createDependencies({
  callerRole,
  targetUser = null,
  targetRole = null,
  rpcResponses = {},
  rpcErrors = {},
}) {
  const calls = [];
  const userSupabase = {
    async rpc(name, args) {
      calls.push({ type: 'rpc', name, args });
      const defaults = name === 'registration_options'
        ? { programs: [{ id: programId, canonical_name: 'BS Information Technology' }], courses: [] }
        : null;
      return { data: rpcResponses[name] ?? defaults, error: rpcErrors[name] ?? null };
    },
  };
  const serviceSupabase = {
    async rpc(name, args) {
      calls.push({ type: 'rpc', name, args, client: 'service' });
      return { data: rpcResponses[name] ?? null, error: rpcErrors[name] ?? null };
    },
    auth: {
      admin: {
        async createUser(attributes) {
          calls.push({ type: 'createUser', attributes });
          return {
            data: {
              user: {
                id: studentId,
                email: attributes.email,
                user_metadata: attributes.user_metadata,
              },
            },
            error: null,
          };
        },
      },
    },
  };
  const dependencies = {
    calls,
    authenticate: async () => ({
      user: { id: callerRole === 'dean' ? deanId : professorId },
      supabase: serviceSupabase,
      userSupabase,
    }),
    profileFor: async (_client, id) => {
      if (id === (callerRole === 'dean' ? deanId : professorId)) {
        return { id, role: callerRole };
      }
      const pending = targetUser?.user_metadata?.registration_request_id
        && rpcResponses.is_registration_request_pending_for_caller === true;
      return {
        id,
        role: targetRole,
        program_id: targetRole === 'student' && !pending ? programId : null,
        full_name: null,
        full_name_envelope: targetRole === 'student' && !pending ? { existing: 'encrypted-name' } : null,
        student_number: null,
        student_number_envelope: targetRole === 'student' && !pending ? { existing: 'encrypted-number' } : null,
        student_number_index: targetRole === 'student' && !pending ? 'a'.repeat(64) : null,
        program: null,
        program_envelope: targetRole === 'student' && !pending ? { existing: 'encrypted-program' } : null,
      };
    },
    findUser: async (_client, email) => {
      calls.push({ type: 'lookup', email });
      return targetUser;
    },
    encryptName: (name, table, rowId, field) => ({ name, table, rowId, field }),
  };
  return { dependencies, calls };
}

async function invoke(dependencies, method, body, query = {}) {
  const response = createResponse();
  const handler = createRegistrationHandler(dependencies);
  await handler({ method, body, query, headers: {} }, response);
  return response;
}

test('new Student account is created with a temporary password and completed through caller-scoped RPCs', async () => {
  const { dependencies, calls } = createDependencies({
    callerRole: 'professor',
    rpcResponses: {
      prepare_registration_request: requestId,
      complete_registration_request_with_identity: {
        status: 'registered',
        role: 'student',
        user_id: studentId,
        enrolled: 1,
      },
    },
  });
  const response = await invoke(dependencies, 'POST', {
    action: 'register-student',
    email: ' New.Student@ua.edu.ph ',
    fullName: 'New Student',
    studentNumber: '2026-0042',
    studentNumberIndex: 'f'.repeat(64),
    temporaryPassword: 'student-temp-password',
    homeProgramId: programId,
    courseIds: [courseId],
  });

  assert.equal(response.statusCode, 201);
  assert.equal(response.body.role, 'student');
  assert.equal(response.body.reusedAccount, false);
  assert.deepEqual(calls.map(({ type, name }) => [type, name]), [
    ['lookup', undefined],
    ['rpc', 'registration_options'],
    ['rpc', 'prepare_registration_request'],
    ['createUser', undefined],
    ['rpc', 'complete_registration_request_with_identity'],
  ]);
  assert.equal(calls[0].email, 'new.student@ua.edu.ph');
  assert.deepEqual(calls[3], {
    type: 'createUser',
    attributes: {
      email: 'new.student@ua.edu.ph',
      password: 'student-temp-password',
      email_confirm: true,
      user_metadata: { registration_request_id: requestId },
    },
  });
  assert.equal(JSON.stringify(response.body).includes('student-temp-password'), false);
  assert.equal(JSON.stringify(calls.filter(({ type }) => type === 'rpc')).includes('student-temp-password'), false);
  assert.deepEqual(calls[4].args.p_full_name_envelope, {
    name: 'New Student',
    table: 'profiles',
    rowId: studentId,
    field: 'full_name',
  });
  assert.equal(calls[4].args.p_student_number_index.length, 64);
  assert.notEqual(calls[4].args.p_student_number_index, 'f'.repeat(64));
  assert.equal(calls[4].args.p_student_number_envelope.field, 'student_number');
  assert.equal(calls[4].args.p_program_envelope.field, 'program');
  assert.equal(calls[4].args.p_update_existing_professor_name, false);
});

test('new-account passwords are required and length-validated before creating a request', async () => {
  for (const [action, callerRole, payload] of [
    ['register-professor', 'dean', {
      fullName: 'New Professor',
      programIds: [programId],
      courseIds: [courseId],
    }],
    ['register-student', 'professor', {
      fullName: 'New Student',
      studentNumber: '2026-0042',
      homeProgramId: programId,
      courseIds: [courseId],
    }],
  ]) {
    for (const temporaryPassword of [undefined, 'short', 'p'.repeat(129)]) {
      const { dependencies, calls } = createDependencies({ callerRole });
      const response = await invoke(dependencies, 'POST', {
        action,
        email: 'new@ua.edu.ph',
        ...payload,
        temporaryPassword,
      });

      assert.equal(response.statusCode, 400, `${action}: ${temporaryPassword?.length ?? 'missing'}`);
      assert.match(response.body.error, /Temporary Password must be 8 to 128 characters/);
      assert.deepEqual(calls.map(({ type }) => type), ['lookup']);
    }
  }
});

test('existing Student accounts are reused without creation or home-program mutation', async () => {
  const { dependencies, calls } = createDependencies({
    callerRole: 'professor',
    targetUser: { id: studentId, email: 'existing@ua.edu.ph', user_metadata: {} },
    targetRole: 'student',
    rpcResponses: { enroll_student_in_assigned_courses: 2 },
  });
  const response = await invoke(dependencies, 'POST', {
    action: 'register-student',
    email: 'existing@ua.edu.ph',
    fullName: 'Existing Student',
    homeProgramId: programId,
    courseIds: [courseId],
  });

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.reusedAccount, true);
  assert.equal(response.body.enrolled, 2);
  assert.deepEqual(calls.filter(({ type }) => type === 'rpc').map(({ name, args }) => ({
    name,
    studentId: args.p_student_id,
    courseIds: args.p_course_ids,
  })), [{
    name: 'enroll_student_in_assigned_courses',
    studentId,
    courseIds: [courseId],
  }]);
  assert.equal(calls.some(({ type }) => type === 'createUser'), false);
  assert.equal(calls.some(({ type }) => type === 'updateUser'), false);
  assert.equal(calls.some(({ type, name }) => type === 'rpc' && name === 'prepare_registration_request'), false);
});

test('an incomplete existing Student is completed through the trusted identity RPC', async () => {
  const { dependencies, calls } = createDependencies({
    callerRole: 'professor',
    targetUser: { id: studentId, email: 'incomplete@ua.edu.ph', user_metadata: {} },
    targetRole: 'student',
    rpcResponses: {
      prepare_registration_request: requestId,
      complete_registration_request_with_identity: {
        status: 'completed',
        role: 'student',
        user_id: studentId,
        enrolled: 1,
        identity_updated: true,
      },
    },
  });
  dependencies.profileFor = async (_client, id) => (
    id === professorId
      ? { id, role: 'professor' }
      : {
          id,
          role: 'student',
          program_id: null,
          full_name: null,
          full_name_envelope: null,
          student_number: null,
          student_number_envelope: null,
          student_number_index: null,
          program: null,
          program_envelope: null,
        }
  );

  const response = await invoke(dependencies, 'POST', {
    action: 'register-student',
    email: 'incomplete@ua.edu.ph',
    fullName: 'Incomplete Student',
    studentNumber: '2026-1024',
    homeProgramId: programId,
    courseIds: [courseId],
  });

  assert.equal(response.statusCode, 200);
  const completion = calls.find(({ type, name }) => (
    type === 'rpc' && name === 'complete_registration_request_with_identity'
  ));
  assert.equal(completion.client, 'service');
  assert.equal(completion.args.p_actor_id, professorId);
  assert.equal(completion.args.p_auth_user_id, studentId);
  assert.equal(completion.args.p_student_number_index.length, 64);
  assert.equal(completion.args.p_student_number_envelope.field, 'student_number');
  assert.equal(completion.args.p_program_envelope.field, 'program');
  assert.equal(completion.args.p_update_existing_professor_name, false);
  assert.equal(calls.some(({ type }) => type === 'createUser'), false);
});

test('enroll-existing-student returns success after the authorized enrollment RPC', async () => {
  const { dependencies, calls } = createDependencies({
    callerRole: 'professor',
    targetUser: { id: studentId, email: 'existing@ua.edu.ph', user_metadata: {} },
    targetRole: 'student',
    rpcResponses: { enroll_student_in_assigned_courses: 2 },
  });
  const response = await invoke(dependencies, 'POST', {
    action: 'enroll-existing-student',
    email: 'existing@ua.edu.ph',
    courseIds: [courseId],
  });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, {
    status: 'completed',
    role: 'student',
    enrolled: 2,
    reusedAccount: true,
  });
  assert.ok(calls.some(({ type, name, args }) => (
    type === 'rpc'
    && name === 'enroll_student_in_assigned_courses'
    && args.p_student_id === studentId
    && args.p_course_ids[0] === courseId
  )));
});

test('enroll-existing-student returns an authorization error when its enrollment RPC fails', async () => {
  const { dependencies, calls } = createDependencies({
    callerRole: 'professor',
    targetUser: { id: studentId, email: 'existing@ua.edu.ph', user_metadata: {} },
    targetRole: 'student',
    rpcErrors: {
      enroll_student_in_assigned_courses: {
        code: '42501',
        message: 'The selected course is not assigned to this Professor.',
      },
    },
  });
  const response = await invoke(dependencies, 'POST', {
    action: 'enroll-existing-student',
    email: 'existing@ua.edu.ph',
    courseIds: [courseId],
  });

  assert.equal(response.statusCode, 403);
  assert.match(response.body.error, /not authorized/i);
  assert.ok(calls.some(({ type, name }) => (
    type === 'rpc' && name === 'enroll_student_in_assigned_courses'
  )));
});

test('both existing-Student enrollment routes return a retryable conflict while registration is pending', async () => {
  for (const action of ['register-student', 'enroll-existing-student']) {
    const { dependencies, calls } = createDependencies({
      callerRole: 'professor',
      targetUser: {
        id: studentId,
        email: 'existing@ua.edu.ph',
        user_metadata: { registration_request_id: '00000000-0000-4000-8000-000000000007' },
      },
      targetRole: 'student',
      rpcResponses: { is_registration_request_pending_for_caller: false },
      rpcErrors: {
        enroll_student_in_assigned_courses: {
          code: '40901',
          message: 'Student registration is still in progress. Retry after registration completes.',
        },
      },
    });
    const body = action === 'register-student'
      ? {
          action,
          email: 'existing@ua.edu.ph',
          fullName: 'Existing Student',
          homeProgramId: programId,
          courseIds: [courseId],
        }
      : {
          action,
          email: 'existing@ua.edu.ph',
          courseIds: [courseId],
        };
    const response = await invoke(dependencies, 'POST', body);

    assert.equal(response.statusCode, 409, action);
    assert.match(response.body.error, /still being registered.*retry/i, action);
    assert.ok(calls.some(({ type, name }) => (
      type === 'rpc' && name === 'enroll_student_in_assigned_courses'
    )), action);
  }
});

test('existing-Student enrollment succeeds after the pending registration has completed', async () => {
  const { dependencies, calls } = createDependencies({
    callerRole: 'professor',
    targetUser: {
      id: studentId,
      email: 'existing@ua.edu.ph',
      user_metadata: { registration_request_id: requestId },
    },
    targetRole: 'student',
    rpcResponses: {
      is_registration_request_pending_for_caller: false,
      enroll_student_in_assigned_courses: 1,
    },
  });
  const response = await invoke(dependencies, 'POST', {
    action: 'register-student',
    email: 'existing@ua.edu.ph',
    fullName: 'Existing Student',
    homeProgramId: programId,
    courseIds: [courseId],
  });

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.enrolled, 1);
  assert.ok(calls.some(({ type, name }) => (
    type === 'rpc' && name === 'enroll_student_in_assigned_courses'
  )));
});

test('Professor and Dean accounts are rejected when registering a Student', async () => {
  for (const role of ['professor', 'dean']) {
    const { dependencies, calls } = createDependencies({
      callerRole: 'professor',
      targetUser: { id: studentId, email: 'reserved@ua.edu.ph', user_metadata: {} },
      targetRole: role,
    });
    const response = await invoke(dependencies, 'POST', {
      action: 'register-student',
      email: 'reserved@ua.edu.ph',
      fullName: 'Account Owner',
      homeProgramId: programId,
      courseIds: [courseId],
    });
    assert.equal(response.statusCode, 409);
    assert.equal(calls.some(({ type }) => type === 'rpc'), false);
    assert.equal(calls.some(({ type }) => type === 'createUser'), false);
    assert.equal(calls.some(({ type }) => type === 'updateUser'), false);
  }
});

test('only Deans can register Professors, and request bodies cannot override the caller role', async () => {
  const { dependencies, calls } = createDependencies({ callerRole: 'student' });
  const response = await invoke(dependencies, 'POST', {
    action: 'register-professor',
    role: 'dean',
    email: 'professor@ua.edu.ph',
    fullName: 'Professor Name',
    programIds: [programId],
    courseIds: [],
  });
  assert.equal(response.statusCode, 403);
  assert.equal(calls.length, 0);
});

test('registration inputs reject duplicate course IDs before Auth or database calls', async () => {
  const { dependencies, calls } = createDependencies({ callerRole: 'professor' });
  const response = await invoke(dependencies, 'POST', {
    action: 'register-student',
    email: 'new@ua.edu.ph',
    fullName: 'New Student',
    studentNumber: '2026-0042',
    homeProgramId: programId,
    courseIds: [courseId, courseId],
  });
  assert.equal(response.statusCode, 400);
  assert.equal(calls.length, 0);
});

test('a created Student is completed after Auth returns an error but the request marker confirms creation', async () => {
  const targetUser = {
    id: studentId,
    email: 'new@ua.edu.ph',
    user_metadata: { registration_request_id: requestId },
  };
  const { dependencies, calls } = createDependencies({
    callerRole: 'professor',
    rpcResponses: {
      prepare_registration_request: requestId,
      complete_registration_request_with_identity: {
        status: 'registered',
        role: 'student',
        user_id: studentId,
        enrolled: 1,
      },
    },
  });
  dependencies.createUser = async () => {
    throw new Error('Auth creation response was interrupted');
  };
  let lookupCount = 0;
  dependencies.findUser = async () => {
    lookupCount += 1;
    return lookupCount === 1 ? null : targetUser;
  };
  const response = await invoke(dependencies, 'POST', {
    action: 'register-student',
    email: 'new@ua.edu.ph',
    fullName: 'New Student',
    studentNumber: '2026-0042',
    temporaryPassword: 'student-temp-password',
    homeProgramId: programId,
    courseIds: [courseId],
  });

  assert.equal(response.statusCode, 201);
  assert.equal(JSON.stringify(response.body).includes('student-temp-password'), false);
  const completion = calls.find(({ type, name }) => (
    type === 'rpc' && name === 'complete_registration_request_with_identity'
  ));
  assert.deepEqual(completion.args.p_full_name_envelope, {
    name: 'New Student',
    table: 'profiles',
    rowId: studentId,
    field: 'full_name',
  });
});

test('a Dean can register a Professor and authorize multiple programs through the trusted provisioning RPC', async () => {
  const { dependencies, calls } = createDependencies({
    callerRole: 'dean',
    rpcResponses: {
      prepare_registration_request: requestId,
      complete_registration_request_with_identity: {
        status: 'registered',
        role: 'professor',
        user_id: studentId,
      },
    },
  });
  dependencies.findUser = async () => null;
  const secondProgramId = '00000000-0000-4000-8000-000000000007';
  const response = await invoke(dependencies, 'POST', {
    action: 'register-professor',
    email: 'professor@ua.edu.ph',
    fullName: 'Professor Name',
    temporaryPassword: 'professor-temp-password',
    programIds: [programId, secondProgramId],
    courseIds: [courseId, '00000000-0000-4000-8000-000000000008'],
  });

  assert.equal(response.statusCode, 201);
  assert.equal(response.body.role, 'professor');
  const prepareCall = calls.find(({ type, name }) => type === 'rpc' && name === 'prepare_registration_request');
  assert.deepEqual(prepareCall.args.p_program_ids, [programId, secondProgramId]);
  assert.deepEqual(prepareCall.args.p_course_ids, [courseId, '00000000-0000-4000-8000-000000000008']);
  assert.deepEqual(calls.find(({ type }) => type === 'createUser'), {
    type: 'createUser',
    attributes: {
      email: 'professor@ua.edu.ph',
      password: 'professor-temp-password',
      email_confirm: true,
      user_metadata: { registration_request_id: requestId },
    },
  });
  assert.equal(calls.some(({ type }) => type === 'updateUser'), false);
  assert.equal(calls.some(({ type, name }) => type === 'rpc' && name === 'complete_registration_request_with_identity'), true);
});

test('an existing Professor Auth account is reused for additional program and course assignments', async () => {
  const { dependencies, calls } = createDependencies({
    callerRole: 'dean',
    targetUser: {
      id: professorId,
      email: 'professor@ua.edu.ph',
      user_metadata: {},
    },
    targetRole: 'professor',
    rpcResponses: {
      prepare_registration_request: requestId,
      complete_registration_request_with_identity: {
        status: 'completed',
        role: 'professor',
        user_id: professorId,
      },
    },
  });
  const response = await invoke(dependencies, 'POST', {
    action: 'register-professor',
    email: 'professor@ua.edu.ph',
    fullName: 'Existing Professor',
    programIds: [programId],
    courseIds: [courseId],
  });

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.user_id, professorId);
  assert.equal(calls.some(({ type }) => type === 'createUser'), false);
  assert.equal(calls.some(({ type }) => type === 'updateUser'), false);
  assert.ok(calls.some(({ type, name }) => type === 'rpc' && name === 'complete_registration_request_with_identity'));
  const completion = calls.find(({ type, name }) => type === 'rpc' && name === 'complete_registration_request_with_identity');
  assert.equal(completion.args.p_update_existing_professor_name, true);
  assert.equal(completion.args.p_full_name_envelope.name, 'Existing Professor');
});

test('a retry of an incomplete Student registration completes the same request without creating another Auth account', async () => {
  const pendingStudent = {
    id: studentId,
    email: 'new@ua.edu.ph',
    user_metadata: { registration_request_id: requestId },
  };
  const { dependencies, calls } = createDependencies({
    callerRole: 'professor',
    targetUser: pendingStudent,
    targetRole: 'student',
    rpcResponses: {
      is_registration_request_pending_for_caller: true,
      prepare_registration_request: requestId,
      complete_registration_request_with_identity: {
        status: 'registered',
        role: 'student',
        user_id: studentId,
        enrolled: 1,
      },
    },
  });
  const response = await invoke(dependencies, 'POST', {
    action: 'register-student',
    email: 'new@ua.edu.ph',
    fullName: 'New Student',
    studentNumber: '2026-0042',
    homeProgramId: programId,
    courseIds: [courseId],
  });

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.reusedAccount, true);
  assert.equal(calls.some(({ type }) => type === 'createUser'), false);
  const completion = calls.find(({ type, name }) => type === 'rpc' && name === 'complete_registration_request_with_identity');
  assert.equal(completion.args.p_request_id, requestId);
  assert.equal(completion.args.p_auth_user_id, studentId);
  const preparation = calls.find(({ type, name }) => type === 'rpc' && name === 'prepare_registration_request');
  assert.equal(preparation.args.p_request_id, requestId);
});

test('a pending Student retry never completes a different request than the Auth marker', async () => {
  const markerId = '00000000-0000-4000-8000-000000000009';
  const { dependencies, calls } = createDependencies({
    callerRole: 'professor',
    targetUser: {
      id: studentId,
      email: 'new@ua.edu.ph',
      user_metadata: { registration_request_id: markerId },
    },
    targetRole: 'student',
    rpcResponses: {
      is_registration_request_pending_for_caller: true,
      prepare_registration_request: requestId,
    },
  });
  const response = await invoke(dependencies, 'POST', {
    action: 'register-student',
    email: 'new@ua.edu.ph',
    fullName: 'New Student',
    studentNumber: '2026-0042',
    homeProgramId: programId,
    courseIds: [courseId],
  });

  assert.equal(response.statusCode, 409);
  assert.match(response.body.error, /pending registration request does not match/i);
  const preparation = calls.find(({ type, name }) => type === 'rpc' && name === 'prepare_registration_request');
  assert.equal(preparation.args.p_request_id, markerId);
  assert.equal(calls.some(({ type, name }) => (
    type === 'rpc' && name === 'complete_registration_request_with_identity'
  )), false);
  assert.equal(calls.some(({ type }) => type === 'createUser'), false);
});

test('new-account metadata excludes the temporary password and plaintext name', () => {
  const createStart = registrationApiSource.indexOf('async function createAuthUser(');
  const createBody = registrationApiSource.slice(
    createStart,
    registrationApiSource.indexOf('async function handleOptions(', createStart),
  );
  assert.notEqual(createStart, -1);
  assert.match(createBody, /email_confirm:\s*true/);
  assert.match(createBody, /user_metadata:\s*\{\s*registration_request_id/);
  assert.doesNotMatch(createBody, /user_metadata:\s*\{[^}]*password/s);
  assert.doesNotMatch(createBody, /full_name/);
});

test('a Student registration marker owned by another caller cannot block normal existing-account enrollment', async () => {
  const { dependencies, calls } = createDependencies({
    callerRole: 'professor',
    targetUser: {
      id: studentId,
      email: 'existing@ua.edu.ph',
      user_metadata: { registration_request_id: requestId },
    },
    targetRole: 'student',
    rpcResponses: {
      is_registration_request_pending_for_caller: false,
      enroll_student_in_assigned_courses: 1,
    },
  });
  const response = await invoke(dependencies, 'POST', {
    action: 'register-student',
    email: 'existing@ua.edu.ph',
    fullName: 'Existing Student',
    homeProgramId: programId,
    courseIds: [courseId],
  });

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.reusedAccount, true);
  assert.equal(calls.some(({ type, name }) => type === 'rpc' && name === 'complete_registration_request_with_identity'), false);
  assert.ok(calls.some(({ type, name }) => type === 'rpc' && name === 'enroll_student_in_assigned_courses'));
});

test('an existing Student found during an account-creation race is reused without changing their profile or password', async () => {
  const racedStudent = {
    id: studentId,
    email: 'existing@ua.edu.ph',
    user_metadata: {},
  };
  const existingProfile = {
    id: studentId,
    role: 'student',
    program_id: programId,
    full_name: null,
    full_name_envelope: { existing: 'encrypted-name' },
    student_number: null,
    student_number_envelope: { existing: 'encrypted-number' },
    student_number_index: 'a'.repeat(64),
    program: null,
    program_envelope: { existing: 'encrypted-program' },
  };
  const profileBefore = structuredClone(existingProfile);
  const { dependencies, calls } = createDependencies({
    callerRole: 'professor',
    targetRole: 'student',
    rpcResponses: {
      prepare_registration_request: requestId,
      enroll_student_in_assigned_courses: 1,
    },
  });
  const originalProfileFor = dependencies.profileFor;
  dependencies.profileFor = async (client, id) => (
    id === studentId ? existingProfile : originalProfileFor(client, id)
  );
  let lookupCount = 0;
  dependencies.findUser = async (_client, email) => {
    lookupCount += 1;
    calls.push({ type: 'lookup', email });
    return lookupCount === 1 ? null : racedStudent;
  };
  dependencies.createUser = async () => {
    calls.push({ type: 'createUser' });
    throw new Error('duplicate Auth account');
  };

  const response = await invoke(dependencies, 'POST', {
    action: 'register-student',
    email: 'existing@ua.edu.ph',
    fullName: 'Existing Student',
    studentNumber: '2026-0042',
    temporaryPassword: 'new-temp-password',
    homeProgramId: programId,
    courseIds: [courseId],
  });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, {
    status: 'completed',
    role: 'student',
    enrolled: 1,
    reusedAccount: true,
  });
  assert.equal(calls.some(({ type, name }) => (
    type === 'rpc' && name === 'complete_registration_request_with_identity'
  )), false);
  assert.ok(calls.some(({ type, name }) => type === 'rpc' && name === 'cancel_registration_request'));
  assert.ok(calls.some(({ type, name }) => type === 'rpc' && name === 'enroll_student_in_assigned_courses'));
  assert.deepEqual(existingProfile, profileBefore);
  assert.equal(calls.some(({ type }) => type === 'updateUser'), false);
  assert.equal(calls.some(({ type, name }) => (
    type === 'rpc'
    && ['enroll_student_in_assigned_courses', 'cancel_registration_request'].includes(name)
  )), true);
});

test('by default a Professor can no longer create a new Student account with a temporary password (invitation-only)', async () => {
  const previous = process.env.SECURITRES_ALLOW_PROFESSOR_CREATED_STUDENTS;
  delete process.env.SECURITRES_ALLOW_PROFESSOR_CREATED_STUDENTS;
  try {
    const { dependencies, calls } = createDependencies({ callerRole: 'professor' });
    const response = await invoke(dependencies, 'POST', {
      action: 'register-student',
      email: 'brand.new@ua.edu.ph',
      fullName: 'Brand New',
      studentNumber: '2026-0999',
      temporaryPassword: 'professor-chosen-password',
      homeProgramId: programId,
      courseIds: [courseId],
    });
    assert.equal(response.statusCode, 410);
    assert.match(response.body.error, /created by invitation/);
    assert.equal(calls.some(({ type }) => type === 'createUser'), false, 'no Auth account was created');
    assert.equal(calls.some(({ type, name }) => type === 'rpc' && name === 'prepare_registration_request'), false);
  } finally {
    if (previous === undefined) delete process.env.SECURITRES_ALLOW_PROFESSOR_CREATED_STUDENTS;
    else process.env.SECURITRES_ALLOW_PROFESSOR_CREATED_STUDENTS = previous;
  }
});

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createRegistrationHandler } from '../api/registration.js';

const deanId = '00000000-0000-4000-8000-000000000001';
const professorId = '00000000-0000-4000-8000-000000000002';
const studentId = '00000000-0000-4000-8000-000000000003';
const programId = '00000000-0000-4000-8000-000000000004';
const courseId = '00000000-0000-4000-8000-000000000005';
const requestId = '00000000-0000-4000-8000-000000000006';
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
      return { data: rpcResponses[name] ?? null, error: rpcErrors[name] ?? null };
    },
  };
  const serviceSupabase = { auth: { admin: {} } };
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
      return { id, role: targetRole };
    },
    findUser: async (_client, email) => {
      calls.push({ type: 'lookup', email });
      return targetUser;
    },
    encryptName: (name, table, rowId, field) => ({ name, table, rowId, field }),
    invite: async (_client, email, id) => {
      calls.push({ type: 'invite', email, id });
      return {
        id: studentId,
        email,
        user_metadata: { registration_request_id: id },
      };
    },
  };
  return { dependencies, calls };
}

async function invoke(dependencies, method, body, query = {}) {
  const response = createResponse();
  const handler = createRegistrationHandler(dependencies);
  await handler({ method, body, query, headers: {} }, response);
  return response;
}

test('new Student invitation completes through caller-scoped RPCs with an encrypted profile name', async () => {
  const { dependencies, calls } = createDependencies({
    callerRole: 'professor',
    rpcResponses: {
      prepare_registration_request: requestId,
      complete_registration_request: {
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
    homeProgramId: programId,
    courseIds: [courseId],
  });

  assert.equal(response.statusCode, 201);
  assert.equal(response.body.role, 'student');
  assert.equal(response.body.reusedAccount, false);
  assert.deepEqual(calls.map(({ type, name }) => [type, name]), [
    ['lookup', undefined],
    ['rpc', 'prepare_registration_request'],
    ['invite', undefined],
    ['rpc', 'complete_registration_request'],
  ]);
  assert.equal(calls[0].email, 'new.student@ua.edu.ph');
  assert.equal(calls[2].id, requestId);
  assert.deepEqual(calls[3].args.p_full_name_envelope, {
    name: 'New Student',
    table: 'profiles',
    rowId: studentId,
    field: 'full_name',
  });
});

test('existing Student accounts are reused without invitation or home-program mutation', async () => {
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
  assert.equal(calls.some(({ type }) => type === 'invite'), false);
  assert.equal(calls.some(({ type, name }) => type === 'rpc' && name === 'prepare_registration_request'), false);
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
    assert.equal(calls.some(({ type }) => type === 'invite'), false);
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
    homeProgramId: programId,
    courseIds: [courseId, courseId],
  });
  assert.equal(response.statusCode, 400);
  assert.equal(calls.length, 0);
});

test('a completed invitation is reported as unconfirmed when Auth created the user but returned an email error', async () => {
  const targetUser = {
    id: studentId,
    email: 'new@ua.edu.ph',
    user_metadata: { registration_request_id: requestId },
  };
  const { dependencies, calls } = createDependencies({
    callerRole: 'professor',
    rpcResponses: {
      prepare_registration_request: requestId,
      complete_registration_request: {
        status: 'registered',
        role: 'student',
        user_id: studentId,
        enrolled: 1,
      },
    },
  });
  dependencies.invite = async () => {
    throw new Error('mail delivery failed');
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
    homeProgramId: programId,
    courseIds: [courseId],
  });

  assert.equal(response.statusCode, 202);
  assert.equal(response.body.invitationStatus, 'unconfirmed');
  assert.match(response.body.message, /email delivery could not be confirmed/i);
  const completion = calls.find(({ type, name }) => (
    type === 'rpc' && name === 'complete_registration_request'
  ));
  assert.deepEqual(completion.args.p_full_name_envelope, {
    name: 'New Student',
    table: 'profiles',
    rowId: studentId,
    field: 'full_name',
  });
});

test('a Dean can register a Professor and authorize multiple programs through the trusted provisioning RPC', async () => {
  const professorAuthUser = {
    id: studentId,
    email: 'professor@ua.edu.ph',
    user_metadata: { registration_request_id: requestId },
  };
  const { dependencies, calls } = createDependencies({
    callerRole: 'dean',
    rpcResponses: {
      prepare_registration_request: requestId,
      complete_registration_request: {
        status: 'registered',
        role: 'professor',
        user_id: studentId,
      },
    },
  });
  dependencies.findUser = async () => null;
  dependencies.invite = async (_client, email, id) => {
    calls.push({ type: 'invite', email, id });
    return professorAuthUser;
  };
  const secondProgramId = '00000000-0000-4000-8000-000000000007';
  const response = await invoke(dependencies, 'POST', {
    action: 'register-professor',
    email: 'professor@ua.edu.ph',
    fullName: 'Professor Name',
    programIds: [programId, secondProgramId],
    courseIds: [courseId, '00000000-0000-4000-8000-000000000008'],
  });

  assert.equal(response.statusCode, 201);
  assert.equal(response.body.role, 'professor');
  const prepareCall = calls.find(({ type, name }) => type === 'rpc' && name === 'prepare_registration_request');
  assert.deepEqual(prepareCall.args.p_program_ids, [programId, secondProgramId]);
  assert.deepEqual(prepareCall.args.p_course_ids, [courseId, '00000000-0000-4000-8000-000000000008']);
  assert.equal(calls.some(({ type }) => type === 'invite'), true);
  assert.equal(calls.some(({ type, name }) => type === 'rpc' && name === 'complete_registration_request'), true);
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
      complete_registration_request: {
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
  assert.equal(calls.some(({ type }) => type === 'invite'), false);
  assert.ok(calls.some(({ type, name }) => type === 'rpc' && name === 'complete_registration_request'));
});

test('a retry of an incomplete Student invitation completes the same request without creating another Auth account', async () => {
  const invitedStudent = {
    id: studentId,
    email: 'new@ua.edu.ph',
    user_metadata: { registration_request_id: requestId },
  };
  const { dependencies, calls } = createDependencies({
    callerRole: 'professor',
    targetUser: invitedStudent,
    targetRole: 'student',
    rpcResponses: {
      is_registration_request_pending_for_caller: true,
      prepare_registration_request: requestId,
      complete_registration_request: {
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
    homeProgramId: programId,
    courseIds: [courseId],
  });

  assert.equal(response.statusCode, 200);
  assert.equal(response.body.reusedAccount, true);
  assert.equal(calls.some(({ type }) => type === 'invite'), false);
  const completion = calls.find(({ type, name }) => type === 'rpc' && name === 'complete_registration_request');
  assert.equal(completion.args.p_request_id, requestId);
  assert.equal(completion.args.p_auth_user_id, studentId);
});

test('new-account invitations do not store plaintext names in Auth metadata', () => {
  const inviteStart = registrationApiSource.indexOf('async function inviteUser(');
  const inviteBody = registrationApiSource.slice(
    inviteStart,
    registrationApiSource.indexOf('async function handleOptions(', inviteStart),
  );
  assert.notEqual(inviteStart, -1);
  assert.match(inviteBody, /registration_request_id/);
  assert.doesNotMatch(inviteBody, /full_name/);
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
  assert.equal(calls.some(({ type, name }) => type === 'rpc' && name === 'complete_registration_request'), false);
  assert.ok(calls.some(({ type, name }) => type === 'rpc' && name === 'enroll_student_in_assigned_courses'));
});

test('an existing Student found during an invitation race is enrolled without changing their profile', async () => {
  const racedStudent = {
    id: studentId,
    email: 'existing@ua.edu.ph',
    user_metadata: {},
  };
  const existingProfile = {
    id: studentId,
    role: 'student',
    program_id: '00000000-0000-4000-8000-000000000007',
    full_name: null,
    full_name_envelope: { existing: 'encrypted-name' },
  };
  const profileBefore = structuredClone(existingProfile);
  const { dependencies, calls } = createDependencies({
    callerRole: 'professor',
    targetRole: 'student',
    rpcResponses: {
      prepare_registration_request: requestId,
      complete_registration_request: {
        status: 'completed',
        role: 'student',
        user_id: studentId,
        enrolled: 1,
      },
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
  dependencies.invite = async () => {
    calls.push({ type: 'invite' });
    throw new Error('invitation result was not confirmed');
  };

  const response = await invoke(dependencies, 'POST', {
    action: 'register-student',
    email: 'existing@ua.edu.ph',
    fullName: 'Existing Student',
    homeProgramId: programId,
    courseIds: [courseId],
  });

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, {
    status: 'completed',
    role: 'student',
    user_id: studentId,
    enrolled: 1,
    reusedAccount: true,
  });
  const completion = calls.find(({ type, name }) => (
    type === 'rpc' && name === 'complete_registration_request'
  ));
  assert.equal(completion.args.p_request_id, requestId);
  assert.equal(completion.args.p_auth_user_id, studentId);
  assert.deepEqual(completion.args.p_full_name_envelope, {
    name: 'Existing Student',
    table: 'profiles',
    rowId: studentId,
    field: 'full_name',
  });
  assert.deepEqual(existingProfile, profileBefore);
  assert.equal(calls.some(({ type, name }) => (
    type === 'rpc'
    && ['enroll_student_in_assigned_courses', 'cancel_registration_request'].includes(name)
  )), false);
});

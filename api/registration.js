import { randomUUID } from 'node:crypto';
import {
  ApiError,
  authenticateRequest,
  decryptText,
  encryptText,
  getProfile,
  requireRole,
  respondWithError,
  sendJson,
} from './_lib/secure-data.js';
import { createStudentNumberIndex } from './_lib/student-number-index.js';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const usersPerPage = 1000;
const maxUserPages = 100;

export function normalizeEmail(value) {
  if (typeof value !== 'string') throw new ApiError(400, 'Enter a valid email address.');
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !emailPattern.test(email)) {
    throw new ApiError(400, 'Enter a valid email address.');
  }
  return email;
}

export function requireFullName(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 160) {
    throw new ApiError(400, 'Enter a name of 1 to 160 characters.');
  }
  return value.trim();
}

export function requireStudentNumber(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 80) {
    throw new ApiError(400, 'Enter a student number of 1 to 80 characters.');
  }
  return value.trim();
}

function requireTemporaryPassword(value) {
  if (typeof value !== 'string' || value.length < 8 || value.length > 128) {
    throw new ApiError(400, 'Temporary Password must be 8 to 128 characters.');
  }
  return value;
}

function requireUuid(value, label) {
  if (typeof value !== 'string' || !uuidPattern.test(value)) {
    throw new ApiError(400, `A valid ${label} is required.`);
  }
  return value;
}

function requireUuidList(value, label, { allowEmpty = false, max = 100 } = {}) {
  if (!Array.isArray(value) || value.length > max
      || (!allowEmpty && value.length === 0)
      || value.some((id) => typeof id !== 'string' || !uuidPattern.test(id))
      || new Set(value).size !== value.length) {
    throw new ApiError(400, `Select valid ${label}${allowEmpty ? '' : ' (at least one is required)'}.`);
  }
  return value;
}

function mapRpcError(error) {
  if (error?.code === '42501') {
    throw new ApiError(403, 'You are not authorized to perform this registration operation.');
  }
  if (error?.code === '23505') {
    throw new ApiError(409, 'A conflicting registration or assignment already exists.');
  }
  if (['22023', '23514'].includes(error?.code)) {
    throw new ApiError(400, 'The registration details are invalid.');
  }
  if (error?.code === '40901' && error?.message?.includes('Student registration is still in progress')) {
    throw new ApiError(409, 'This Student is still being registered. Retry after registration completes.');
  }
  if (['40001', '40901', 'P0001'].includes(error?.code)) {
    throw new ApiError(409, 'The account or authorization changed. Refresh and retry.');
  }
  throw error;
}

async function callRpc(userSupabase, functionName, args) {
  const { data, error } = await userSupabase.rpc(functionName, args);
  if (error) mapRpcError(error);
  return data;
}

export async function findAuthUserByEmail(serviceSupabase, email) {
  for (let page = 1; page <= maxUserPages; page += 1) {
    const { data, error } = await serviceSupabase.auth.admin.listUsers({
      page,
      perPage: usersPerPage,
    });
    if (error) throw error;
    const users = data?.users || [];
    const match = users.find((user) => user.email?.trim().toLowerCase() === email);
    if (match) return match;
    if (users.length < usersPerPage) return null;
  }
  throw new ApiError(503, 'The account directory could not be searched safely. Contact support.');
}

async function getAccountProfile(serviceSupabase, authUser, profileFor = getProfile) {
  try {
    return await profileFor(serviceSupabase, authUser.id);
  } catch (error) {
    if (error instanceof ApiError && error.status === 403) {
      throw new ApiError(409, 'The account profile is still being provisioned. Retry shortly.');
    }
    throw error;
  }
}

async function cancelRequest(userSupabase, requestId) {
  await callRpc(userSupabase, 'cancel_registration_request', {
    p_request_id: requestId,
  });
}

async function isPendingRequestForCaller(userSupabase, requestId) {
  return callRpc(userSupabase, 'is_registration_request_pending_for_caller', {
    p_request_id: requestId,
  });
}

async function prepareRequest(userSupabase, {
  requestId = randomUUID(),
  email,
  requestedRole,
  homeProgramId = null,
  programIds = [],
  courseIds,
}) {
  return callRpc(userSupabase, 'prepare_registration_request', {
    p_request_id: requestId,
    p_email: email,
    p_requested_role: requestedRole,
    p_home_program_id: homeProgramId,
    p_program_ids: [...programIds].sort(),
    p_course_ids: [...courseIds].sort(),
  });
}

async function completeRequest(
  serviceSupabase,
  actorId,
  authUser,
  requestId,
  {
    fullName = null,
    studentNumberEnvelope = null,
    studentNumberIndex = null,
    programEnvelope = null,
    updateExistingProfessorName = false,
  } = {},
  encryptName = encryptText,
) {
  return callRpc(serviceSupabase, 'complete_registration_request_with_identity', {
    p_actor_id: actorId,
    p_request_id: requestId,
    p_auth_user_id: authUser.id,
    p_full_name_envelope: fullName
      ? encryptName(fullName, 'profiles', authUser.id, 'full_name')
      : null,
    p_student_number_envelope: studentNumberEnvelope,
    p_student_number_index: studentNumberIndex,
    p_program_envelope: programEnvelope,
    p_update_existing_professor_name: updateExistingProfessorName,
  });
}

function existingIdentityValue(profile, field) {
  const envelopeField = `${field}_envelope`;
  const plaintext = profile?.[field];
  if (profile?.[envelopeField]) {
    return {
      value: decryptText(profile[envelopeField], plaintext, 'profiles', profile.id, field),
      envelope: profile[envelopeField],
    };
  }
  if (typeof plaintext === 'string' && plaintext.trim()) {
    throw new ApiError(409, `The existing Student ${field.replaceAll('_', ' ')} must be repaired through the profile workflow before registration can continue.`);
  }
  return { value: null, envelope: null };
}

async function buildStudentIdentity(userSupabase, profile, body, encryptName = encryptText) {
  const name = existingIdentityValue(profile, 'full_name');
  const number = existingIdentityValue(profile, 'student_number');
  const academicProgram = existingIdentityValue(profile, 'program');
  if (!number.envelope && profile?.student_number_index) {
    throw new ApiError(409, 'The existing Student number must be repaired through the profile workflow before registration can continue.');
  }

  const homeProgramId = profile?.program_id || requireUuid(body?.homeProgramId, 'home program');
  const options = await callRpc(userSupabase, 'registration_options', {});
  const selectedProgram = (options?.programs || []).find((program) => program.id === homeProgramId);
  if (!selectedProgram) {
    throw new ApiError(403, 'You are not authorized to complete this Student home program.');
  }

  const fullName = name.value || requireFullName(body?.fullName);
  const studentNumber = number.value || requireStudentNumber(body?.studentNumber);
  const programName = academicProgram.value || selectedProgram.canonical_name;
  if (typeof programName !== 'string' || !programName.trim()) {
    throw new ApiError(409, 'The Student academic program must be repaired before registration can continue.');
  }

  const studentNumberIndex = createStudentNumberIndex(studentNumber);
  if (profile?.student_number_index
      && profile.student_number_index !== studentNumberIndex) {
    throw new ApiError(409, 'The Student number does not match the existing account.');
  }

  return {
    homeProgramId,
    fullName,
    studentNumberEnvelope: number.envelope
      || encryptName(studentNumber, 'profiles', profile.id, 'student_number'),
    studentNumberIndex,
    programEnvelope: academicProgram.envelope
      || encryptName(programName.trim(), 'profiles', profile.id, 'program'),
  };
}

async function validateNewStudentIdentity(userSupabase, body) {
  const fullName = requireFullName(body?.fullName);
  const studentNumber = requireStudentNumber(body?.studentNumber);
  const homeProgramId = requireUuid(body?.homeProgramId, 'home program');
  const options = await callRpc(userSupabase, 'registration_options', {});
  const program = (options?.programs || []).find((item) => item.id === homeProgramId);
  if (!program || typeof program.canonical_name !== 'string' || !program.canonical_name.trim()) {
    throw new ApiError(403, 'You are not authorized to complete this Student home program.');
  }
  return {
    fullName,
    studentNumber,
    studentNumberIndex: createStudentNumberIndex(studentNumber),
    homeProgramId,
    programName: program.canonical_name.trim(),
  };
}

function encryptNewStudentIdentity(profileId, validated, encryptName = encryptText) {
  return {
    homeProgramId: validated.homeProgramId,
    fullName: validated.fullName,
    studentNumberEnvelope: encryptName(
      validated.studentNumber,
      'profiles',
      profileId,
      'student_number',
    ),
    studentNumberIndex: validated.studentNumberIndex,
    programEnvelope: encryptName(
      validated.programName,
      'profiles',
      profileId,
      'program',
    ),
  };
}

async function createAuthUser(serviceSupabase, email, requestId, password) {
  const { data, error } = await serviceSupabase.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: {
      registration_request_id: requestId,
    },
  });
  if (error) throw error;
  if (!data?.user?.id) {
    throw new ApiError(502, 'The account service did not return an account. Retry the request.');
  }
  return data.user;
}

async function handleOptions(res, userSupabase) {
  const data = await callRpc(userSupabase, 'registration_options', {});
  const professors = (data?.professors || []).map((professor) => {
    const fullName = decryptText(
      professor.full_name_envelope,
      professor.full_name,
      'profiles',
      professor.id,
      'full_name',
    );
    if (!fullName?.trim()) {
      throw new ApiError(503, 'A Professor profile name could not be verified.');
    }
    return {
      id: professor.id,
      program_id: professor.program_id,
      full_name: fullName,
    };
  });
  return sendJson(res, 200, {
    ...data,
    courses: (data?.courses || []).map((course) => ({
      ...course,
      professor_name: professors.find((professor) => (
        professor.id === course.professor_id && professor.program_id === course.program_id
      ))?.full_name || null,
    })),
    professors,
  });
}

async function handleProfessorRegistration(
  body,
  res,
  serviceSupabase,
  userSupabase,
  profile,
  { findUser = findAuthUserByEmail, profileFor = getProfile, encryptName = encryptText, createUser = createAuthUser } = {},
) {
  requireRole(profile, 'dean');
  const email = normalizeEmail(body?.email);
  const fullName = requireFullName(body?.fullName);
  const programIds = requireUuidList(body?.programIds, 'authorized programs', { max: 30 });
  const courseIds = requireUuidList(body?.courseIds, 'course offerings');
  const authUser = await findUser(serviceSupabase, email);

  if (authUser) {
    const targetProfile = await getAccountProfile(serviceSupabase, authUser, profileFor);
    if (targetProfile.role === 'dean') {
      throw new ApiError(409, 'This email already belongs to a Dean account.');
    }
    if (targetProfile.role === 'professor') {
      const requestId = await prepareRequest(userSupabase, {
        email,
        requestedRole: 'professor',
        programIds,
        courseIds,
      });
      const result = await completeRequest(serviceSupabase, profile.id, authUser, requestId, {
        fullName,
        updateExistingProfessorName: true,
      }, encryptName);
      return sendJson(res, 200, result);
    }
    const pendingRequestId = authUser.user_metadata?.registration_request_id;
    if (!uuidPattern.test(pendingRequestId || '')) {
      throw new ApiError(409, 'This email already belongs to a Student account.');
    }
    if (!await isPendingRequestForCaller(userSupabase, pendingRequestId)) {
      throw new ApiError(409, 'This email already belongs to a Student account.');
    }
    const requestId = await prepareRequest(userSupabase, {
      requestId: pendingRequestId,
      email,
      requestedRole: 'professor',
      programIds,
      courseIds,
    });
    if (requestId !== pendingRequestId) {
      throw new ApiError(409, 'The pending registration request does not match this account. Retry or contact support.');
    }
    const result = await completeRequest(serviceSupabase, profile.id, authUser, requestId, { fullName }, encryptName);
    return sendJson(res, 200, result);
  }

  const temporaryPassword = requireTemporaryPassword(body?.temporaryPassword);
  const requestId = await prepareRequest(userSupabase, {
    email,
    requestedRole: 'professor',
    programIds,
    courseIds,
  });
  let createdUser;
  try {
    createdUser = await createUser(serviceSupabase, email, requestId, temporaryPassword);
  } catch {
    const racedUser = await findUser(serviceSupabase, email);
    if (racedUser?.user_metadata?.registration_request_id === requestId) {
      createdUser = racedUser;
    } else {
      await cancelRequest(userSupabase, requestId);
      if (racedUser) {
        throw new ApiError(409, 'This email is already registered to another account.');
      }
      throw new ApiError(502, 'The Professor account could not be created. Retry the request.');
    }
  }
  const result = await completeRequest(serviceSupabase, profile.id, createdUser, requestId, { fullName }, encryptName);
  return sendJson(res, 201, result);
}

async function handleStudentRegistration(
  body,
  res,
  serviceSupabase,
  userSupabase,
  profile,
  { findUser = findAuthUserByEmail, profileFor = getProfile, encryptName = encryptText, createUser = createAuthUser } = {},
) {
  requireRole(profile, 'professor');
  const email = normalizeEmail(body?.email);
  const courseIds = requireUuidList(body?.courseIds, 'assigned courses');
  const authUser = await findUser(serviceSupabase, email);

  if (authUser) {
    const targetProfile = await getAccountProfile(serviceSupabase, authUser, profileFor);
    if (targetProfile.role !== 'student') {
      throw new ApiError(409, `This email already belongs to a ${targetProfile.role} account.`);
    }
    const pendingRequestId = authUser.user_metadata?.registration_request_id;
    if (pendingRequestId) {
      if (!uuidPattern.test(pendingRequestId)) {
        throw new ApiError(409, 'The account has an invalid pending registration marker.');
      }
      if (await isPendingRequestForCaller(userSupabase, pendingRequestId)) {
        const identity = await buildStudentIdentity(userSupabase, targetProfile, body, encryptName);
        const requestId = await prepareRequest(userSupabase, {
          requestId: pendingRequestId,
          email,
          requestedRole: 'student',
          homeProgramId: identity.homeProgramId,
          courseIds,
        });
        if (requestId !== pendingRequestId) {
          throw new ApiError(409, 'The pending registration request does not match this account. Retry or contact support.');
        }
        const result = await completeRequest(serviceSupabase, profile.id, authUser, requestId, identity, encryptName);
        return sendJson(res, 200, { ...result, reusedAccount: true });
      }
    }

    const identityIsComplete = Boolean(
      targetProfile.full_name_envelope
      && targetProfile.student_number_envelope
      && targetProfile.student_number_index
      && targetProfile.program_envelope
      && targetProfile.program_id,
    );
    if (!identityIsComplete) {
      const identity = await buildStudentIdentity(userSupabase, targetProfile, body, encryptName);
      const requestId = await prepareRequest(userSupabase, {
        email,
        requestedRole: 'student',
        homeProgramId: identity.homeProgramId,
        courseIds,
      });
      const result = await completeRequest(serviceSupabase, profile.id, authUser, requestId, identity, encryptName);
      return sendJson(res, 200, { ...result, reusedAccount: true });
    }

    const enrolled = await callRpc(userSupabase, 'enroll_student_in_assigned_courses', {
      p_student_id: authUser.id,
      p_course_ids: courseIds,
    });
    return sendJson(res, 200, { status: 'completed', role: 'student', enrolled, reusedAccount: true });
  }

  // New Student accounts are created by invitation (api/invitations.js): the Student chooses
  // their own password. Professor-set temporary passwords stay disabled unless explicitly
  // re-enabled for a transition period.
  if (process.env.SECURITRES_ALLOW_PROFESSOR_CREATED_STUDENTS !== '1') {
    throw new ApiError(410, 'New Student accounts are created by invitation. Use "Invite a Student" instead.');
  }
  const temporaryPassword = requireTemporaryPassword(body?.temporaryPassword);
  const newStudentIdentity = await validateNewStudentIdentity(userSupabase, body);
  const requestId = await prepareRequest(userSupabase, {
    email,
    requestedRole: 'student',
    homeProgramId: newStudentIdentity.homeProgramId,
    courseIds,
  });
  let createdUser;
  try {
    createdUser = await createUser(serviceSupabase, email, requestId, temporaryPassword);
  } catch {
    const racedUser = await findUser(serviceSupabase, email);
    if (racedUser?.user_metadata?.registration_request_id === requestId) {
      createdUser = racedUser;
    } else if (racedUser) {
      const targetProfile = await getAccountProfile(serviceSupabase, racedUser, profileFor);
      if (targetProfile.role !== 'student') {
        await cancelRequest(userSupabase, requestId);
        throw new ApiError(409, `This email already belongs to a ${targetProfile.role} account.`);
      }
      const identityIsComplete = Boolean(
        targetProfile.full_name_envelope
        && targetProfile.student_number_envelope
        && targetProfile.student_number_index
        && targetProfile.program_envelope
        && targetProfile.program_id,
      );
      if (identityIsComplete) {
        await cancelRequest(userSupabase, requestId);
        const enrolled = await callRpc(userSupabase, 'enroll_student_in_assigned_courses', {
          p_student_id: racedUser.id,
          p_course_ids: courseIds,
        });
        return sendJson(res, 200, {
          status: 'completed',
          role: 'student',
          enrolled,
          reusedAccount: true,
        });
      }
      const identity = await buildStudentIdentity(userSupabase, targetProfile, body, encryptName);
      const result = await completeRequest(serviceSupabase, profile.id, racedUser, requestId, identity, encryptName);
      return sendJson(res, 200, {
        ...result,
        reusedAccount: true,
      });
    } else {
      await cancelRequest(userSupabase, requestId);
      throw new ApiError(502, 'The Student account could not be created. Retry the request.');
    }
  }
  const identity = encryptNewStudentIdentity(createdUser.id, newStudentIdentity, encryptName);
  const result = await completeRequest(serviceSupabase, profile.id, createdUser, requestId, identity, encryptName);
  return sendJson(res, 201, { ...result, reusedAccount: false });
}

async function handleExistingStudentEnrollment(
  body,
  res,
  serviceSupabase,
  userSupabase,
  profile,
  { findUser = findAuthUserByEmail, profileFor = getProfile } = {},
) {
  requireRole(profile, 'professor');
  const email = normalizeEmail(body?.email);
  const courseIds = requireUuidList(body?.courseIds, 'assigned courses');
  const authUser = await findUser(serviceSupabase, email);
  if (!authUser) throw new ApiError(404, 'No account exists for this email.');
  const targetProfile = await getAccountProfile(serviceSupabase, authUser, profileFor);
  if (targetProfile.role !== 'student') {
    throw new ApiError(409, `This email already belongs to a ${targetProfile.role} account.`);
  }
  const enrolled = await callRpc(userSupabase, 'enroll_student_in_assigned_courses', {
    p_student_id: authUser.id,
    p_course_ids: courseIds,
  });
  return sendJson(res, 200, { status: 'completed', role: 'student', enrolled, reusedAccount: true });
}

async function handleProfessorProgram(
  body,
  serviceSupabase,
  userSupabase,
  profile,
  revoke = false,
  { profileFor = getProfile } = {},
) {
  requireRole(profile, 'dean');
  const professorId = requireUuid(body?.professorId, 'Professor');
  const programId = requireUuid(body?.programId, 'program');
  const targetProfile = await getAccountProfile(serviceSupabase, { id: professorId }, profileFor);
  if (targetProfile.role !== 'professor') {
    throw new ApiError(409, 'Select a Professor account.');
  }
  const functionName = revoke
    ? 'revoke_professor_program_authorization'
    : 'grant_professor_program_authorization';
  const data = await callRpc(userSupabase, functionName, {
    p_professor_id: professorId,
    p_program_id: programId,
  });
  return sendJson(res, 200, { result: data });
}

async function handleCourseAssignment(body, res, userSupabase, profile) {
  requireRole(profile, 'dean');
  const courseId = requireUuid(body?.courseId, 'course offering');
  const professorId = requireUuid(body?.professorId, 'Professor');
  await callRpc(userSupabase, 'assign_professor_to_course_offering', {
    p_course_id: courseId,
    p_professor_id: professorId,
  });
  return sendJson(res, 200, { assigned: true });
}

async function handleCourseReassignment(body, res, userSupabase, profile) {
  requireRole(profile, 'dean');
  const courseId = requireUuid(body?.courseId, 'course offering');
  const professorId = requireUuid(body?.professorId, 'Professor');
  await callRpc(userSupabase, 'reassign_professor_to_course_offering', {
    p_course_id: courseId,
    p_professor_id: professorId,
  });
  return sendJson(res, 200, { assigned: true });
}

async function handleAddCourseProfessor(body, res, userSupabase, profile) {
  requireRole(profile, 'dean');
  const courseId = requireUuid(body?.courseId, 'course');
  const professorId = requireUuid(body?.professorId, 'Professor');
  const offeringId = await callRpc(userSupabase, 'add_professor_to_existing_course', {
    p_course_id: courseId,
    p_professor_id: professorId,
  });
  return sendJson(res, 201, { courseId: offeringId });
}

async function handleCourseCreation(body, res, userSupabase, profile) {
  requireRole(profile, 'dean');
  const programId = requireUuid(body?.programId, 'program');
  const courseCode = typeof body?.courseCode === 'string' ? body.courseCode.trim() : '';
  const courseName = typeof body?.courseName === 'string' ? body.courseName.trim() : '';
  if (!courseCode || !courseName || courseCode.length > 40 || courseName.length > 160) {
    throw new ApiError(400, 'Enter a valid course code and course name.');
  }
  const courseId = await callRpc(userSupabase, 'create_course_offering_for_program', {
    p_course_code: courseCode,
    p_course_name: courseName,
    p_section: null,
    p_program_id: programId,
    p_professor_id: null,
  });
  return sendJson(res, 201, { courseId });
}

export function createRegistrationHandler(dependencies = {}) {
  const authenticate = dependencies.authenticate || authenticateRequest;
  const services = {
    findUser: dependencies.findUser || findAuthUserByEmail,
    profileFor: dependencies.profileFor || getProfile,
    encryptName: dependencies.encryptName || encryptText,
    createUser: dependencies.createUser || createAuthUser,
  };

  return async function registrationHandler(req, res) {
    try {
      const { user, supabase, userSupabase } = await authenticate(req);
      const profile = await services.profileFor(supabase, user.id);
      if (req.method === 'GET') {
        if (req.query?.action !== 'options') throw new ApiError(400, 'Unknown registration request.');
        if (!['dean', 'professor'].includes(profile.role)) {
          throw new ApiError(403, 'Only a Dean or Professor can access registration tools.');
        }
        return await handleOptions(res, userSupabase);
      }
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'GET, POST');
        return sendJson(res, 405, { error: 'Method not allowed.' });
      }

      const action = req.body?.action;
      if (action === 'enroll-existing-student') {
        return await handleExistingStudentEnrollment(
          req.body,
          res,
          supabase,
          userSupabase,
          profile,
          services,
        );
      }
      if (action === 'grant-professor-program') {
        return await handleProfessorProgram(req.body, supabase, userSupabase, profile, false, services);
      }
      if (action === 'revoke-professor-program') {
        return await handleProfessorProgram(req.body, supabase, userSupabase, profile, true, services);
      }
      if (action === 'assign-course') {
        return await handleCourseAssignment(req.body, res, userSupabase, profile);
      }
      if (action === 'reassign-course') {
        return await handleCourseReassignment(req.body, res, userSupabase, profile);
      }
      if (action === 'add-course-professor') {
        return await handleAddCourseProfessor(req.body, res, userSupabase, profile);
      }
      if (action === 'create-course') {
        return await handleCourseCreation(req.body, res, userSupabase, profile);
      }
      if (action === 'register-professor') {
        return await handleProfessorRegistration(
          req.body,
          res,
          supabase,
          userSupabase,
          profile,
          services,
        );
      }
      if (action === 'register-student') {
        return await handleStudentRegistration(
          req.body,
          res,
          supabase,
          userSupabase,
          profile,
          services,
        );
      }
      throw new ApiError(400, 'Unknown registration request.');
    } catch (error) {
      return respondWithError(res, error);
    }
  };
}

export default createRegistrationHandler();

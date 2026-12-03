import { randomUUID } from 'node:crypto';
import {
  ApiError,
  authenticateRequest,
  encryptText,
  getProfile,
  requireRole,
  respondWithError,
  sendJson,
} from './_lib/secure-data.js';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const usersPerPage = 1000;
const maxUserPages = 100;

function normalizeEmail(value) {
  if (typeof value !== 'string') throw new ApiError(400, 'Enter a valid email address.');
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !emailPattern.test(email)) {
    throw new ApiError(400, 'Enter a valid email address.');
  }
  return email;
}

function requireFullName(value) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 160) {
    throw new ApiError(400, 'Enter a name of 1 to 160 characters.');
  }
  return value.trim();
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

async function findAuthUserByEmail(serviceSupabase, email) {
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
  email,
  requestedRole,
  homeProgramId = null,
  programIds = [],
  courseIds,
}) {
  return callRpc(userSupabase, 'prepare_registration_request', {
    p_request_id: randomUUID(),
    p_email: email,
    p_requested_role: requestedRole,
    p_home_program_id: homeProgramId,
    p_program_ids: [...programIds].sort(),
    p_course_ids: [...courseIds].sort(),
  });
}

async function completeRequest(userSupabase, authUser, requestId, fullName, encryptName = encryptText) {
  return callRpc(userSupabase, 'complete_registration_request', {
    p_request_id: requestId,
    p_auth_user_id: authUser.id,
    p_full_name_envelope: fullName
      ? encryptName(fullName, 'profiles', authUser.id, 'full_name')
      : null,
  });
}

async function inviteUser(serviceSupabase, email, requestId) {
  const { data, error } = await serviceSupabase.auth.admin.inviteUserByEmail(email, {
    data: {
      registration_request_id: requestId,
    },
  });
  if (error) throw error;
  if (!data?.user?.id) {
    throw new ApiError(502, 'The invitation service did not return an account. Retry the request.');
  }
  return data.user;
}

async function handleOptions(res, userSupabase) {
  const data = await callRpc(userSupabase, 'registration_options', {});
  return sendJson(res, 200, data);
}

async function handleProfessorRegistration(
  body,
  res,
  serviceSupabase,
  userSupabase,
  profile,
  { findUser = findAuthUserByEmail, profileFor = getProfile, encryptName = encryptText, invite = inviteUser } = {},
) {
  requireRole(profile, 'dean');
  const email = normalizeEmail(body?.email);
  const fullName = requireFullName(body?.fullName);
  const programIds = requireUuidList(body?.programIds, 'authorized programs', { max: 30 });
  const courseIds = requireUuidList(body?.courseIds ?? [], 'course offerings', {
    allowEmpty: true,
  });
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
      const result = await completeRequest(userSupabase, authUser, requestId, null, encryptName);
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
      email,
      requestedRole: 'professor',
      programIds,
      courseIds,
    });
    const result = await completeRequest(userSupabase, authUser, requestId, fullName, encryptName);
    return sendJson(res, 200, result);
  }

  const requestId = await prepareRequest(userSupabase, {
    email,
    requestedRole: 'professor',
    programIds,
    courseIds,
  });
  let invitedUser;
  let invitationUnconfirmed = false;
  try {
    invitedUser = await invite(serviceSupabase, email, requestId);
  } catch {
    const racedUser = await findUser(serviceSupabase, email);
    if (racedUser?.user_metadata?.registration_request_id === requestId) {
      invitedUser = racedUser;
      invitationUnconfirmed = true;
    } else {
      await cancelRequest(userSupabase, requestId);
      if (racedUser) {
        throw new ApiError(409, 'This email is already registered to another account.');
      }
      throw new ApiError(502, 'The Professor invitation could not be sent. Retry the request.');
    }
  }
  const result = await completeRequest(userSupabase, invitedUser, requestId, fullName, encryptName);
  if (invitationUnconfirmed) {
    return sendJson(res, 202, {
      ...result,
      invitationStatus: 'unconfirmed',
      message: 'The account was provisioned, but email delivery could not be confirmed. Verify the invitation in Supabase Auth.',
    });
  }
  return sendJson(res, 201, result);
}

async function handleStudentRegistration(
  body,
  res,
  serviceSupabase,
  userSupabase,
  profile,
  { findUser = findAuthUserByEmail, profileFor = getProfile, encryptName = encryptText, invite = inviteUser } = {},
) {
  requireRole(profile, 'professor');
  const email = normalizeEmail(body?.email);
  const fullName = requireFullName(body?.fullName);
  const homeProgramId = requireUuid(body?.homeProgramId, 'home program');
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
        const requestId = await prepareRequest(userSupabase, {
          email,
          requestedRole: 'student',
          homeProgramId,
          courseIds,
        });
        const result = await completeRequest(userSupabase, authUser, requestId, fullName, encryptName);
        return sendJson(res, 200, { ...result, reusedAccount: true });
      }
    }
    const enrolled = await callRpc(userSupabase, 'enroll_student_in_assigned_courses', {
      p_student_id: authUser.id,
      p_course_ids: courseIds,
    });
    return sendJson(res, 200, { status: 'completed', role: 'student', enrolled, reusedAccount: true });
  }

  const requestId = await prepareRequest(userSupabase, {
    email,
    requestedRole: 'student',
    homeProgramId,
    courseIds,
  });
  let invitedUser;
  let invitationUnconfirmed = false;
  try {
    invitedUser = await invite(serviceSupabase, email, requestId);
  } catch {
    const racedUser = await findUser(serviceSupabase, email);
    if (racedUser?.user_metadata?.registration_request_id === requestId) {
      invitedUser = racedUser;
      invitationUnconfirmed = true;
    } else if (racedUser) {
      const targetProfile = await getAccountProfile(serviceSupabase, racedUser, profileFor);
      if (targetProfile.role !== 'student') {
        await cancelRequest(userSupabase, requestId);
        throw new ApiError(409, `This email already belongs to a ${targetProfile.role} account.`);
      }
      const result = await completeRequest(userSupabase, racedUser, requestId, fullName, encryptName);
      return sendJson(res, 200, {
        ...result,
        reusedAccount: true,
      });
    } else {
      await cancelRequest(userSupabase, requestId);
      throw new ApiError(502, 'The Student invitation could not be sent. Retry the request.');
    }
  }
  const result = await completeRequest(userSupabase, invitedUser, requestId, fullName, encryptName);
  if (invitationUnconfirmed) {
    return sendJson(res, 202, {
      ...result,
      invitationStatus: 'unconfirmed',
      message: 'The account was provisioned, but email delivery could not be confirmed. Verify the invitation in Supabase Auth.',
    });
  }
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

async function handleProfessorProgram(body, serviceSupabase, userSupabase, profile, revoke = false) {
  requireRole(profile, 'dean');
  const email = normalizeEmail(body?.email);
  const programId = requireUuid(body?.programId, 'program');
  const authUser = await findAuthUserByEmail(serviceSupabase, email);
  if (!authUser) throw new ApiError(404, 'No Professor account exists for this email.');
  const targetProfile = await getAccountProfile(serviceSupabase, authUser);
  if (targetProfile.role !== 'professor') {
    throw new ApiError(409, 'The email must belong to a Professor account.');
  }
  const functionName = revoke
    ? 'revoke_professor_program_authorization'
    : 'grant_professor_program_authorization';
  const data = await callRpc(userSupabase, functionName, {
    p_professor_id: authUser.id,
    p_program_id: programId,
  });
  return sendJson(res, 200, { result: data });
}

async function handleCourseAssignment(body, serviceSupabase, userSupabase, profile) {
  requireRole(profile, 'dean');
  const email = normalizeEmail(body?.email);
  const courseId = requireUuid(body?.courseId, 'course offering');
  const authUser = await findAuthUserByEmail(serviceSupabase, email);
  if (!authUser) throw new ApiError(404, 'No Professor account exists for this email.');
  const targetProfile = await getAccountProfile(serviceSupabase, authUser);
  if (targetProfile.role !== 'professor') {
    throw new ApiError(409, 'The email must belong to a Professor account.');
  }
  await callRpc(userSupabase, 'assign_professor_to_course_offering', {
    p_course_id: courseId,
    p_professor_id: authUser.id,
  });
  return sendJson(res, 200, { assigned: true });
}

async function handleCourseCreation(body, serviceSupabase, userSupabase, profile) {
  requireRole(profile, 'dean');
  const email = normalizeEmail(body?.email);
  const programId = requireUuid(body?.programId, 'program');
  const courseCode = typeof body?.courseCode === 'string' ? body.courseCode.trim() : '';
  const courseName = typeof body?.courseName === 'string' ? body.courseName.trim() : '';
  const section = typeof body?.section === 'string' ? body.section.trim() : '';
  if (!courseCode || !courseName || !section
      || courseCode.length > 40 || courseName.length > 160 || section.length > 40) {
    throw new ApiError(400, 'Enter a valid course code, course name, and section.');
  }
  const authUser = await findAuthUserByEmail(serviceSupabase, email);
  if (!authUser) throw new ApiError(404, 'No Professor account exists for this email.');
  const targetProfile = await getAccountProfile(serviceSupabase, authUser);
  if (targetProfile.role !== 'professor') {
    throw new ApiError(409, 'The email must belong to a Professor account.');
  }
  const courseId = await callRpc(userSupabase, 'create_course_offering_for_program', {
    p_course_code: courseCode,
    p_course_name: courseName,
    p_section: section,
    p_program_id: programId,
    p_professor_id: authUser.id,
  });
  return sendJson(res, 201, { courseId });
}

export function createRegistrationHandler(dependencies = {}) {
  const authenticate = dependencies.authenticate || authenticateRequest;
  const services = {
    findUser: dependencies.findUser || findAuthUserByEmail,
    profileFor: dependencies.profileFor || getProfile,
    encryptName: dependencies.encryptName || encryptText,
    invite: dependencies.invite || inviteUser,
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
        return await handleProfessorProgram(req.body, supabase, userSupabase, profile);
      }
      if (action === 'revoke-professor-program') {
        return await handleProfessorProgram(req.body, supabase, userSupabase, profile, true);
      }
      if (action === 'assign-course') {
        return await handleCourseAssignment(req.body, supabase, userSupabase, profile);
      }
      if (action === 'create-course') {
        return await handleCourseCreation(req.body, supabase, userSupabase, profile);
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

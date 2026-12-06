// Developer-only course and Professor management (the /admin page).
//
// Access: a signed-in Supabase account whose confirmed e-mail is listed in the ADMIN_EMAILS
// environment variable (comma-separated). It is checked on the server for every request. An
// empty or missing ADMIN_EMAILS turns the page off for everyone. The database functions it calls
// are executable only with the service-role key.
import { createServiceSupabaseClient } from './_lib/create-service-supabase-client.js';
import {
  buildInvitationLink,
  createInvitationToken,
  createMailTransporter,
  getAppOrigin,
  hashInvitationToken,
  safeErrorCode,
  sendInvitationEmail,
} from './_lib/invitations.js';
import {
  ApiError,
  authenticateRequest,
  decryptText,
  respondWithError,
  sendJson,
} from './_lib/secure-data.js';
import { normalizeEmail } from './registration.js';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function parseAdminEmails(value) {
  if (typeof value !== 'string') return new Set();
  return new Set(
    value.split(',').map((email) => email.trim().toLowerCase()).filter(Boolean),
  );
}

export function isDeveloper(user, env = process.env) {
  const allowed = parseAdminEmails(env.ADMIN_EMAILS);
  const email = typeof user?.email === 'string' ? user.email.trim().toLowerCase() : '';
  return Boolean(email && user?.email_confirmed_at && allowed.has(email));
}

function requireUuid(value, label) {
  if (typeof value !== 'string' || !uuidPattern.test(value)) {
    throw new ApiError(400, `Select a valid ${label}.`);
  }
  return value;
}

function optionalUuid(value, label) {
  if (value === undefined || value === null || value === '') return null;
  return requireUuid(value, label);
}

function requireText(value, label, max) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > max) throw new ApiError(400, `Enter a ${label} of 1 to ${max} characters.`);
  return text;
}

function mapRpcError(error) {
  const message = typeof error?.message === 'string' ? error.message : '';
  if (error?.code === '23505') throw new ApiError(409, message || 'This already exists.');
  if (['22023', '23514'].includes(error?.code)) throw new ApiError(400, message || 'The details are invalid.');
  if (error?.code === '42501') throw new ApiError(403, message || 'Not allowed.');
  throw error;
}

async function callRpc(service, name, args) {
  const { data, error } = await service.rpc(name, args);
  if (error) mapRpcError(error);
  return data;
}

function professorName(professor, decrypt) {
  try {
    return decrypt(professor.full_name_envelope, professor.full_name, 'profiles', professor.id, 'full_name') || '';
  } catch {
    return '';
  }
}

function person(row, decrypt) {
  return {
    id: row.id,
    email: row.email || '',
    fullName: professorName(row, decrypt),
    programIds: row.program_ids || [],
  };
}

async function handleOverview(res, service, decrypt) {
  const data = await callRpc(service, 'admin_overview', {});
  return sendJson(res, 200, {
    programs: (data?.programs || []).map((program) => ({
      id: program.id,
      canonical_name: program.canonical_name,
      dean_id: program.dean_id || null,
      courses: program.courses || 0,
      students: program.students || 0,
      pending_dean_invitation: program.pending_dean_invitation || null,
    })),
    courses: data?.courses || [],
    professors: (data?.professors || []).map((row) => person(row, decrypt)),
    deans: (data?.deans || []).map((row) => person(row, decrypt)),
  });
}

// Professor invitations have no program; Dean invitations are for one program without a Dean.
async function handleInvite(role, body, res, service, sendEmail, env, actor) {
  const email = normalizeEmail(body?.email);
  if (!env.APP_URL) throw new ApiError(503, 'APP_URL is not configured.');
  const origin = getAppOrigin(env.APP_URL);
  const token = createInvitationToken();
  const programId = role === 'dean' ? requireUuid(body?.programId, 'program') : null;
  const { data, error } = role === 'dean'
    ? await service.rpc('create_dean_invitation', {
      p_actor_id: actor, p_token_hash: hashInvitationToken(token), p_email: email, p_program_id: programId,
    })
    : await service.rpc('create_professor_invitation', {
      p_token_hash: hashInvitationToken(token), p_email: email,
    });
  if (error) mapRpcError(error);
  const invitation = Array.isArray(data) ? data[0] : data;
  const link = buildInvitationLink(origin, token);
  let programName = null;
  if (programId) {
    const overview = await callRpc(service, 'admin_overview', {});
    programName = (overview?.programs || []).find((program) => program.id === programId)?.canonical_name || null;
  }
  try {
    await sendEmail({
      to: invitation.email, role, programName, link, expiresAt: invitation.expires_at,
    });
    await service.rpc('record_account_invitation_email', {
      p_invitation_id: invitation.id, p_sent: true, p_error_code: null,
    });
    return sendJson(res, 201, { email: invitation.email, expiresAt: invitation.expires_at, emailed: true });
  } catch (sendError) {
    const code = safeErrorCode(sendError);
    await service.rpc('record_account_invitation_email', {
      p_invitation_id: invitation.id, p_sent: false, p_error_code: code,
    });
    // The developer may deliver the link by hand. It is single use and expires in 72 hours.
    return sendJson(res, 201, {
      email: invitation.email, expiresAt: invitation.expires_at, emailed: false, errorCode: code, link,
    });
  }
}

export function createAdminHandler(dependencies = {}) {
  const authenticate = dependencies.authenticate || authenticateRequest;
  const decrypt = dependencies.decrypt || decryptText;
  const env = dependencies.env || process.env;
  const serviceClient = dependencies.serviceClient
    || ((supabase) => supabase || createServiceSupabaseClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY));
  const sendEmail = dependencies.sendEmail
    || ((details) => sendInvitationEmail(createMailTransporter(env), details, env));

  return async function adminHandler(req, res) {
    try {
      const { user, supabase } = await authenticate(req);
      if (!isDeveloper(user, env)) throw new ApiError(403, 'This page is for developers only.');
      const service = serviceClient(supabase);

      if (req.method === 'GET') {
        if (req.query?.action !== 'overview') throw new ApiError(400, 'Unknown request.');
        return await handleOverview(res, service, decrypt);
      }
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'GET, POST');
        return sendJson(res, 405, { error: 'Method not allowed.' });
      }

      const body = req.body || {};
      const actor = user.id;
      switch (body.action) {
        case 'create-course': {
          const courseId = await callRpc(service, 'admin_create_course', {
            p_actor_id: actor,
            p_course_code: requireText(body.courseCode, 'course code', 40),
            p_course_name: requireText(body.courseName, 'course name', 160),
            p_program_id: requireUuid(body.programId, 'program'),
            p_professor_id: optionalUuid(body.professorId, 'Professor'),
          });
          return sendJson(res, 201, { courseId });
        }
        case 'add-course-professor': {
          const courseId = await callRpc(service, 'admin_add_professor_to_course', {
            p_actor_id: actor,
            p_course_id: requireUuid(body.courseId, 'course'),
            p_professor_id: requireUuid(body.professorId, 'Professor'),
          });
          return sendJson(res, 200, { courseId });
        }
        case 'grant-professor-program': {
          await callRpc(service, 'admin_grant_professor_program', {
            p_actor_id: actor,
            p_professor_id: requireUuid(body.professorId, 'Professor'),
            p_program_id: requireUuid(body.programId, 'program'),
          });
          return sendJson(res, 200, { granted: true });
        }
        case 'revoke-professor-program': {
          const revoked = await callRpc(service, 'admin_revoke_professor_program', {
            p_actor_id: actor,
            p_professor_id: requireUuid(body.professorId, 'Professor'),
            p_program_id: requireUuid(body.programId, 'program'),
          });
          return sendJson(res, 200, { revoked: Boolean(revoked) });
        }
        case 'invite-professor':
          return await handleInvite('professor', body, res, service, sendEmail, env, actor);
        case 'invite-dean':
          return await handleInvite('dean', body, res, service, sendEmail, env, actor);
        case 'create-program': {
          const programId = await callRpc(service, 'admin_create_program', {
            p_actor_id: actor,
            p_name: requireText(body.name, 'program name', 120),
          });
          return sendJson(res, 201, { programId });
        }
        case 'assign-dean': {
          await callRpc(service, 'admin_assign_dean', {
            p_actor_id: actor,
            p_dean_id: requireUuid(body.deanId, 'Dean'),
            p_program_id: requireUuid(body.programId, 'program'),
          });
          return sendJson(res, 200, { assigned: true });
        }
        case 'remove-dean': {
          const removed = await callRpc(service, 'admin_remove_dean', {
            p_actor_id: actor,
            p_program_id: requireUuid(body.programId, 'program'),
          });
          return sendJson(res, 200, { removed: Boolean(removed) });
        }
        default:
          throw new ApiError(400, 'Unknown request.');
      }
    } catch (error) {
      return respondWithError(res, error);
    }
  };
}

export default createAdminHandler();

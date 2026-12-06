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
  encryptText,
  getProfile,
  requireRole,
  respondWithError,
  sendJson,
} from './_lib/secure-data.js';
import { createStudentNumberIndex } from './_lib/student-number-index.js';
import {
  findAuthUserByEmail,
  normalizeEmail,
  requireFullName,
  requireStudentNumber,
} from './registration.js';

const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const unusableInvitation = 'This invitation link is invalid, has expired, or has already been used. Ask for a new invitation.';

function requirePassword(body) {
  const password = body?.password;
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
    throw new ApiError(400, 'Choose a password of 8 to 128 characters.');
  }
  if (body?.passwordConfirmation !== undefined && body.passwordConfirmation !== password) {
    throw new ApiError(400, 'The passwords do not match.');
  }
  return password;
}

function defaultServiceClient() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new ApiError(503, 'Server-side Supabase access is not configured.');
  return createServiceSupabaseClient(url, key);
}

async function loadUsableInvitation(service, token) {
  const tokenHash = hashInvitationToken(token);
  if (!tokenHash) throw new ApiError(410, unusableInvitation);
  const { data, error } = await service.rpc('get_account_invitation', { p_token_hash: tokenHash });
  if (error) throw error;
  const invitation = Array.isArray(data) ? data[0] : data;
  // One message for unknown, used, revoked and expired links: no oracle for guessing.
  if (!invitation?.usable) throw new ApiError(410, unusableInvitation);
  return { invitation, tokenHash };
}

async function createAuthUserForInvitation(service, invitation, password) {
  const { data, error } = await service.auth.admin.createUser({
    email: invitation.email,
    password,
    email_confirm: true, // the invitee proved control of the address by opening the e-mailed link
    user_metadata: { invitation_id: invitation.id },
  });
  if (error) throw error;
  if (!data?.user?.id) throw new ApiError(502, 'The account service did not return an account. Retry.');
  return data.user;
}

export function createInvitationsHandler(dependencies = {}) {
  const authenticate = dependencies.authenticate || authenticateRequest;
  const serviceClient = dependencies.serviceClient || defaultServiceClient;
  const profileFor = dependencies.profileFor || getProfile;
  const findUser = dependencies.findUser || findAuthUserByEmail;
  const createUser = dependencies.createUser || createAuthUserForInvitation;
  const encrypt = dependencies.encrypt || encryptText;
  const makeToken = dependencies.makeToken || createInvitationToken;
  const sendEmail = dependencies.sendEmail || ((details) => sendInvitationEmail(createMailTransporter(), details));
  const appOrigin = dependencies.appOrigin || (() => getAppOrigin(process.env.APP_URL));

  async function inviteStudent(req, res) {
    const { user, supabase, userSupabase } = await authenticate(req);
    const profile = await profileFor(supabase, user.id);
    requireRole(profile, 'professor');
    const email = normalizeEmail(req.body?.email);
    const programId = req.body?.programId;
    if (typeof programId !== 'string' || !uuidPattern.test(programId)) {
      throw new ApiError(400, 'Select the Student\'s academic program.');
    }
    if (await findUser(supabase, email)) {
      throw new ApiError(409, 'An account already exists for this e-mail. Use "Enroll an existing Student" instead.');
    }
    let origin;
    try { origin = appOrigin(); } catch { throw new ApiError(503, 'APP_URL is not configured correctly.'); }

    const token = makeToken();
    const { data, error } = await userSupabase.rpc('create_student_invitation', {
      p_token_hash: hashInvitationToken(token),
      p_email: email,
      p_program_id: programId,
    });
    if (error?.code === '42501') throw new ApiError(403, 'You are not authorized to invite Students into this program.');
    if (error?.code === '23505') throw new ApiError(409, 'An account already exists for this e-mail. Use "Enroll an existing Student" instead.');
    if (error?.code === '22023') throw new ApiError(400, 'Enter a valid e-mail address.');
    if (error) throw error;
    const invitation = Array.isArray(data) ? data[0] : data;

    const { data: program } = await supabase
      .from('academic_programs').select('canonical_name').eq('id', programId).maybeSingle();
    let emailSent = true;
    let errorCode = null;
    try {
      await sendEmail({
        to: invitation.email,
        role: 'student',
        programName: program?.canonical_name || null,
        link: buildInvitationLink(origin, token),
        expiresAt: invitation.expires_at,
      });
    } catch (sendError) {
      emailSent = false;
      errorCode = safeErrorCode(sendError);
      console.error('Student invitation e-mail failed.', { code: errorCode });
    }
    await supabase.rpc('record_account_invitation_email', {
      p_invitation_id: invitation.id,
      p_sent: emailSent,
      p_error_code: errorCode,
    });
    return sendJson(res, 201, {
      invitation: { id: invitation.id, email: invitation.email, expires_at: invitation.expires_at },
      emailSent,
      message: emailSent
        ? `Invitation sent to ${invitation.email}.`
        : 'The invitation was created, but the e-mail could not be sent. Send it again to issue a new link.',
    });
  }

  async function listStudentInvitations(req, res) {
    const { user, supabase } = await authenticate(req);
    const profile = await profileFor(supabase, user.id);
    requireRole(profile, 'professor');
    const { data, error } = await supabase
      .from('account_invitations')
      .select('id, email, status, created_at, expires_at, email_sent_at, email_error_code, used_at, program:academic_programs(canonical_name)')
      .eq('invited_by', user.id)
      .eq('role', 'student')
      .order('created_at', { ascending: false })
      .limit(50);
    if (error) throw error;
    const now = Date.now();
    return sendJson(res, 200, (data || []).map((row) => ({
      id: row.id,
      email: row.email,
      program_name: row.program?.canonical_name || null,
      status: row.status === 'pending' && Date.parse(row.expires_at) <= now ? 'expired' : row.status,
      created_at: row.created_at,
      expires_at: row.expires_at,
      used_at: row.used_at,
      email_delivery: row.email_sent_at ? 'sent' : row.email_error_code ? 'failed' : 'unknown',
    })));
  }

  async function describeInvitation(req, res) {
    // The token arrives in a POST body only, never in a URL, so it cannot reach access logs.
    const { invitation } = await loadUsableInvitation(serviceClient(), req.body?.token);
    return sendJson(res, 200, {
      email: invitation.email,
      role: invitation.role,
      program_name: invitation.program_name || null,
      expires_at: invitation.expires_at,
    });
  }

  async function acceptInvitation(req, res) {
    const service = serviceClient();
    const body = req.body || {};
    const { invitation, tokenHash } = await loadUsableInvitation(service, body.token);
    const fullName = requireFullName(body.fullName);
    const studentNumber = invitation.role === 'student' ? requireStudentNumber(body.studentNumber) : null;
    const password = requirePassword(body);

    let account = await findUser(service, invitation.email);
    let createdNow = false;
    if (account) {
      // Only an account this server created for THIS invitation (an earlier, interrupted
      // attempt) may be reused; anything else is a real, separate account.
      if (account.user_metadata?.invitation_id !== invitation.id) {
        throw new ApiError(409, 'An account already exists for this e-mail. Sign in instead.');
      }
      const { error } = await service.auth.admin.updateUserById(account.id, { password });
      if (error) throw error;
    } else {
      try {
        account = await createUser(service, invitation, password);
        createdNow = true;
      } catch (createError) {
        const raced = await findUser(service, invitation.email);
        if (raced?.user_metadata?.invitation_id !== invitation.id) {
          if (raced) throw new ApiError(409, 'An account already exists for this e-mail. Sign in instead.');
          if (createError?.status === 422 || /password/i.test(createError?.message || '')) {
            throw new ApiError(400, 'The password does not meet the account requirements. Choose a stronger password.');
          }
          throw new ApiError(502, 'The account could not be created. Retry.');
        }
        account = raced;
      }
    }

    const args = {
      p_token_hash: tokenHash,
      p_auth_user_id: account.id,
      p_full_name_envelope: encrypt(fullName, 'profiles', account.id, 'full_name'),
      p_student_number_envelope: null,
      p_student_number_index: null,
      p_program_envelope: null,
    };
    if (invitation.role === 'student') {
      args.p_student_number_envelope = encrypt(studentNumber, 'profiles', account.id, 'student_number');
      args.p_student_number_index = createStudentNumberIndex(studentNumber);
      args.p_program_envelope = encrypt(invitation.program_name, 'profiles', account.id, 'program');
    }
    const { data, error } = await service.rpc('complete_account_invitation', args);
    if (error) {
      let apiError;
      if (error.code === '23505') apiError = new ApiError(409, 'This student number is already registered. Check it and try again.');
      else if (error.code === 'P0002') apiError = new ApiError(410, unusableInvitation);
      else if (error.code === '42501') apiError = new ApiError(403, 'This invitation can no longer be completed. Ask for a new invitation.');
      else apiError = error;
      // A brand-new, still-empty account that can never be completed is removed again.
      if (createdNow && [403, 410].includes(apiError.status)) {
        await service.auth.admin.deleteUser(account.id).catch(() => {});
      }
      throw apiError;
    }
    return sendJson(res, 201, { status: 'completed', role: data?.role || invitation.role, email: invitation.email });
  }

  return async function invitationsHandler(req, res) {
    try {
      if (req.method === 'GET') {
        if (req.query?.action === 'student-invitations') return await listStudentInvitations(req, res);
        throw new ApiError(400, 'Unknown invitation request.');
      }
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'GET, POST');
        return sendJson(res, 405, { error: 'Method not allowed.' });
      }
      if (req.body?.action === 'invite-student') return await inviteStudent(req, res);
      if (req.body?.action === 'describe-invitation') return await describeInvitation(req, res);
      if (req.body?.action === 'accept-invitation') return await acceptInvitation(req, res);
      throw new ApiError(400, 'Unknown invitation request.');
    } catch (error) {
      return respondWithError(res, error);
    }
  };
}

export default createInvitationsHandler();

// Public "forgot password" endpoint.
//
// POST { email } e-mails a single-use reset link through the project's Gmail sender. The answer
// is the same whether or not an account exists, so the endpoint cannot be used to discover
// accounts. A database throttle (claim_password_reset_slot) limits how often it sends.
//
// The link carries Supabase's hashed recovery token in the URL fragment, which browsers never
// send to servers. /reset-password.html exchanges it with verifyOtp and sets the new password.
import { createHash } from 'node:crypto';
import { createServiceSupabaseClient } from './_lib/create-service-supabase-client.js';
import { createMailTransporter, getAppOrigin, safeErrorCode } from './_lib/invitations.js';
import { ApiError, respondWithError, sendJson } from './_lib/secure-data.js';
import { normalizeEmail } from './registration.js';

export const genericResetMessage = 'If an account exists for that e-mail address, a password reset link is on its way. Check your inbox and spam folder. The link works once and expires in 1 hour.';

export function hashEmail(email) {
  return createHash('sha256').update(email, 'utf8').digest('hex');
}

export function buildPasswordResetLink(appOrigin, tokenHash) {
  const url = new URL('/reset-password.html', appOrigin);
  url.hash = `token_hash=${encodeURIComponent(tokenHash)}`;
  return url.toString();
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

export function buildPasswordResetEmail({ link, from }) {
  const text = [
    'Someone asked to reset the password of your Securitres account.',
    '',
    'Open this private link to choose a new password:',
    link,
    '',
    'The link works once and expires in 1 hour.',
    'If you did not ask for this, ignore this e-mail. Your password stays the same.',
  ].join('\n');
  const html = '<p style="font-size:14px;line-height:1.6">Someone asked to reset the password of your Securitres account.</p>'
    + `<p style="font-size:14px;line-height:1.6"><a href="${escapeHtml(link)}">Choose a new password</a></p>`
    + '<p style="font-size:13px;line-height:1.6;color:#555">The link works once and expires in 1 hour. If you did not ask for this, ignore this e-mail. Your password stays the same.</p>';
  return { from: `Securitres Accounts <${from}>`, subject: 'Reset your Securitres password', text, html };
}

function defaultServiceClient(env) {
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    throw new ApiError(503, 'Password reset is not available right now.');
  }
  return createServiceSupabaseClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY);
}

export function createPasswordResetHandler(dependencies = {}) {
  const env = dependencies.env || process.env;
  const serviceClient = dependencies.serviceClient || (() => defaultServiceClient(env));
  const transporterFor = dependencies.transporter || (() => createMailTransporter(env));

  return async function passwordResetHandler(req, res) {
    try {
      if (req.method !== 'POST') {
        res.setHeader('Allow', 'POST');
        return sendJson(res, 405, { error: 'Method not allowed.' });
      }
      const email = normalizeEmail(req.body?.email);
      if (!env.APP_URL) throw new ApiError(503, 'Password reset is not available right now.');
      const origin = getAppOrigin(env.APP_URL);
      const transporter = transporterFor();
      if (!transporter || !env.GMAIL_USER) {
        throw new ApiError(503, 'Password reset e-mail is not available right now. Contact your Professor or the developers.');
      }

      const service = serviceClient();
      const { data: allowed, error: throttleError } = await service.rpc('claim_password_reset_slot', {
        p_email_hash: hashEmail(email),
      });
      if (throttleError) throw throttleError;
      if (!allowed) return sendJson(res, 200, { message: genericResetMessage });

      const { data, error } = await service.auth.admin.generateLink({ type: 'recovery', email });
      const tokenHash = data?.properties?.hashed_token;
      // No account (or another Auth error): answer exactly as if an e-mail was sent.
      if (error || !tokenHash) return sendJson(res, 200, { message: genericResetMessage });

      try {
        const message = buildPasswordResetEmail({ link: buildPasswordResetLink(origin, tokenHash), from: env.GMAIL_USER });
        await transporter.sendMail({ ...message, to: email });
      } catch (sendError) {
        // Same answer as success: a different one would reveal that the account exists.
        console.error('Password reset e-mail failed.', { code: safeErrorCode(sendError) });
      }
      return sendJson(res, 200, { message: genericResetMessage });
    } catch (error) {
      return respondWithError(res, error);
    }
  };
}

export default createPasswordResetHandler();

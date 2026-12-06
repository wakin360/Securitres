#!/usr/bin/env node
// Developer tool: invite a Professor. Runs on a developer machine with the service key in the
// environment (never in the browser). The invitation is single-use and expires in 72 hours.
//
//   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... APP_URL=https://... \
//   GMAIL_USER=... GMAIL_APP_PASSWORD=... node scripts/invite-professor.js professor@example.edu
//
//   --no-email   do not send; print the private link instead (deliver it yourself, treat it
//                like a password, and never paste it into chats or tickets).
//
// Program and course authorization for the new Professor is still granted separately by a Dean
// (Registration screen) or a developer, exactly as before.
import { createServiceSupabaseClient } from '../api/_lib/create-service-supabase-client.js';
import {
  buildInvitationLink,
  createInvitationToken,
  createMailTransporter,
  getAppOrigin,
  hashInvitationToken,
  safeErrorCode,
  sendInvitationEmail,
} from '../api/_lib/invitations.js';

const args = process.argv.slice(2);
const printOnly = args.includes('--no-email');
const email = args.find((arg) => !arg.startsWith('--'));

function fail(message) {
  console.error(message);
  process.exit(1);
}

if (!email) fail('Usage: node scripts/invite-professor.js <email> [--no-email]');
for (const name of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'APP_URL']) {
  if (!process.env[name]) fail(`${name} is not set.`);
}

const service = createServiceSupabaseClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
const origin = getAppOrigin(process.env.APP_URL);
const token = createInvitationToken();
const { data, error } = await service.rpc('create_professor_invitation', {
  p_token_hash: hashInvitationToken(token),
  p_email: email,
});
if (error?.code === '23505') fail('An account already exists for this e-mail address.');
if (error?.code === '22023') fail('The e-mail address is not valid.');
if (error) fail(`The invitation could not be created (${error.code || 'error'}).`);
const invitation = Array.isArray(data) ? data[0] : data;
const link = buildInvitationLink(origin, token);

if (printOnly) {
  await service.rpc('record_account_invitation_email', { p_invitation_id: invitation.id, p_sent: false, p_error_code: 'MANUAL_DELIVERY' });
  console.log(`Invitation for ${invitation.email} expires ${invitation.expires_at}.`);
  console.log('Private registration link (single use, deliver securely):');
  console.log(link);
  process.exit(0);
}

try {
  await sendInvitationEmail(createMailTransporter(), {
    to: invitation.email, role: 'professor', programName: null, link, expiresAt: invitation.expires_at,
  });
  await service.rpc('record_account_invitation_email', { p_invitation_id: invitation.id, p_sent: true, p_error_code: null });
  console.log(`Invitation e-mailed to ${invitation.email}; it expires ${invitation.expires_at}.`);
} catch (sendError) {
  const code = safeErrorCode(sendError);
  await service.rpc('record_account_invitation_email', { p_invitation_id: invitation.id, p_sent: false, p_error_code: code });
  fail(`The invitation was created but the e-mail failed (${code}). Re-run this command to issue a new link.`);
}

import { createHash, randomBytes } from 'node:crypto';
import nodemailer from 'nodemailer';

// Invitation tokens: 256 random bits, e-mailed once, never stored. The database keeps only
// the SHA-256 hex digest, so a database leak does not reveal usable links.
export const invitationTokenPattern = /^[A-Za-z0-9_-]{43}$/;

export function createInvitationToken() {
  return randomBytes(32).toString('base64url');
}

export function hashInvitationToken(token) {
  if (typeof token !== 'string' || !invitationTokenPattern.test(token)) return null;
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

export function getAppOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' && url.hostname !== 'localhost') {
    throw new Error('APP_URL must use HTTPS.');
  }
  return url.origin;
}

// The token travels in the URL fragment: browsers never send fragments to servers, so it does
// not appear in access logs or Referer headers. The registration page clears it immediately.
export function buildInvitationLink(appOrigin, token) {
  const url = new URL('/register.html', appOrigin);
  url.hash = `token=${token}`;
  return url.toString();
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

export function safeErrorCode(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  return /^[A-Za-z0-9_-]{1,64}$/.test(code) ? code : 'SEND_FAILED';
}

export function createMailTransporter(env = process.env) {
  if (!env.GMAIL_USER || !env.GMAIL_APP_PASSWORD) return null;
  return nodemailer.createTransport({
    service: 'gmail',
    auth: { user: env.GMAIL_USER, pass: env.GMAIL_APP_PASSWORD.replace(/\s/g, '') },
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 15000,
  });
}

export function buildInvitationEmail({ role, programName, link, expiresAt, from }) {
  const audience = { professor: 'Professor', dean: 'Dean' }[role] || 'Student';
  const scope = role !== 'professor' && programName ? ` for ${programName}` : '';
  const expires = new Intl.DateTimeFormat('en-US', {
    dateStyle: 'long', timeStyle: 'short', timeZone: 'Asia/Manila',
  }).format(new Date(expiresAt));
  const subject = `Your Securitres ${audience} account invitation`;
  const text = [
    `You have been invited to create a Securitres ${audience} account${scope}.`,
    '',
    'Open this private link to finish your registration:',
    link,
    '',
    `The link works once and expires on ${expires} (Philippine time).`,
    'If you did not expect this invitation, you can ignore this e-mail.',
  ].join('\n');
  const html = `<p style="font-size:14px;line-height:1.6">You have been invited to create a Securitres ${audience} account${escapeHtml(scope)}.</p>`
    + `<p style="font-size:14px;line-height:1.6"><a href="${escapeHtml(link)}">Finish your registration</a></p>`
    + `<p style="font-size:13px;line-height:1.6;color:#555">The link works once and expires on ${escapeHtml(expires)} (Philippine time). If you did not expect this invitation, you can ignore this e-mail.</p>`;
  return { from: `Securitres Accounts <${from}>`, subject, text, html };
}

export async function sendInvitationEmail(transporter, { to, ...details }, env = process.env) {
  if (!transporter) {
    const error = new Error('E-mail is not configured.');
    error.code = 'EMAIL_NOT_CONFIGURED';
    throw error;
  }
  const message = buildInvitationEmail({ ...details, from: env.GMAIL_USER });
  await transporter.sendMail({ ...message, to });
}

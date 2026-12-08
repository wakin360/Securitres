import { createClient } from '@supabase/supabase-js';
import { createServiceSupabaseClient } from './_lib/create-service-supabase-client.js';
import { decryptText } from './_lib/secure-data.js';
import nodemailer from 'nodemailer';

const letterIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function respond(res, status, body) {
  return res.status(status).json(body);
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character]);
}

function safeErrorCode(error) {
  const code = typeof error?.code === 'string' ? error.code : '';
  return /^[A-Z0-9_-]{1,64}$/i.test(code) ? code : 'UNKNOWN';
}

function getAppOrigin(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' && url.hostname !== 'localhost') {
    throw new Error('APP_URL must use HTTPS.');
  }
  return url.origin;
}

function formatDate(value) {
  return new Intl.DateTimeFormat('en-US', {
    dateStyle: 'long',
    timeZone: 'Asia/Manila',
  }).format(new Date(value));
}

function createTransporter(gmailUser, gmailAppPassword) {
  return nodemailer.createTransport({
    service: 'gmail',
    auth: { user: gmailUser, pass: gmailAppPassword.replace(/\s/g, '') },
    connectionTimeout: 8000,
    greetingTimeout: 8000,
    socketTimeout: 15000,
  });
}

async function sendDecisionEmail(transporter, details, appOrigin) {
  const isApproved = details.decision === 'approved';
  const statusLabel = isApproved ? 'APPROVED' : 'REJECTED';
  const subject = isApproved
    ? 'Your Securitres Excuse Letter Has Been Approved'
    : 'Update Regarding Your Securitres Excuse Letter';
  const letterUrl = new URL('/', appOrigin);
  letterUrl.searchParams.set('letter', details.letter_id);
  const studentName = details.student_name?.trim() || 'Student';
  const submittedDate = formatDate(details.submitted_at);
  const reviewedDate = formatDate(details.decided_at);
  // Each course carries the name of its Professor, so the Student knows who decided it.
  const courses = Array.isArray(details.courses) ? details.courses.filter((course) => course?.code) : [];
  const professorName = courses[0]?.professor || '';
  const reviewerLabel = details.reviewer_role === 'professor' ? 'Professor' : 'Dean';
  const reviewedBy = details.reviewer_role === 'professor' && professorName ? `${professorName} (Professor)` : reviewerLabel;
  const remarksLabel = details.reviewer_role === 'professor' && professorName ? `Remarks from ${professorName}` : `${reviewerLabel}'s remarks`;
  const remarks = details.reviewer_comment?.trim() || 'No additional remarks were provided.';
  const safeName = escapeHtml(studentName);
  const safeLetterId = escapeHtml(details.letter_id);
  const safeUrl = escapeHtml(letterUrl.toString());
  const safeRemarks = escapeHtml(remarks).replace(/\r?\n/g, '<br>');
  // A Dean decision on a multi-course submission covers every course in one email.
  const courseLines = courses.length > 1
    ? [['Courses', courses.map((course) => course.professor ? `${course.code} (${course.professor})` : course.code).join(', ')]]
    : courses.length === 1
      ? [['Course', courses[0].code], ...(professorName && details.reviewer_role !== 'professor' ? [['Professor', professorName]] : [])]
      : [];
  const introduction = isApproved
    ? 'Good news! Your excuse letter has been approved.'
    : 'Your excuse letter has been reviewed. Unfortunately, your submission has been rejected.';
  const plainRemarks = isApproved ? [] : ['', `${remarksLabel}:`, remarks];
  const htmlRemarks = isApproved
    ? ''
    : `<p style="font-size:14px;line-height:1.6"><strong>${escapeHtml(remarksLabel)}:</strong><br>${safeRemarks}</p>`;

  await transporter.sendMail({
    from: `Securitres Notification System <${process.env.GMAIL_USER}>`,
    to: details.recipient_email,
    subject,
    text: [
      `Hello ${studentName},`,
      '',
      introduction,
      '',
      'Here are the details of your submission:',
      `Excuse Letter ID: ${details.letter_id}`,
      ...courseLines.map(([label, value]) => `${label}: ${value}`),
      `Date Submitted: ${submittedDate}`,
      `Status: ${statusLabel}`,
      `Reviewed By: ${reviewedBy}`,
      `Date Reviewed: ${reviewedDate}`,
      ...plainRemarks,
      '',
      'Please log in to Securitres to view your excuse letter and its updated status.',
      letterUrl.toString(),
      '',
      'Thank you for using Securitres.',
      'Securitres Notification System',
    ].join('\n'),
    html: `
      <!doctype html>
      <html lang="en">
        <head><meta name="viewport" content="width=device-width, initial-scale=1"></head>
        <body style="margin:0;padding:24px;background:#f4f5ef;font-family:Arial,sans-serif;color:#192720">
          <main style="max-width:560px;margin:0 auto;padding:32px 28px;background:#ffffff;border:1px solid #e2e7df;border-radius:10px">
            <div style="font-size:12px;font-weight:700;letter-spacing:1px;text-transform:uppercase;color:#123c7a">Securitres · University of the Assumption</div>
            <h1 style="margin:22px 0 12px;font-size:24px;color:#08285f">${statusLabel === 'APPROVED' ? 'Excuse letter approved' : 'Excuse letter decision'}</h1>
            <p style="font-size:16px;line-height:1.6">Hello ${safeName},</p>
            <p style="font-size:15px;line-height:1.6">${introduction}</p>
            <div style="margin:24px 0;padding:18px;background:#e4ebf7;border-radius:8px;font-size:14px;line-height:1.8">
              <strong>Excuse Letter ID:</strong> ${safeLetterId}<br>
              ${courseLines.map(([label, value]) => `<strong>${label}:</strong> ${escapeHtml(value)}<br>`).join('')}
              <strong>Date Submitted:</strong> ${escapeHtml(submittedDate)}<br>
              <strong>Status:</strong> ${statusLabel}<br>
              <strong>Reviewed By:</strong> ${escapeHtml(reviewedBy)}<br>
              <strong>Date Reviewed:</strong> ${escapeHtml(reviewedDate)}
            </div>
            ${htmlRemarks}
            <p style="font-size:14px;line-height:1.6">Please log in to Securitres to view your excuse letter and its updated status.</p>
            <p style="margin:28px 0"><a href="${safeUrl}" style="display:inline-block;padding:13px 20px;border-radius:6px;background:#123c7a;color:#ffffff;text-decoration:none;font-size:14px;font-weight:700">View My Excuse Letter</a></p>
            <p style="font-size:14px;line-height:1.6">Thank you for using Securitres.</p>
            <p style="margin:24px 0 0;color:#68756d;font-size:12px;line-height:1.6">Securitres Notification System</p>
          </main>
        </body>
      </html>
    `,
  });
}

// The Professor's name is stored encrypted. If it cannot be read, the email still goes out
// without it rather than failing the whole notification.
function professorNameOf(letter) {
  const professor = letter?.recipient_professor;
  if (!professor) return '';
  try {
    return decryptText(professor.full_name_envelope, professor.full_name, 'profiles', professor.id, 'full_name')?.trim() || '';
  } catch {
    return '';
  }
}

function courseWithProfessor(letter) {
  return { code: letter?.course?.course_code || '', professor: professorNameOf(letter) };
}

async function finishClaim(supabase, letterId, decision, claimToken, status, errorCode) {
  try {
    const { data: recorded, error } = await supabase.rpc('finish_student_decision_notification', {
      p_letter_id: letterId,
      p_notification_type: decision,
      p_claim_token: claimToken,
      p_status: status,
      p_error_code: errorCode,
    });
    if (error || !recorded) {
      console.error(`Could not record a ${status} student decision email.`, {
        code: error ? safeErrorCode(error) : 'CLAIM_MISMATCH',
      });
      return false;
    }
    return true;
  } catch (error) {
    console.error(`Could not record a ${status} student decision email.`, { code: safeErrorCode(error) });
    return false;
  }
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return respond(res, 405, { error: 'Method not allowed.' });
  }

  const accessToken = req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  if (!accessToken) return respond(res, 401, { error: 'Sign in as the reviewer who made this decision.' });

  const letterId = req.body?.letterId;
  if (typeof letterId !== 'string' || !letterIdPattern.test(letterId)) {
    return respond(res, 400, { error: 'A valid excuse-letter ID is required.' });
  }

  const supabaseUrl = process.env.SUPABASE_URL;
  const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY;
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!supabaseUrl || !publishableKey || !serviceRoleKey) {
    console.error('Student decision email is missing Supabase server configuration.');
    return respond(res, 503, { error: 'Student email notifications are not configured.' });
  }

  const userClient = createClient(supabaseUrl, publishableKey, {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
  });
  let user;
  try {
    const { data, error } = await userClient.auth.getUser(accessToken);
    if (error || !data.user) return respond(res, 401, { error: 'Your sign-in session is invalid or expired.' });
    user = data.user;
  } catch (error) {
    console.error('Could not verify the reviewer session for student decision email.', { code: safeErrorCode(error) });
    return respond(res, 502, { error: 'Could not verify your account. Please try again.' });
  }

  const supabase = createServiceSupabaseClient(supabaseUrl, serviceRoleKey);
  let claim;
  try {
    const { data, error } = await supabase.rpc('claim_student_decision_notification', {
      p_letter_id: letterId,
      p_actor_id: user.id,
    });
    if (error) {
      console.error('Could not claim the student decision email.', { code: error.code });
      if (error.code === '42501') return respond(res, 403, { error: 'This decision is not available to your account.' });
      return respond(res, 500, { error: 'Could not prepare the student email.' });
    }
    claim = data?.[0];
  } catch (error) {
    console.error('Could not claim the student decision email.', { code: safeErrorCode(error) });
    return respond(res, 500, { error: 'Could not prepare the student email.' });
  }

  if (!claim) return respond(res, 500, { error: 'Could not prepare the student email.' });
  if (claim.outcome === 'missing_email' || claim.outcome === 'unconfirmed_email') {
    return respond(res, 422, { error: 'The student account does not have a confirmed email address.' });
  }
  if (claim.outcome === 'already_sent') {
    return respond(res, 200, { sent: true, alreadySent: true });
  }
  if (claim.outcome === 'in_progress') {
    return respond(res, 202, { sent: false, inProgress: true });
  }
  if (claim.outcome === 'retry_wait') {
    res.setHeader('Retry-After', '300');
    return respond(res, 429, { error: 'Please wait five minutes before retrying this email.' });
  }

  let emailDetails;
  const siblingClaims = [];
  // Records the outcome for this letter and for every other course letter claimed with it.
  const finishAll = async (status, errorCode) => {
    const results = await Promise.all([
      finishClaim(supabase, letterId, claim.decision, claim.claim_token, status, errorCode),
      ...siblingClaims.map((sibling) => finishClaim(supabase, sibling.letterId, claim.decision, sibling.claimToken, status, errorCode)),
    ]);
    return results.every(Boolean);
  };
  try {
    const { data: letter, error: letterError } = await supabase
      .from('excuse_letters')
      .select('id, student_id, submission_id, dean_comment, dean_comment_envelope, professor_comment_envelope, course:course_offerings!excuse_letters_course_id_fkey (course_code), recipient_professor:profiles!excuse_letters_recipient_professor_id_fkey (id, full_name, full_name_envelope)')
      .eq('id', letterId)
      .maybeSingle();
    if (letterError) throw letterError;
    if (!letter) throw new Error('LETTER_UNAVAILABLE');

    const { data: student, error: studentError } = await supabase
      .from('profiles')
      .select('id, full_name, full_name_envelope')
      .eq('id', letter.student_id)
      .maybeSingle();
    if (studentError) throw studentError;
    if (!student) throw new Error('PROFILE_UNAVAILABLE');

    // A Dean decision on a multi-course submission decided every course letter at once: claim
    // the other letters' emails too, so the Student gets one email listing all the courses.
    const courses = [courseWithProfessor(letter)];
    if (claim.reviewer_role === 'dean' && letter.submission_id) {
      const { data: siblings, error: siblingsError } = await supabase
        .from('excuse_letters')
        .select('id, status, professor_decided_by, course:course_offerings!excuse_letters_course_id_fkey (course_code), recipient_professor:profiles!excuse_letters_recipient_professor_id_fkey (id, full_name, full_name_envelope)')
        .eq('submission_id', letter.submission_id)
        .neq('id', letterId);
      if (siblingsError) throw siblingsError;
      for (const sibling of siblings || []) {
        if (sibling.status !== claim.decision || sibling.professor_decided_by) continue;
        courses.push(courseWithProfessor(sibling));
        const { data: siblingClaim, error: siblingClaimError } = await supabase.rpc('claim_student_decision_notification', {
          p_letter_id: sibling.id,
          p_actor_id: user.id,
        });
        if (siblingClaimError) throw siblingClaimError;
        if (siblingClaim?.[0]?.outcome === 'claimed') {
          siblingClaims.push({ letterId: sibling.id, claimToken: siblingClaim[0].claim_token });
        }
      }
    }

    emailDetails = {
      ...claim,
      courses,
      student_name: decryptText(
        student.full_name_envelope,
        student.full_name,
        'profiles',
        student.id,
        'full_name',
      ),
      // The email carries the remarks of whoever made the final decision.
      reviewer_comment: claim.reviewer_role === 'professor'
        ? decryptText(
          letter.professor_comment_envelope,
          null,
          'excuse_letters',
          letter.id,
          'professor_comment',
        )
        : decryptText(
          letter.dean_comment_envelope,
          letter.dean_comment,
          'excuse_letters',
          letter.id,
          'dean_comment',
        ),
    };
  } catch (error) {
    const errorCode = safeErrorCode(error);
    console.error('Could not decrypt student decision email details.', { code: errorCode });
    await finishAll('failed', errorCode);
    return respond(res, 503, { error: 'The decision email could not be prepared from stored encrypted data.' });
  }

  const gmailUser = process.env.GMAIL_USER;
  const gmailAppPassword = process.env.GMAIL_APP_PASSWORD;
  const appUrlSetting = process.env.APP_URL;
  let appOrigin;
  let configurationError;
  if (!gmailUser || !gmailAppPassword || !appUrlSetting) {
    configurationError = 'CONFIGURATION';
  } else {
    try {
      appOrigin = getAppOrigin(appUrlSetting);
    } catch {
      configurationError = 'APP_URL';
    }
  }

  if (configurationError) {
    await finishAll('failed', configurationError);
    console.error('Student decision email delivery is missing valid server configuration.', { code: configurationError });
    return respond(res, 503, { error: 'Student email delivery is not configured.' });
  }

  let transporter;
  try {
    transporter = createTransporter(gmailUser, gmailAppPassword);
    await sendDecisionEmail(transporter, { ...emailDetails, letter_id: letterId }, appOrigin);
  } catch (error) {
    const errorCode = safeErrorCode(error);
    console.error('Student decision email delivery failed.', { code: errorCode });
    await finishAll('failed', errorCode);
    return respond(res, 502, { error: 'The decision was saved, but the student email could not be delivered. You can retry it.' });
  } finally {
    transporter?.close();
  }

  if (!await finishAll('sent', null)) {
    return respond(res, 502, { error: 'The email was accepted, but its delivery status could not be recorded. Wait before retrying.' });
  }

  return respond(res, 200, { sent: true });
}

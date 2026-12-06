import { requestSecureApi } from './secureApi.js';

// Signed-in Professor operations (use the caller's session token).
export function inviteStudent({ email, programId }) {
  return requestSecureApi('/api/invitations', {
    method: 'POST',
    body: JSON.stringify({ action: 'invite-student', email, programId }),
  });
}

export function listStudentInvitations() {
  return requestSecureApi('/api/invitations?action=student-invitations', { method: 'GET' });
}

// Public registration-page operations: no session exists yet; the invitation token is the
// only credential and it is verified (hashed, single-use, unexpired) on the server.
async function publicRequest(path, options) {
  const response = await fetch(path, {
    ...options,
    headers: options?.body ? { 'Content-Type': 'application/json' } : undefined,
  });
  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error('The registration service returned an invalid response.');
  }
  if (!response.ok) {
    const error = new Error(result.error || 'The request could not be completed.');
    error.status = response.status;
    throw error;
  }
  return result;
}

// POST so the token never appears in a URL (server logs, proxies, browser history).
export function describeInvitation(token) {
  return publicRequest('/api/invitations', {
    method: 'POST',
    body: JSON.stringify({ action: 'describe-invitation', token }),
  });
}

export function acceptInvitation({ token, fullName, studentNumber, password, passwordConfirmation }) {
  return publicRequest('/api/invitations', {
    method: 'POST',
    body: JSON.stringify({
      action: 'accept-invitation', token, fullName, studentNumber, password, passwordConfirmation,
    }),
  });
}

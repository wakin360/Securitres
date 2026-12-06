import React, { useEffect, useRef, useState } from 'react';
import { acceptInvitation, describeInvitation } from '../services/invitations.js';
import { PasswordInput } from './PasswordInput.jsx';

// Reads the one-time token from the URL fragment (#token=...) and immediately removes it from
// the address bar and history, so it is not bookmarked, shared or leaked. The token is only a
// lookup key: the server verifies it (hash match, unused, unexpired, bound e-mail).
export function readInvitationTokenFromLocation(location = window.location, history = window.history) {
  const match = /(?:^#|&)token=([A-Za-z0-9_-]{43})(?:&|$)/.exec(location.hash || '');
  if (location.hash) history.replaceState(null, '', `${location.pathname}${location.search}`);
  return match ? match[1] : null;
}

export function InvitationRegistration() {
  const tokenRef = useRef(undefined);
  if (tokenRef.current === undefined) tokenRef.current = readInvitationTokenFromLocation();
  const [status, setStatus] = useState(tokenRef.current ? 'loading' : 'missing');
  const [invitation, setInvitation] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [completed, setCompleted] = useState(null);

  useEffect(() => {
    if (!tokenRef.current) return undefined;
    let active = true;
    describeInvitation(tokenRef.current)
      .then((result) => { if (active) { setInvitation(result); setStatus('ready'); } })
      .catch((loadError) => { if (active) { setError(loadError.message); setStatus('unusable'); } });
    return () => { active = false; };
  }, []);

  async function handleSubmit(event) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const password = String(data.get('password') || '');
    const passwordConfirmation = String(data.get('passwordConfirmation') || '');
    setError('');
    if (password.length < 8) { setError('Choose a password of at least 8 characters.'); return; }
    if (password !== passwordConfirmation) { setError('The passwords do not match.'); return; }
    setBusy(true);
    try {
      const result = await acceptInvitation({
        token: tokenRef.current,
        fullName: String(data.get('fullName') || ''),
        studentNumber: invitation.role === 'student' ? String(data.get('studentNumber') || '') : undefined,
        password,
        passwordConfirmation,
      });
      setCompleted(result);
    } catch (submitError) {
      setError(submitError.message || 'Your account could not be created.');
      if (submitError.status === 410 || submitError.status === 403) setStatus('unusable');
    } finally {
      setBusy(false);
    }
  }

  const audience = { professor: 'Professor', dean: 'Dean' }[invitation?.role] || 'Student';
  return (
    <main className="register-shell">
      <section className="register-card" aria-labelledby="register-title">
        <div className="eyebrow">University of the Assumption · Securitres</div>
        {completed ? (
          <>
            <h1 id="register-title">Your account is ready</h1>
            <p role="status">Your {({ professor: 'Professor', dean: 'Dean' })[completed.role] || 'Student'} account for {completed.email} has been created. Sign in with your e-mail and the password you just chose.</p>
            <a className="primary button-link" href="/">Go to sign in</a>
          </>
        ) : status === 'missing' ? (
          <>
            <h1 id="register-title">Invitation link required</h1>
            <p>Open this page using the private link in your invitation e-mail. Accounts can only be created by invitation.</p>
            <a className="secondary button-link" href="/">Go to sign in</a>
          </>
        ) : status === 'loading' ? (
          <h1 id="register-title" role="status">Checking your invitation…</h1>
        ) : status === 'unusable' ? (
          <>
            <h1 id="register-title">This invitation cannot be used</h1>
            <p role="alert">{error || 'This invitation link is invalid, has expired, or has already been used.'}</p>
            <a className="secondary button-link" href="/">Go to sign in</a>
          </>
        ) : (
          <>
            <h1 id="register-title">Create your {audience} account</h1>
            <p className="subtitle">{invitation.program_name ? `Academic program: ${invitation.program_name}. ` : ''}Your e-mail address comes from your invitation and cannot be changed.</p>
            <form onSubmit={handleSubmit} noValidate={false}>
              <div className="field"><label htmlFor="register-email">E-mail</label><input id="register-email" type="email" value={invitation.email} readOnly aria-readonly="true" /></div>
              <div className="field"><label htmlFor="register-full-name">Full name</label><input id="register-full-name" name="fullName" autoComplete="name" required maxLength={160} disabled={busy} /></div>
              {invitation.role === 'student' && (
                <div className="field"><label htmlFor="register-student-number">Student ID / student number</label><input id="register-student-number" name="studentNumber" required maxLength={80} disabled={busy} /></div>
              )}
              <div className="field"><label htmlFor="register-password">Password</label><PasswordInput id="register-password" name="password" autoComplete="new-password" required minLength={8} maxLength={128} disabled={busy} /></div>
              <div className="field"><label htmlFor="register-password-confirmation">Confirm password</label><PasswordInput id="register-password-confirmation" name="passwordConfirmation" autoComplete="new-password" required minLength={8} maxLength={128} disabled={busy} /></div>
              {error && <p className="student-data-error" role="alert">{error}</p>}
              <button className="primary" type="submit" disabled={busy}>{busy ? 'Creating your account…' : 'Create account'}</button>
            </form>
          </>
        )}
      </section>
    </main>
  );
}

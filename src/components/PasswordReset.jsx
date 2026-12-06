import React, { useEffect, useRef, useState } from 'react';
import { getSupabaseClient } from '../lib/supabase.js';
import { PasswordInput } from './PasswordInput.jsx';
import { readResetToken } from '../utils/resetToken.js';

// /reset-password.html
// Without a token: ask for the e-mail address and request a reset link.
// With #token_hash=… (from the e-mail): choose a new password.

async function requestResetLink(email) {
  const response = await fetch('/api/password-reset', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email }),
  });
  let result = {};
  try { result = await response.json(); } catch { /* handled below */ }
  if (!response.ok) throw new Error(result.error || 'The reset link could not be requested. Try again later.');
  return result.message;
}

export function PasswordReset() {
  const tokenRef = useRef(null);
  const [mode, setMode] = useState('loading');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    tokenRef.current = readResetToken(window.location.hash);
    // Remove the token from the address bar and history right away.
    if (window.location.hash) window.history.replaceState(null, '', window.location.pathname);
    setMode(tokenRef.current ? 'choose' : 'request');
  }, []);

  async function handleRequest(event) {
    event.preventDefault();
    const email = String(new FormData(event.currentTarget).get('email') || '').trim();
    setBusy(true);
    setError('');
    setNotice('');
    try {
      setNotice(await requestResetLink(email));
    } catch (requestError) {
      setError(requestError.message);
    } finally {
      setBusy(false);
    }
  }

  async function handleChoose(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const password = String(form.get('password') || '');
    const confirmation = String(form.get('passwordConfirmation') || '');
    setError('');
    if (password.length < 8 || password.length > 128) {
      setError('Choose a password of 8 to 128 characters.');
      return;
    }
    if (password !== confirmation) {
      setError('The passwords do not match.');
      return;
    }
    setBusy(true);
    const client = getSupabaseClient();
    try {
      const { error: verifyError } = await client.auth.verifyOtp({ token_hash: tokenRef.current, type: 'recovery' });
      if (verifyError) {
        tokenRef.current = null;
        setMode('request');
        setError('This reset link is invalid, has expired, or has already been used. Request a new one below.');
        return;
      }
      const { error: updateError } = await client.auth.updateUser({ password });
      if (updateError) {
        setError(/different|same/i.test(updateError.message || '')
          ? 'Choose a password different from your old one.'
          : 'Your password could not be changed. Request a new link and try again.');
        return;
      }
      tokenRef.current = null;
      // Sign out everywhere, so any session opened with the old password ends.
      await client.auth.signOut({ scope: 'global' }).catch(() => {});
      setMode('done');
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="register-shell">
      <section className="register-card" aria-labelledby="reset-title">
        <div className="eyebrow">University of the Assumption · Securitres</div>
        {mode === 'loading' && <h1 id="reset-title" role="status">Loading…</h1>}

        {mode === 'request' && (
          <>
            <h1 id="reset-title">Reset your password</h1>
            <p className="subtitle">Enter the e-mail address of your account. We will send you a link to choose a new password.</p>
            <form onSubmit={handleRequest}>
              <div className="field"><label htmlFor="reset-email">E-mail</label><input id="reset-email" name="email" type="email" autoComplete="username" required maxLength={254} disabled={busy} /></div>
              {error && <p className="student-data-error" role="alert">{error}</p>}
              {notice && <p className="student-evidence-success" role="status">{notice}</p>}
              <button className="primary" type="submit" disabled={busy}>{busy ? 'Sending…' : 'Send reset link'}</button>
            </form>
            <a className="secondary button-link" href="/">Back to sign in</a>
          </>
        )}

        {mode === 'choose' && (
          <>
            <h1 id="reset-title">Choose a new password</h1>
            <form onSubmit={handleChoose}>
              <div className="field"><label htmlFor="reset-password">New password</label><PasswordInput id="reset-password" name="password" autoComplete="new-password" required minLength={8} maxLength={128} disabled={busy} /></div>
              <div className="field"><label htmlFor="reset-password-confirmation">Confirm new password</label><PasswordInput id="reset-password-confirmation" name="passwordConfirmation" autoComplete="new-password" required minLength={8} maxLength={128} disabled={busy} /></div>
              {error && <p className="student-data-error" role="alert">{error}</p>}
              <button className="primary" type="submit" disabled={busy}>{busy ? 'Saving…' : 'Save new password'}</button>
            </form>
          </>
        )}

        {mode === 'done' && (
          <>
            <h1 id="reset-title">Password changed</h1>
            <p role="status">Your password has been changed. Sign in with your new password.</p>
            <a className="primary button-link" href="/">Go to sign in</a>
          </>
        )}
      </section>
    </main>
  );
}

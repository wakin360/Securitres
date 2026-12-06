import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { getSupabaseClient } from '../lib/supabase.js';
import { requestSecureApi } from '../services/secureApi.js';
import { PasswordInput } from './PasswordInput.jsx';

// Developer-only page. The server decides who may use it (ADMIN_EMAILS); this page only
// signs in and shows what the server returns.

function adminGet() {
  return requestSecureApi('/api/admin?action=overview', { method: 'GET' });
}

function adminPost(action, data) {
  return requestSecureApi('/api/admin', { method: 'POST', body: JSON.stringify({ ...data, action }) });
}

function professorLabel(professor) {
  if (!professor) return 'No Professor';
  return professor.fullName ? `${professor.fullName} (${professor.email})` : professor.email || professor.id;
}

function SignIn({ onSignedIn }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function handleSubmit(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError('');
    const { error: signInError } = await getSupabaseClient().auth.signInWithPassword({
      email: String(form.get('email') || '').trim(),
      password: String(form.get('password') || ''),
    });
    setBusy(false);
    if (signInError) {
      setError('Sign-in failed. Check the e-mail and password.');
      return;
    }
    onSignedIn();
  }

  return (
    <section className="register-card" aria-labelledby="admin-title">
      <div className="eyebrow">Securitres · Developers only</div>
      <h1 id="admin-title">Developer tools</h1>
      <form onSubmit={handleSubmit}>
        <div className="field"><label htmlFor="admin-email">E-mail</label><input id="admin-email" name="email" type="email" autoComplete="username" required disabled={busy} /></div>
        <div className="field"><label htmlFor="admin-password">Password</label><PasswordInput id="admin-password" name="password" autoComplete="current-password" required disabled={busy} /></div>
        {error && <p className="student-data-error" role="alert">{error}</p>}
        <button className="primary" type="submit" disabled={busy}>{busy ? 'Signing in…' : 'Sign in'}</button>
      </form>
    </section>
  );
}

export function AdminConsole() {
  const [session, setSession] = useState(undefined);
  const [data, setData] = useState(null);
  const [loadError, setLoadError] = useState('');
  const [forbidden, setForbidden] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState(null);

  useEffect(() => {
    const client = getSupabaseClient();
    client.auth.getSession().then(({ data: result }) => setSession(result.session || null));
    const { data: listener } = client.auth.onAuthStateChange((_event, next) => setSession(next || null));
    return () => listener.subscription.unsubscribe();
  }, []);

  const load = useCallback(async () => {
    setLoadError('');
    try {
      setData(await adminGet());
      setForbidden(false);
    } catch (error) {
      if (error.status === 403) setForbidden(true);
      else setLoadError(error.message);
    }
  }, []);

  useEffect(() => {
    if (session) load();
    else setData(null);
  }, [session, load]);

  const programsById = useMemo(
    () => new Map((data?.programs || []).map((program) => [program.id, program])),
    [data],
  );
  const professorsById = useMemo(
    () => new Map((data?.professors || []).map((professor) => [professor.id, professor])),
    [data],
  );

  async function run(action, payload, successMessage, form) {
    setBusy(true);
    setNotice(null);
    try {
      const result = await adminPost(action, payload);
      setNotice({ kind: 'ok', text: typeof successMessage === 'function' ? successMessage(result) : successMessage });
      form?.reset();
      await load();
    } catch (error) {
      setNotice({ kind: 'error', text: error.message });
    } finally {
      setBusy(false);
    }
  }

  async function signOut() {
    await getSupabaseClient().auth.signOut();
    setForbidden(false);
  }

  if (session === undefined) {
    return <main className="register-shell"><p role="status">Loading…</p></main>;
  }
  if (!session) {
    return <main className="register-shell"><SignIn onSignedIn={() => {}} /></main>;
  }
  if (forbidden) {
    return (
      <main className="register-shell">
        <section className="register-card">
          <h1>Developers only</h1>
          <p>{session.user.email} is not on the developer list.</p>
          <button className="secondary" type="button" onClick={signOut}>Sign out</button>
        </section>
      </main>
    );
  }

  const programs = data?.programs || [];
  const professors = data?.professors || [];
  const courses = data?.courses || [];

  return (
    <main className="admin-shell">
      <header className="admin-header">
        <div>
          <div className="eyebrow">Securitres · Developers only</div>
          <h1>Courses and Professors</h1>
        </div>
        <div className="admin-header-actions">
          <span>{session.user.email}</span>
          <button className="secondary" type="button" onClick={signOut}>Sign out</button>
        </div>
      </header>

      {notice && (
        <p className={notice.kind === 'error' ? 'admin-notice error' : 'admin-notice'} role={notice.kind === 'error' ? 'alert' : 'status'}>
          {notice.text}
        </p>
      )}
      {loadError && <p className="admin-notice error" role="alert">{loadError}</p>}
      {!data && !loadError && <p role="status">Loading…</p>}

      {data && (
        <>
          <section className="admin-panel" aria-labelledby="courses-title">
            <h2 id="courses-title">Courses</h2>
            <table className="admin-table">
              <thead>
                <tr><th>Code</th><th>Name</th><th>Program</th><th>Section</th><th>Professor</th><th>Enrolled</th><th>Add a Professor</th></tr>
              </thead>
              <tbody>
                {courses.length === 0 && <tr><td colSpan={7}>No courses yet.</td></tr>}
                {courses.map((course) => (
                  <tr key={course.id}>
                    <td>{course.course_code}</td>
                    <td>{course.course_name}</td>
                    <td>{programsById.get(course.program_id)?.canonical_name || '—'}</td>
                    <td>{course.section}</td>
                    <td>{professorLabel(professorsById.get(course.professor_id))}</td>
                    <td>{course.enrolled}</td>
                    <td>
                      <form className="admin-inline" onSubmit={(event) => {
                        event.preventDefault();
                        const professorId = new FormData(event.currentTarget).get('professorId');
                        run('add-course-professor', { courseId: course.id, professorId },
                          course.professor_id ? 'Professor added as a new offering of this course.' : 'Professor assigned to the course.',
                          event.currentTarget);
                      }}>
                        <select name="professorId" required disabled={busy || !course.program_id} aria-label={`Professor for ${course.course_code} ${course.section}`}>
                          <option value="">Choose…</option>
                          {professors.filter((professor) => professor.id !== course.professor_id).map((professor) => (
                            <option key={professor.id} value={professor.id}>{professorLabel(professor)}</option>
                          ))}
                        </select>
                        <button className="secondary" type="submit" disabled={busy || !course.program_id}>Add</button>
                      </form>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <p className="admin-hint">If the course already has a Professor, adding another creates a new offering (OFFERING-n), so the current Professor keeps their Students and letters.</p>
          </section>

          <section className="admin-panel" aria-labelledby="new-course-title">
            <h2 id="new-course-title">Add a course</h2>
            <form className="admin-form" onSubmit={(event) => {
              event.preventDefault();
              const form = new FormData(event.currentTarget);
              run('create-course', {
                programId: form.get('programId'),
                courseCode: form.get('courseCode'),
                courseName: form.get('courseName'),
                professorId: form.get('professorId') || null,
              }, 'Course created.', event.currentTarget);
            }}>
              <div className="field"><label htmlFor="course-program">Program</label>
                <select id="course-program" name="programId" required disabled={busy}>
                  <option value="">Choose…</option>
                  {programs.map((program) => <option key={program.id} value={program.id}>{program.canonical_name}</option>)}
                </select>
              </div>
              <div className="field"><label htmlFor="course-code">Course code</label><input id="course-code" name="courseCode" required maxLength={40} disabled={busy} /></div>
              <div className="field"><label htmlFor="course-name">Course name</label><input id="course-name" name="courseName" required maxLength={160} disabled={busy} /></div>
              <div className="field"><label htmlFor="course-professor">Professor (optional)</label>
                <select id="course-professor" name="professorId" disabled={busy}>
                  <option value="">None yet</option>
                  {professors.map((professor) => <option key={professor.id} value={professor.id}>{professorLabel(professor)}</option>)}
                </select>
              </div>
              <button className="primary" type="submit" disabled={busy}>Create course</button>
            </form>
            <p className="admin-hint">Choosing a Professor also authorizes them for the program, so they can invite and enroll Students there.</p>
          </section>

          <section className="admin-panel" aria-labelledby="professors-title">
            <h2 id="professors-title">Professors</h2>
            <table className="admin-table">
              <thead><tr><th>Professor</th><th>Programs</th><th>Grant a program</th></tr></thead>
              <tbody>
                {professors.length === 0 && <tr><td colSpan={3}>No Professors yet. Invite one below.</td></tr>}
                {professors.map((professor) => (
                  <tr key={professor.id}>
                    <td>{professorLabel(professor)}</td>
                    <td>
                      {professor.programIds.length === 0 && 'None'}
                      {professor.programIds.map((programId) => (
                        <span className="admin-chip" key={programId}>
                          {programsById.get(programId)?.canonical_name || programId}
                          <button type="button" className="admin-chip-remove" disabled={busy}
                            aria-label={`Revoke ${programsById.get(programId)?.canonical_name || 'program'} from ${professorLabel(professor)}`}
                            onClick={() => {
                              if (!window.confirm('Revoke this program? Their courses and letters stay, but they can no longer invite or enroll Students in it.')) return;
                              run('revoke-professor-program', { professorId: professor.id, programId }, 'Program revoked.');
                            }}>×</button>
                        </span>
                      ))}
                    </td>
                    <td>
                      <form className="admin-inline" onSubmit={(event) => {
                        event.preventDefault();
                        const programId = new FormData(event.currentTarget).get('programId');
                        run('grant-professor-program', { professorId: professor.id, programId }, 'Program granted.', event.currentTarget);
                      }}>
                        <select name="programId" required disabled={busy} aria-label={`Program for ${professorLabel(professor)}`}>
                          <option value="">Choose…</option>
                          {programs.filter((program) => !professor.programIds.includes(program.id)).map((program) => (
                            <option key={program.id} value={program.id}>{program.canonical_name}</option>
                          ))}
                        </select>
                        <button className="secondary" type="submit" disabled={busy}>Grant</button>
                      </form>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>

          <section className="admin-panel" aria-labelledby="invite-title">
            <h2 id="invite-title">Invite a Professor</h2>
            <form className="admin-form" onSubmit={(event) => {
              event.preventDefault();
              const email = new FormData(event.currentTarget).get('email');
              run('invite-professor', { email }, (result) => (result.emailed
                ? `Invitation e-mailed to ${result.email}.`
                : `The invitation was created but the e-mail failed (${result.errorCode}). Send this single-use link privately: ${result.link}`),
              event.currentTarget);
            }}>
              <div className="field"><label htmlFor="invite-email">E-mail</label><input id="invite-email" name="email" type="email" required maxLength={254} disabled={busy} /></div>
              <button className="primary" type="submit" disabled={busy}>Send invitation</button>
            </form>
            <p className="admin-hint">The link works once and expires in 72 hours. After they register, add them to courses above.</p>
          </section>
        </>
      )}
    </main>
  );
}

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

  // Keyed on the account, not the session object: returning to the tab refreshes the token and
  // hands over a new session object for the same account, which must not reload the page data.
  const sessionUserId = session?.user?.id || null;
  useEffect(() => {
    if (sessionUserId) load();
    else setData(null);
  }, [sessionUserId, load]);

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
  const deans = data?.deans || [];
  const deansById = new Map(deans.map((dean) => [dean.id, dean]));
  const programsWithoutDean = programs.filter((program) => !program.dean_id);

  return (
    <main className="admin-shell">
      <header className="admin-header">
        <div>
          <div className="eyebrow">Securitres · Developers only</div>
          <h1>Programs, Deans, courses and Professors</h1>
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
          <section className="admin-panel" aria-labelledby="programs-title">
            <h2 id="programs-title">Programs and Deans</h2>
            <div className="admin-table-wrap">
              <table className="admin-table admin-table-stack">
                <thead><tr><th>Program</th><th>Dean</th><th>Courses</th><th>Students</th><th>Actions</th></tr></thead>
                <tbody>
                  {programs.length === 0 && <tr><td colSpan={5}>No programs yet.</td></tr>}
                  {programs.map((program) => (
                    <tr key={program.id}>
                      <td data-label="Program"><strong>{program.canonical_name}</strong></td>
                      <td data-label="Dean">
                        {program.dean_id
                          ? professorLabel(deansById.get(program.dean_id))
                          : program.pending_dean_invitation
                            ? <span className="admin-muted">Invitation sent to {program.pending_dean_invitation.email}</span>
                            : <span className="admin-muted">No Dean</span>}
                      </td>
                      <td data-label="Courses">{program.courses}</td>
                      <td data-label="Students">{program.students}</td>
                      <td data-label="Actions" className={program.dean_id ? undefined : 'is-empty'}>
                        {program.dean_id ? (
                          <button className="danger" type="button" disabled={busy} onClick={() => {
                            if (!window.confirm(`Remove ${professorLabel(deansById.get(program.dean_id))} as Dean of ${program.canonical_name}? They keep their account but stop seeing this program's letters.`)) return;
                            run('remove-dean', { programId: program.id }, 'Dean removed. Invite or assign the new Dean below.');
                          }}>Remove Dean</button>
                        ) : '—'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p className="admin-hint">Each program has at most one Dean. A Dean only sees letters from their programs.</p>

            <div className="admin-subgrid">
              <form className="admin-form admin-card" onSubmit={(event) => {
                event.preventDefault();
                const form = new FormData(event.currentTarget);
                run('invite-dean', { email: form.get('email'), programId: form.get('programId') }, (result) => (result.emailed
                  ? `Dean invitation e-mailed to ${result.email}.`
                  : `The invitation was created but the e-mail failed (${result.errorCode}). Send this single-use link privately: ${result.link}`),
                event.currentTarget);
              }}>
                <h3>Invite a new Dean</h3>
                <div className="field"><label htmlFor="dean-invite-email">E-mail</label><input id="dean-invite-email" name="email" type="email" required maxLength={254} disabled={busy} /></div>
                <div className="field"><label htmlFor="dean-invite-program">Program</label>
                  <select id="dean-invite-program" name="programId" required disabled={busy || programsWithoutDean.length === 0}>
                    <option value="">{programsWithoutDean.length ? 'Choose…' : 'Every program has a Dean'}</option>
                    {programsWithoutDean.map((program) => <option key={program.id} value={program.id}>{program.canonical_name}</option>)}
                  </select>
                </div>
                <button className="primary" type="submit" disabled={busy || programsWithoutDean.length === 0}>Send Dean invitation</button>
              </form>

              <form className="admin-form admin-card" onSubmit={(event) => {
                event.preventDefault();
                const form = new FormData(event.currentTarget);
                run('assign-dean', { deanId: form.get('deanId'), programId: form.get('programId') }, 'Dean assigned.', event.currentTarget);
              }}>
                <h3>Give an existing Dean a program</h3>
                <div className="field"><label htmlFor="dean-assign-dean">Dean</label>
                  <select id="dean-assign-dean" name="deanId" required disabled={busy || deans.length === 0}>
                    <option value="">{deans.length ? 'Choose…' : 'No Dean accounts yet'}</option>
                    {deans.map((dean) => <option key={dean.id} value={dean.id}>{professorLabel(dean)}</option>)}
                  </select>
                </div>
                <div className="field"><label htmlFor="dean-assign-program">Program</label>
                  <select id="dean-assign-program" name="programId" required disabled={busy || programsWithoutDean.length === 0}>
                    <option value="">{programsWithoutDean.length ? 'Choose…' : 'Every program has a Dean'}</option>
                    {programsWithoutDean.map((program) => <option key={program.id} value={program.id}>{program.canonical_name}</option>)}
                  </select>
                </div>
                <button className="secondary" type="submit" disabled={busy || deans.length === 0 || programsWithoutDean.length === 0}>Assign Dean</button>
              </form>

              <form className="admin-form admin-card" onSubmit={(event) => {
                event.preventDefault();
                const name = String(new FormData(event.currentTarget).get('name') || '').trim();
                if (!window.confirm(`Create the program "${name}"? Programs cannot be renamed or deleted later.`)) return;
                run('create-program', { name }, `Program "${name}" created.`, event.currentTarget);
              }}>
                <h3>Add a program</h3>
                <div className="field"><label htmlFor="program-name">Program name</label><input id="program-name" name="name" required maxLength={120} placeholder="e.g. BS Computer Science" disabled={busy} /></div>
                <button className="secondary" type="submit" disabled={busy}>Add program</button>
              </form>
            </div>
          </section>

          <section className="admin-panel" aria-labelledby="courses-title">
            <h2 id="courses-title">Courses</h2>
            <table className="admin-table admin-table-stack">
              <thead>
                <tr><th>Code</th><th>Name</th><th>Program</th><th>Offering</th><th>Professor</th><th>Enrolled</th><th>Add a Professor</th></tr>
              </thead>
              <tbody>
                {courses.length === 0 && <tr><td colSpan={7}>No courses yet.</td></tr>}
                {courses.map((course) => (
                  <tr key={course.id}>
                    <td data-label="Code"><strong>{course.course_code}</strong></td>
                    <td data-label="Name">{course.course_name}</td>
                    <td data-label="Program">{programsById.get(course.program_id)?.canonical_name || '—'}</td>
                    <td data-label="Offering">{course.section}</td>
                    <td data-label="Professor">{professorLabel(professorsById.get(course.professor_id))}</td>
                    <td data-label="Enrolled">{course.enrolled}</td>
                    <td data-label="Add a Professor">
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
            <p className="admin-hint">Offering is an internal label (OFFERING-1, OFFERING-2…), one per Professor teaching the course. Students type their real section when they submit a letter. Adding a Professor to a course that already has one creates a new offering, so the current Professor keeps their Students and letters.</p>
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
            <table className="admin-table admin-table-stack">
              <thead><tr><th>Professor</th><th>Programs</th><th>Grant a program</th></tr></thead>
              <tbody>
                {professors.length === 0 && <tr><td colSpan={3}>No Professors yet. Invite one below.</td></tr>}
                {professors.map((professor) => (
                  <tr key={professor.id}>
                    <td data-label="Professor"><strong>{professorLabel(professor)}</strong></td>
                    <td data-label="Programs">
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
                    <td data-label="Grant a program">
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

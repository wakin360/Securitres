import React, { useEffect, useState } from 'react';
import { inviteStudent, listStudentInvitations } from '../services/invitations.js';
import { getRegistrationOptions, submitRegistrationAction } from '../services/registration.js';

function toggleSelection(values, value) {
  return values.includes(value)
    ? values.filter((item) => item !== value)
    : [...values, value];
}

function SelectionList({ id, label, items, selected, onChange, getLabel = (item) => item.canonical_name }) {
  if (!items.length) return <p className="field-hint">No authorized options are available yet.</p>;
  return (
    <fieldset className="registration-selection">
      <legend>{label}</legend>
      <div className="registration-selection-list">
        {items.map((item) => (
          <label key={item.id} htmlFor={`${id}-${item.id}`}>
            <input
              id={`${id}-${item.id}`}
              type="checkbox"
              checked={selected.includes(item.id)}
              onChange={() => onChange(toggleSelection(selected, item.id))}
            />
            <span>{getLabel(item)}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

function ProgramOptions({
  programs,
  value,
  onChange,
  id = 'registration-program',
  name = 'programId',
}) {
  if (programs.length === 1) {
    return (
      <div className="field">
        <label>Academic program</label>
        <p className="field-hint">{programs[0].canonical_name}</p>
        {!onChange && <input type="hidden" name={name} value={programs[0].id} />}
      </div>
    );
  }
  return (
    <div className="field">
      <label htmlFor={id}>Academic program</label>
      <select
        id={id}
        name={name}
        {...(onChange
          ? { value, onChange: (event) => onChange(event.target.value) }
          : { defaultValue: '' })}
        required
      >
        <option value="" disabled>Choose an authorized program</option>
        {programs.map((program) => (
          <option key={program.id} value={program.id}>{program.canonical_name}</option>
        ))}
      </select>
    </div>
  );
}

export function RegistrationWorkspace({ role }) {
  const [options, setOptions] = useState({ programs: [], courses: [], professors: [] });
  const [optionsStatus, setOptionsStatus] = useState('loading');
  const [optionsError, setOptionsError] = useState('');
  const [busyAction, setBusyAction] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [existingStudentCourses, setExistingStudentCourses] = useState([]);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [inviteProgramId, setInviteProgramId] = useState('');
  const [inviteBusy, setInviteBusy] = useState(false);
  const [inviteError, setInviteError] = useState('');
  const [inviteNotice, setInviteNotice] = useState('');
  const [invitations, setInvitations] = useState([]);
  const [invitationsStatus, setInvitationsStatus] = useState('idle');
  const [invitationsVersion, setInvitationsVersion] = useState(0);

  useEffect(() => {
    if (role !== 'professor') return undefined;
    let active = true;
    setInvitationsStatus('loading');
    listStudentInvitations()
      .then((rows) => { if (active) { setInvitations(Array.isArray(rows) ? rows : []); setInvitationsStatus('ready'); } })
      .catch(() => { if (active) { setInvitations([]); setInvitationsStatus('error'); } });
    return () => { active = false; };
  }, [role, invitationsVersion]);

  async function handleInviteSubmit(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const email = String(new FormData(form).get('email') || '').trim();
    setInviteBusy(true);
    setInviteError('');
    setInviteNotice('');
    try {
      const result = await inviteStudent({ email, programId: inviteProgramId });
      if (result?.emailSent) {
        form.reset();
        setInviteNotice(result.message || 'Invitation sent.');
      } else {
        setInviteError(result?.message || 'The invitation was created, but the e-mail could not be sent.');
      }
    } catch (submitError) {
      setInviteError(submitError.message || 'The invitation could not be sent.');
    } finally {
      setInviteBusy(false);
      setInvitationsVersion((value) => value + 1);
    }
  }

  useEffect(() => {
    let active = true;
    setOptionsStatus('loading');
    getRegistrationOptions()
      .then((result) => {
        if (!active) return;
        setOptions({
          programs: Array.isArray(result?.programs) ? result.programs : [],
          courses: Array.isArray(result?.courses) ? result.courses : [],
          professors: Array.isArray(result?.professors) ? result.professors : [],
        });
        const programIds = (result?.programs || []).map((program) => program.id);
        setInviteProgramId((current) => programIds.includes(current) ? current : programIds[0] || '');
        setOptionsStatus('ready');
        setOptionsError('');
      })
      .catch((loadError) => {
        if (!active) return;
        setOptionsStatus('error');
        setOptionsError(loadError.message || 'Authorized registration options could not be loaded.');
      });
    return () => { active = false; };
  }, [refreshVersion]);

  async function submit(action, data, form) {
    setBusyAction(action);
    setError('');
    setNotice('');
    try {
      const result = await submitRegistrationAction(action, data);
      if (form) form.reset();
      if (action === 'enroll-existing-student') setExistingStudentCourses([]);
      setNotice(result?.message || successMessage(action, result));
      setRefreshVersion((value) => value + 1);
    } catch (submitError) {
      setError(submitError.message || 'The registration request could not be completed.');
    } finally {
      setBusyAction('');
    }
  }

  function successMessage(action, result) {
    if (result?.reusedAccount) {
      return `Existing Student account reused. ${result.enrolled || 0} new course enrollment${result.enrolled === 1 ? '' : 's'} added; the home program was not changed.`;
    }
    return {
      'enroll-existing-student': `Existing Student account enrolled in ${result?.enrolled || 0} new course${result?.enrolled === 1 ? '' : 's'}.`,
    }[action] || 'Registration request completed.';
  }

  function handleExistingStudentSubmit(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    void submit('enroll-existing-student', {
      email: data.get('email'),
      courseIds: existingStudentCourses,
    }, form);
  }

  function renderStatus() {
    return (
      <>
        {optionsError && <p className="student-data-error" role="alert">{optionsError}</p>}
        {error && <p className="student-data-error" role="alert">{error}</p>}
        {notice && <p className="student-evidence-success" role="status">{notice}</p>}
      </>
    );
  }

  const loading = optionsStatus === 'loading' || Boolean(busyAction);

  return (
    <section className="screen active registration-screen">
      <div className="page-heading">
        <div>
          <div className="eyebrow">Account administration</div>
          <h1>Student invitations and enrollment</h1>
          <p className="subtitle">Actions are checked against your current program and course authorizations.</p>
        </div>
        <button
          className="secondary"
          type="button"
          onClick={() => setRefreshVersion((value) => value + 1)}
          disabled={loading}
        >
          Refresh options
        </button>
      </div>
      {renderStatus()}
      {optionsStatus === 'loading' && <p className="student-detail-message" role="status">Loading authorized programs and courses…</p>}
      {optionsStatus === 'error' && <p className="field-hint">Registration is unavailable until authorized options load.</p>}

      {role === 'professor' && optionsStatus === 'ready' && (
        <div className="registration-grid professor-registration-grid">
          <section className="panel form-panel" aria-labelledby="invite-student-title">
            <h2 className="section-title" id="invite-student-title">Invite a Student</h2>
            <p className="field-hint">The Student receives a private, single-use link (valid for 72 hours) to create their own account with their name, student number and password. Inviting does not enroll them in any course.</p>
            <form className="registration-form" onSubmit={handleInviteSubmit}>
              <div className="field"><label htmlFor="invite-student-email">Student email</label><input id="invite-student-email" name="email" type="email" autoComplete="off" required maxLength={254} /></div>
              <ProgramOptions
                programs={options.programs}
                value={inviteProgramId}
                onChange={setInviteProgramId}
                id="invite-student-program"
              />
              <button className="primary" type="submit" disabled={inviteBusy || !inviteProgramId}>
                {inviteBusy ? 'Sending…' : 'Send invitation'}
              </button>
              {inviteNotice && <p className="student-evidence-success" role="status">{inviteNotice}</p>}
              {inviteError && <p className="student-data-error" role="alert">{inviteError}</p>}
            </form>
            <h3 className="section-title invitations-heading">Your invitations</h3>
            {invitationsStatus === 'loading' && <p className="field-hint" role="status">Loading invitations…</p>}
            {invitationsStatus === 'error' && <p className="student-data-error" role="alert">Invitations could not be loaded.</p>}
            {invitationsStatus === 'ready' && invitations.length === 0 && <p className="field-hint">No invitations yet.</p>}
            {invitationsStatus === 'ready' && invitations.length > 0 && (
              <ul className="invitation-list" aria-label="Student invitations">
                {invitations.map((invitation) => (
                  <li key={invitation.id}>
                    <strong>{invitation.email}</strong>
                    <span>{invitation.program_name || '—'}</span>
                    <span className={`invitation-status ${invitation.status}`}>{{ pending: 'Pending', used: 'Registered', revoked: 'Replaced', expired: 'Expired' }[invitation.status] || invitation.status}</span>
                    {invitation.status === 'pending' && invitation.email_delivery === 'failed' && <span className="student-data-error">E-mail failed — send again</span>}
                  </li>
                ))}
              </ul>
            )}
          </section>
          <section className="panel form-panel">
            <h2 className="section-title">Enroll an existing Student</h2>
            <p className="field-hint">Links an existing Student account to one of your course offerings. Only courses of the Student's own academic program are accepted; duplicate enrollments are ignored.</p>
            <form className="registration-form" onSubmit={handleExistingStudentSubmit}>
              <div className="field"><label htmlFor="existing-student-email">Student email</label><input id="existing-student-email" name="email" type="email" autoComplete="email" required maxLength={254} /></div>
              <SelectionList
                id="existing-student-course"
                label="Courses to enroll"
                items={options.courses}
                selected={existingStudentCourses}
                onChange={setExistingStudentCourses}
                getLabel={(course) => `${course.course_code} · ${course.course_name}`}
              />
              <button className="primary" type="submit" disabled={loading || !existingStudentCourses.length}>
                {busyAction === 'enroll-existing-student' ? 'Saving…' : 'Enroll existing Student'}
              </button>
            </form>
          </section>
        </div>
      )}
    </section>
  );
}

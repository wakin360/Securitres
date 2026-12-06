import React, { useEffect, useState } from 'react';
import { inviteStudent, listStudentInvitations } from '../services/invitations.js';
import { getRegistrationOptions, submitRegistrationAction } from '../services/registration.js';

function toggleSelection(values, value) {
  return values.includes(value)
    ? values.filter((item) => item !== value)
    : [...values, value];
}

function courseLabel(course) {
  const professor = course.professor_name || (course.professor_id ? 'Assigned' : 'Unassigned');
  return `${course.course_code} · ${course.course_name} — ${professor}`;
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
  const [professorCourses, setProfessorCourses] = useState([]);
  const [studentCourses, setStudentCourses] = useState([]);
  const [studentHomeProgram, setStudentHomeProgram] = useState('');
  const [courseProgramId, setCourseProgramId] = useState('');
  const [courseToAssignId, setCourseToAssignId] = useState('');
  const [professorToAssignId, setProfessorToAssignId] = useState('');
  const [courseToReassignId, setCourseToReassignId] = useState('');
  const [professorToReassignId, setProfessorToReassignId] = useState('');
  const [courseForAdditionalProfessorId, setCourseForAdditionalProfessorId] = useState('');
  const [additionalProfessorId, setAdditionalProfessorId] = useState('');
  const [professorToRevokeId, setProfessorToRevokeId] = useState('');
  const [revokeProgramId, setRevokeProgramId] = useState('');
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
        setCourseProgramId((current) => programIds.includes(current) ? current : programIds[0] || '');
        setStudentHomeProgram((current) => programIds.includes(current) ? current : programIds[0] || '');
        setInviteProgramId((current) => programIds.includes(current) ? current : programIds[0] || '');
        setRevokeProgramId((current) => programIds.includes(current) ? current : programIds[0] || '');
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

  const unassignedCourses = options.courses.filter((course) => !course.professor_id);
  const assignedCourses = options.courses.filter((course) => course.professor_id);
  const distinctCourses = [...new Map(options.courses.map((course) => [
    `${course.program_id}:${course.course_code.toLowerCase()}`,
    course,
  ])).values()];
  const courseToAssign = unassignedCourses.find((course) => course.id === courseToAssignId);
  const courseToReassign = assignedCourses.find((course) => course.id === courseToReassignId);
  const courseForAdditionalProfessor = distinctCourses.find((course) => (
    course.id === courseForAdditionalProfessorId
  ));
  const professorsForAssignment = options.professors.filter((professor) => (
    professor.program_id === courseToAssign?.program_id
  ));
  const professorsForReassignment = options.professors.filter((professor) => (
    professor.program_id === courseToReassign?.program_id
  ));
  const professorsForAdditionalCourse = options.professors.filter((professor) => (
    professor.program_id === courseForAdditionalProfessor?.program_id
  ));
  const professorsForRevocation = options.professors.filter((professor) => (
    professor.program_id === revokeProgramId
  ));

  async function submit(action, data, form) {
    setBusyAction(action);
    setError('');
    setNotice('');
    try {
      const result = await submitRegistrationAction(action, data);
      if (form) form.reset();
      if (action === 'register-professor') {
        setProfessorCourses([]);
      }
      if (action === 'register-student') {
        setStudentCourses([]);
        setStudentHomeProgram('');
      }
      if (action === 'enroll-existing-student') setExistingStudentCourses([]);
      if (action === 'assign-course') {
        setCourseToAssignId('');
        setProfessorToAssignId('');
      }
      if (action === 'reassign-course') {
        setCourseToReassignId('');
        setProfessorToReassignId('');
      }
      if (action === 'add-course-professor') {
        setCourseForAdditionalProfessorId('');
        setAdditionalProfessorId('');
      }
      if (action === 'revoke-professor-program') setProfessorToRevokeId('');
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
      'register-professor': 'Professor registration and course assignments are complete.',
      'register-student': 'Student registration and course enrollments are complete.',
      'enroll-existing-student': `Existing Student account enrolled in ${result?.enrolled || 0} new course${result?.enrolled === 1 ? '' : 's'}.`,
      'grant-professor-program': 'Professor program authorization granted.',
      'revoke-professor-program': 'Professor program authorization revoked.',
      'assign-course': 'Professor assigned to the course.',
      'reassign-course': 'Course Professor assignment updated.',
      'add-course-professor': 'Another Professor has been assigned to this course.',
      'create-course': 'Course created. Assign a Professor to make it available for enrollment.',
    }[action] || 'Registration request completed.';
  }

  function handleProfessorSubmit(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    void submit('register-professor', {
      email: data.get('email'),
      fullName: data.get('fullName'),
      temporaryPassword: data.get('temporaryPassword'),
      programIds: [...new Set(options.courses
        .filter((course) => professorCourses.includes(course.id))
        .map((course) => course.program_id))],
      courseIds: professorCourses,
    }, form);
  }

  function handleStudentSubmit(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    void submit('register-student', {
      email: data.get('email'),
      fullName: data.get('fullName'),
      studentNumber: data.get('studentNumber'),
      temporaryPassword: data.get('temporaryPassword'),
      homeProgramId: studentHomeProgram,
      courseIds: studentCourses,
    }, form);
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

  function handleCreateCourse(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    void submit('create-course', {
      courseCode: data.get('courseCode'),
      courseName: data.get('courseName'),
      programId: courseProgramId || data.get('programId'),
    }, form);
  }

  function handleAssignCourse(event) {
    event.preventDefault();
    const form = event.currentTarget;
    void submit('assign-course', {
      courseId: courseToAssignId,
      professorId: professorToAssignId,
    }, form);
  }

  function handleReassignCourse(event) {
    event.preventDefault();
    const form = event.currentTarget;
    void submit('reassign-course', {
      courseId: courseToReassignId,
      professorId: professorToReassignId,
    }, form);
  }

  function handleAddCourseProfessor(event) {
    event.preventDefault();
    const form = event.currentTarget;
    void submit('add-course-professor', {
      courseId: courseForAdditionalProfessorId,
      professorId: additionalProfessorId,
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
          <h1>{role === 'dean' ? 'Professor and course management' : 'Student invitations and enrollment'}</h1>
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

      {role === 'dean' && optionsStatus === 'ready' && (
        <div className="registration-grid">
          <section className="panel form-panel">
            <div className="form-section">
              <h2 className="section-title">Register or assign a Professor</h2>
              <p className="field-hint">A temporary password is used only for a new account; existing account passwords are never accessed or changed. Existing Professor names are updated only when you are authorized for every active program assigned to that Professor. Assigning an already-taught course creates a separate offering and keeps the current assignment.</p>
              <form className="registration-form" onSubmit={handleProfessorSubmit}>
                <div className="field"><label htmlFor="professor-full-name">Professor name</label><input id="professor-full-name" name="fullName" autoComplete="name" required maxLength={160} /></div>
                <div className="field"><label htmlFor="professor-email">Professor email</label><input id="professor-email" name="email" type="email" autoComplete="email" required maxLength={254} /></div>
                <div className="field"><label htmlFor="professor-temporary-password">Temporary Password (new accounts only)</label><input id="professor-temporary-password" name="temporaryPassword" type="password" autoComplete="new-password" maxLength={128} /></div>
                <SelectionList
                  id="professor-course"
                  label="Courses to teach"
                  items={options.courses}
                  selected={professorCourses}
                  onChange={setProfessorCourses}
                  getLabel={courseLabel}
                />
                <button className="primary" type="submit" disabled={loading || !professorCourses.length}>
                  {busyAction === 'register-professor' ? 'Saving…' : 'Register / assign Professor'}
                </button>
              </form>
            </div>

            <div className="form-section">
              <h2 className="section-title">Add a course</h2>
              <p className="field-hint">The course code is required by the existing course records. Course section details are managed internally.</p>
              <form className="registration-form" onSubmit={handleCreateCourse}>
                <ProgramOptions programs={options.programs} value={courseProgramId} onChange={setCourseProgramId} id="new-course-program" />
                <div className="field"><label htmlFor="new-course-code">Course code</label><input id="new-course-code" name="courseCode" required maxLength={40} /></div>
                <div className="field"><label htmlFor="new-course-name">Course name</label><input id="new-course-name" name="courseName" required maxLength={160} /></div>
                <button className="primary" type="submit" disabled={loading || !options.programs.length}>
                  {busyAction === 'create-course' ? 'Saving…' : 'Add course'}
                </button>
              </form>
            </div>
            <div className="form-section">
              <h2 className="section-title">Available courses</h2>
              {options.courses.length === 0
                ? <p className="field-hint">No courses are available in your authorized programs yet.</p>
                : <ul className="professor-course-list">{options.courses.map((course) => <li key={course.id}><strong>{courseLabel(course)}</strong><span>{options.programs.find((program) => program.id === course.program_id)?.canonical_name || 'Authorized program'}</span></li>)}</ul>}
            </div>
          </section>

          <aside className="registration-side">
            <section className="panel form-panel">
              <h2 className="section-title">Assign a Professor</h2>
              <p className="field-hint">Choose an unassigned course and a Professor authorized for its program.</p>
              <form className="registration-form" onSubmit={handleAssignCourse}>
                <div className="field">
                  <label htmlFor="assign-course-id">Course offering</label>
                  <select id="assign-course-id" name="courseId" required value={courseToAssignId} onChange={(event) => { setCourseToAssignId(event.target.value); setProfessorToAssignId(''); }}>
                    <option value="">Choose an unassigned course</option>
                    {unassignedCourses.map((course) => <option key={course.id} value={course.id}>{courseLabel(course)}</option>)}
                  </select>
                </div>
                <div className="field"><label htmlFor="assign-professor-id">Professor</label><select id="assign-professor-id" name="professorId" required value={professorToAssignId} onChange={(event) => setProfessorToAssignId(event.target.value)} disabled={!courseToAssign}><option value="">Choose a Professor</option>{professorsForAssignment.map((professor) => <option key={professor.id} value={professor.id}>{professor.full_name}</option>)}</select></div>
                <button className="primary" type="submit" disabled={loading || !courseToAssignId || !professorToAssignId}>
                  {busyAction === 'assign-course' ? 'Saving…' : 'Assign Professor'}
                </button>
              </form>
            </section>
            <section className="panel form-panel">
              <h2 className="section-title">Add another Professor</h2>
              <p className="field-hint">Create a separate internal offering so students can address a letter to the specific Professor teaching the same course.</p>
              <form className="registration-form" onSubmit={handleAddCourseProfessor}>
                <div className="field"><label htmlFor="additional-course-id">Course</label><select id="additional-course-id" value={courseForAdditionalProfessorId} onChange={(event) => { setCourseForAdditionalProfessorId(event.target.value); setAdditionalProfessorId(''); }} required><option value="">Choose a course</option>{distinctCourses.map((course) => <option key={course.id} value={course.id}>{course.course_code} · {course.course_name}</option>)}</select></div>
                <div className="field"><label htmlFor="additional-professor-id">Professor</label><select id="additional-professor-id" value={additionalProfessorId} onChange={(event) => setAdditionalProfessorId(event.target.value)} disabled={!courseForAdditionalProfessor} required><option value="">Choose a Professor</option>{professorsForAdditionalCourse.map((professor) => <option key={professor.id} value={professor.id}>{professor.full_name}</option>)}</select></div>
                <button className="secondary" type="submit" disabled={loading || !courseForAdditionalProfessorId || !additionalProfessorId}>{busyAction === 'add-course-professor' ? 'Saving…' : 'Add Professor to course'}</button>
              </form>
            </section>
            <section className="panel form-panel">
              <h2 className="section-title">Reassign a Professor</h2>
              <p className="field-hint">This changes the Professor assigned to the selected course. Existing student enrollments stay in place.</p>
              <form className="registration-form" onSubmit={handleReassignCourse}>
                <div className="field"><label htmlFor="reassign-course-id">Course</label><select id="reassign-course-id" value={courseToReassignId} onChange={(event) => { setCourseToReassignId(event.target.value); setProfessorToReassignId(''); }} required><option value="">Choose an assigned course</option>{assignedCourses.map((course) => <option key={course.id} value={course.id}>{courseLabel(course)}</option>)}</select></div>
                <div className="field"><label htmlFor="reassign-professor-id">New Professor</label><select id="reassign-professor-id" value={professorToReassignId} onChange={(event) => setProfessorToReassignId(event.target.value)} disabled={!courseToReassign} required><option value="">Choose a Professor</option>{professorsForReassignment.map((professor) => <option key={professor.id} value={professor.id}>{professor.full_name}</option>)}</select></div>
                <button className="secondary" type="submit" disabled={loading || !courseToReassignId || !professorToReassignId}>{busyAction === 'reassign-course' ? 'Saving…' : 'Reassign Professor'}</button>
              </form>
            </section>
            <section className="panel form-panel">
              <h2 className="section-title">Revoke Professor program access</h2>
              <form className="registration-form" onSubmit={(event) => {
                event.preventDefault();
                const form = event.currentTarget;
                void submit('revoke-professor-program', {
                  professorId: professorToRevokeId,
                  programId: revokeProgramId,
                }, form);
              }}>
                <div className="field"><label htmlFor="revoke-professor-id">Professor</label><select id="revoke-professor-id" value={professorToRevokeId} onChange={(event) => setProfessorToRevokeId(event.target.value)} required><option value="">Choose a Professor</option>{professorsForRevocation.map((professor) => <option key={professor.id} value={professor.id}>{professor.full_name}</option>)}</select></div>
                <ProgramOptions programs={options.programs} value={revokeProgramId} onChange={(value) => { setRevokeProgramId(value); setProfessorToRevokeId(''); }} id="revoke-program-id" />
                <button className="secondary" type="submit" disabled={loading || !revokeProgramId || !professorToRevokeId}>
                  {busyAction === 'revoke-professor-program' ? 'Saving…' : 'Revoke program access'}
                </button>
              </form>
            </section>
          </aside>
        </div>
      )}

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
            <h3 className="section-title">Your invitations</h3>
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

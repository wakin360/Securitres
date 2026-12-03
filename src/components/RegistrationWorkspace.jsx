import React, { useEffect, useState } from 'react';
import { getRegistrationOptions, submitRegistrationAction } from '../services/registration.js';

function toggleSelection(values, value) {
  return values.includes(value)
    ? values.filter((item) => item !== value)
    : [...values, value];
}

function courseLabel(course) {
  return `${course.course_code} · ${course.course_name}${course.section ? ` (${course.section})` : ''}`;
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
  const [options, setOptions] = useState({ programs: [], courses: [] });
  const [optionsStatus, setOptionsStatus] = useState('loading');
  const [optionsError, setOptionsError] = useState('');
  const [busyAction, setBusyAction] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [professorPrograms, setProfessorPrograms] = useState([]);
  const [professorCourses, setProfessorCourses] = useState([]);
  const [studentCourses, setStudentCourses] = useState([]);
  const [studentHomeProgram, setStudentHomeProgram] = useState('');
  const [existingStudentCourses, setExistingStudentCourses] = useState([]);
  const [refreshVersion, setRefreshVersion] = useState(0);

  useEffect(() => {
    let active = true;
    setOptionsStatus('loading');
    getRegistrationOptions()
      .then((result) => {
        if (!active) return;
        setOptions({
          programs: Array.isArray(result?.programs) ? result.programs : [],
          courses: Array.isArray(result?.courses) ? result.courses : [],
        });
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

  const deanCoursesForSelectedPrograms = options.courses.filter((course) => (
    professorPrograms.includes(course.program_id)
  ));

  async function submit(action, data, form) {
    setBusyAction(action);
    setError('');
    setNotice('');
    try {
      const result = await submitRegistrationAction(action, data);
      if (form) form.reset();
      if (action === 'register-professor') {
        setProfessorPrograms([]);
        setProfessorCourses([]);
      }
      if (action === 'register-student') {
        setStudentCourses([]);
        setStudentHomeProgram('');
      }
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
      'register-professor': 'Professor registration and course assignments are complete.',
      'register-student': 'Student registration and course enrollments are complete.',
      'enroll-existing-student': `Existing Student account enrolled in ${result?.enrolled || 0} new course${result?.enrolled === 1 ? '' : 's'}.`,
      'grant-professor-program': 'Professor program authorization granted.',
      'revoke-professor-program': 'Professor program authorization revoked.',
      'assign-course': 'Course Professor assignment updated.',
      'create-course': 'Course offering created and assigned.',
    }[action] || 'Registration request completed.';
  }

  function handleProfessorSubmit(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    void submit('register-professor', {
      email: data.get('email'),
      fullName: data.get('fullName'),
      programIds: professorPrograms,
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

  function handleEmailAction(event, action, extra = {}) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    void submit(action, {
      email: data.get('email'),
      ...extra,
    }, form);
  }

  function handleCreateCourse(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    void submit('create-course', {
      courseCode: data.get('courseCode'),
      courseName: data.get('courseName'),
      section: data.get('section'),
      programId: data.get('programId'),
      email: data.get('email'),
    }, form);
  }

  function handleAssignCourse(event) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    void submit('assign-course', {
      email: data.get('email'),
      courseId: data.get('courseId'),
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
          <h1>{role === 'dean' ? 'Professor and course management' : 'Student registration'}</h1>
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
              <p className="field-hint">A new Professor receives an invitation. Existing Professor accounts are reused. Selecting courses explicitly assigns them to this Professor.</p>
              <form className="registration-form" onSubmit={handleProfessorSubmit}>
                <div className="field"><label htmlFor="professor-full-name">Professor name</label><input id="professor-full-name" name="fullName" autoComplete="name" required maxLength={160} /></div>
                <div className="field"><label htmlFor="professor-email">Professor email</label><input id="professor-email" name="email" type="email" autoComplete="email" required maxLength={254} /></div>
                <SelectionList
                  id="professor-program"
                  label="Programs to authorize"
                  items={options.programs}
                  selected={professorPrograms}
                  onChange={(nextPrograms) => {
                    setProfessorPrograms(nextPrograms);
                    setProfessorCourses((current) => current.filter((courseId) => (
                      options.courses.some((course) => (
                        course.id === courseId && nextPrograms.includes(course.program_id)
                      ))
                    )));
                  }}
                />
                <SelectionList
                  id="professor-course"
                  label="Course offerings to assign"
                  items={deanCoursesForSelectedPrograms}
                  selected={professorCourses}
                  onChange={setProfessorCourses}
                  getLabel={courseLabel}
                />
                <button className="primary" type="submit" disabled={loading || !professorPrograms.length}>
                  {busyAction === 'register-professor' ? 'Saving…' : 'Register / assign Professor'}
                </button>
              </form>
            </div>

            <div className="form-section">
              <h2 className="section-title">Create a course offering</h2>
              <form className="registration-form" onSubmit={handleCreateCourse}>
                <ProgramOptions programs={options.programs} />
                <div className="field"><label htmlFor="new-course-code">Course code</label><input id="new-course-code" name="courseCode" required maxLength={40} /></div>
                <div className="field"><label htmlFor="new-course-name">Course name</label><input id="new-course-name" name="courseName" required maxLength={160} /></div>
                <div className="field"><label htmlFor="new-course-section">Section</label><input id="new-course-section" name="section" required maxLength={40} /></div>
                <div className="field"><label htmlFor="new-course-professor">Assigned Professor email</label><input id="new-course-professor" name="email" type="email" required maxLength={254} /></div>
                <button className="primary" type="submit" disabled={loading || !options.programs.length}>
                  {busyAction === 'create-course' ? 'Saving…' : 'Create offering'}
                </button>
              </form>
            </div>
          </section>

          <aside className="registration-side">
            <section className="panel form-panel">
              <h2 className="section-title">Assign or reassign a course</h2>
              <p className="field-hint">Only a Dean authorized for the course program can change its assigned Professor.</p>
              <form className="registration-form" onSubmit={handleAssignCourse}>
                <div className="field">
                  <label htmlFor="assign-course-id">Course offering</label>
                  <select id="assign-course-id" name="courseId" required defaultValue="">
                    <option value="" disabled>Choose a course</option>
                    {options.courses.map((course) => <option key={course.id} value={course.id}>{courseLabel(course)}</option>)}
                  </select>
                </div>
                <div className="field"><label htmlFor="assign-professor-email">Professor email</label><input id="assign-professor-email" name="email" type="email" required maxLength={254} /></div>
                <button className="primary" type="submit" disabled={loading || !options.courses.length}>
                  {busyAction === 'assign-course' ? 'Saving…' : 'Assign / reassign Professor'}
                </button>
              </form>
            </section>
            <section className="panel form-panel">
              <h2 className="section-title">Revoke Professor program access</h2>
              <form className="registration-form" onSubmit={(event) => {
                const form = event.currentTarget;
                const data = new FormData(form);
                handleEmailAction(event, 'revoke-professor-program', { programId: data.get('programId') });
              }}>
                <div className="field"><label htmlFor="revoke-professor-email">Professor email</label><input id="revoke-professor-email" name="email" type="email" required maxLength={254} /></div>
                <ProgramOptions programs={options.programs} id="revoke-program-id" />
                <button className="secondary" type="submit" disabled={loading || !options.programs.length}>
                  {busyAction === 'revoke-professor-program' ? 'Saving…' : 'Revoke program access'}
                </button>
              </form>
            </section>
          </aside>
        </div>
      )}

      {role === 'professor' && optionsStatus === 'ready' && (
        <div className="registration-grid professor-registration-grid">
          <section className="panel form-panel">
            <h2 className="section-title">Register a new Student</h2>
            <p className="field-hint">The selected home program is set only for a newly invited account. Existing Student accounts are reused and their home program is never changed.</p>
            <form className="registration-form" onSubmit={handleStudentSubmit}>
              <div className="field"><label htmlFor="student-full-name">Student name</label><input id="student-full-name" name="fullName" autoComplete="name" required maxLength={160} /></div>
              <div className="field"><label htmlFor="student-email">Student email</label><input id="student-email" name="email" type="email" autoComplete="email" required maxLength={254} /></div>
              <ProgramOptions
                programs={options.programs}
                value={studentHomeProgram}
                onChange={setStudentHomeProgram}
                id="student-home-program"
              />
              <SelectionList
                id="new-student-course"
                label="Courses to enroll"
                items={options.courses}
                selected={studentCourses}
                onChange={setStudentCourses}
                getLabel={courseLabel}
              />
              <p className="field-hint">Course selections may be from any program where you currently have an active authorization.</p>
              <button className="primary" type="submit" disabled={loading || !studentHomeProgram || !studentCourses.length}>
                {busyAction === 'register-student' ? 'Saving…' : 'Register / enroll Student'}
              </button>
            </form>
          </section>
          <section className="panel form-panel">
            <h2 className="section-title">Enroll an existing Student</h2>
            <p className="field-hint">The existing account is reused. Its home program remains unchanged.</p>
            <form className="registration-form" onSubmit={handleExistingStudentSubmit}>
              <div className="field"><label htmlFor="existing-student-email">Student email</label><input id="existing-student-email" name="email" type="email" autoComplete="email" required maxLength={254} /></div>
              <SelectionList
                id="existing-student-course"
                label="Courses to enroll"
                items={options.courses}
                selected={existingStudentCourses}
                onChange={setExistingStudentCourses}
                getLabel={courseLabel}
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

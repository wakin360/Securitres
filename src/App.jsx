import React, { useEffect, useRef, useState } from 'react';
import logo from '../ua-logo.png';
import { getSupabaseClient, isSupabaseConfigured } from './lib/supabase.js';
import { getProfileForUser, profileRoles } from './services/profile.js';
import {
  StudentLetterSubmissionError,
  createStudentLetterWithEvidence,
  createStudentSubmissionWithEvidence,
  maximumSubmissionCourses,
  getStudentCourses,
  getStudentLetterDetails,
  getStudentLetters,
} from './services/studentLetters.js';
import {
  getProfessorOfferingsForStudentCourse,
  getStudentCourseChoices,
} from './utils/studentLetterOptions.js';
import {
  EvidenceUploadError,
  getStudentEvidence,
  getStudentEvidenceSignedUrl,
  uploadStudentEvidence,
  validateEvidenceFile,
} from './services/studentEvidence.js';
import {
  getDeanEvidenceSignedUrl,
  getDeanLetters,
  getDeanLetterDetails,
  submitDeanDecision,
} from './services/deanReview.js';
import {
  getStudentDecisionNotification,
  sendStudentDecisionNotification,
} from './services/studentDecisionNotifications.js';
import {
  getProfessorCourses,
  getProfessorEvidence,
  getProfessorEvidenceSignedUrl,
  getProfessorLetterDetails,
  getProfessorLetterStudentIdentity,
  getProfessorLetters,
  getProfessorNotificationDeliveries,
  submitProfessorDecision,
} from './services/professorLetters.js';
import {
  getProfessorIdentityStatesForAccount,
  updateProfessorIdentityState,
} from './utils/professorIdentityState.js';
import { ProfessorIdentityCell } from './components/ProfessorIdentityCell.js';
import { RegistrationWorkspace } from './components/RegistrationWorkspace.jsx';
import { PasswordInput } from './components/PasswordInput.jsx';
import { EvidenceItem } from './components/EvidenceItem.jsx';

const STORAGE_KEYS = {
  letters: 'ua-excuse-letters-v1',
  notifications: 'ua-notifications-v1',
};

const studentProgramMissingMessage = 'Your academic program is not assigned yet. Contact Student Affairs to complete your account setup.';

const seedLetters = [
  { id: 'UA-2026-0418', studentName: 'Mika Santos', studentNumber: '2024-01842', program: 'BS Information Technology, 2nd year', email: 'mika.santos@ua.edu', course: 'Data Structures', professor: 'Prof. Elena Cruz', parentContact: '0917-123-4567', dateFrom: '2026-10-15', dateTo: '2026-10-15', reason: 'I was unable to attend class due to a medical consultation.', evidence: ['clinic-visit.pdf'], submitted: '2026-10-16', status: 'Pending', comment: '' },
  { id: 'UA-2026-0412', studentName: 'Jonah Reyes', studentNumber: '2023-00719', program: 'BS Accountancy, 3rd year', email: 'jonah.reyes@ua.edu', course: 'Cost Accounting', professor: 'Prof. Mark Anthony Santos', parentContact: '0922-654-1122', dateFrom: '2026-10-12', dateTo: '2026-10-12', reason: 'Family emergency required me to travel home.', evidence: ['supporting-note.jpg'], submitted: '2026-10-13', status: 'Approved', comment: 'Approved. Please coordinate any missed assessment with your professor.' },
  { id: 'UA-2026-0398', studentName: 'Aira Villanueva', studentNumber: '2025-02103', program: 'BS Psychology, 1st year', email: 'aira.v@ua.edu', course: 'General Psychology', professor: 'Prof. Jenny Flores', parentContact: '0933-889-1020', dateFrom: '2026-10-08', dateTo: '2026-10-09', reason: 'I was recovering from a fever and was advised to rest.', evidence: ['medical-certificate.pdf'], submitted: '2026-10-10', status: 'Disapproved', comment: 'Please attach a readable copy of the supporting document and resubmit.' },
  { id: 'UA-2026-0381', studentName: 'Mika Santos', studentNumber: '2024-01842', program: 'BS Information Technology, 2nd year', email: 'mika.santos@ua.edu', course: 'Discrete Mathematics', professor: 'Prof. Elena Cruz', parentContact: '0917-123-4567', dateFrom: '2026-10-02', dateTo: '2026-10-02', reason: 'I had a scheduled medical appointment.', evidence: ['appointment-slip.png'], submitted: '2026-10-03', status: 'Approved', comment: 'Approved. Thank you for providing supporting evidence.' },
];

const seedNotifications = [
  { id: 'n1', user: 'Prof. Elena Cruz', role: 'professor', email: 'elena.prof@edu.ph', message: 'Approved excuse letter for Mika Santos is ready to review.', createdAt: '2026-10-17' },
];

function readStored(key, fallback) {
  try {
    const value = localStorage.getItem(key);
    return value ? JSON.parse(value) : fallback;
  } catch {
    return fallback;
  }
}

function writeStored(key, value) {
  localStorage.setItem(key, JSON.stringify(value));
}

function authFailureMessage(error, signingIn = false, profileLookup = false) {
  const message = String(error?.message || '').toLowerCase();
  if (profileLookup) {
    if (error?.name === 'AuthRetryableFetchError' || error instanceof TypeError || message.includes('fetch')) {
      return 'Could not reach the profile service. Check your internet connection and try again.';
    }
    return 'Could not load your profile. Check your connection and try again.';
  }
  if (signingIn && (error?.status === 400 || error?.code === 'invalid_credentials' || message.includes('invalid login credentials'))) {
    return 'Email or password is incorrect.';
  }
  if (error?.name === 'AuthRetryableFetchError' || error instanceof TypeError || message.includes('fetch')) {
    return 'Could not reach the sign-in service. Check your internet connection and try again.';
  }
  return signingIn
    ? 'Could not sign in right now. Please try again.'
    : 'Could not verify your sign-in session. Check your connection and retry.';
}

function formatDate(value) {
  if (!value) return '—';
  const date = /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T12:00:00`) : new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

function formatDateTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? '—'
    : date.toLocaleString('en-US', { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function dateRange(letter) {
  return letter.dateFrom === letter.dateTo
    ? formatDate(letter.dateFrom)
    : `${formatDate(letter.dateFrom)} – ${formatDate(letter.dateTo)}`;
}

function getLetterDeepLink(letterId) {
  const url = new URL(window.location.href);
  url.pathname = '/';
  url.search = '';
  url.hash = '';
  url.searchParams.set('letter', letterId);
  return url.toString();
}

function letterStatusLabel(status) {
  if (status === 'dean_approved') return 'Awaiting Professor';
  return status.charAt(0).toUpperCase() + status.slice(1);
}

// The Dean's approval is only the first of two decisions; a decision is final once it is
// 'approved' or 'disapproved'. Dean approvals ('dean_approved') never notify the Student.
function isFinalLetterStatus(status) {
  return status === 'approved' || status === 'disapproved';
}

function toStudentLetterView(letter, profile, authUser) {
  const course = letter.course_offerings;
  const courseName = course
    ? `${course.course_code} · ${course.course_name}`
    : 'Course unavailable';

  return {
    id: letter.id,
    studentName: profile?.full_name || authUser?.email || 'Student',
    studentNumber: profile?.student_number || 'Student number not provided',
    program: profile?.program || 'Program not provided',
    email: authUser?.email || '',
    course: courseName,
    professor: letter.recipient_professor_name || 'Professor unavailable',
    studentSection: letter.student_section || '',
    parentContact: letter.contact?.parent_guardian_phone || '',
    dateFrom: letter.absence_start,
    dateTo: letter.absence_end,
    reason: letter.reason,
    evidence: [],
    submitted: letter.submitted_at,
    status: letterStatusLabel(letter.status),
    comment: letter.dean_comment || '',
    professorComment: letter.professor_comment || '',
    submissionId: letter.submission_id || null,
  };
}

function toDeanLetterView(letter) {
  const course = letter.course;
  const student = letter.student;
  const professor = course?.professor;
  return {
    id: letter.id,
    studentName: student?.full_name || 'Student profile unavailable',
    studentNumber: student?.student_number || 'Not provided',
    program: student?.program || 'Not provided',
    course: course
      ? `${course.course_code} · ${course.course_name}`
      : 'Course unavailable',
    professor: professor?.full_name || 'Not assigned',
    studentSection: letter.student_section || '',
    parentContact: letter.contact?.parent_guardian_phone || '',
    dateFrom: letter.absence_start,
    dateTo: letter.absence_end,
    reason: letter.reason,
    submitted: letter.submitted_at,
    status: letterStatusLabel(letter.status),
    comment: letter.dean_comment || '',
  };
}

// The Dean decides a multi-course submission once, so it is listed and counted once: one row
// per submission, naming every course. The row opens a pending course letter when there is one.
function groupDeanLetterViews(letters) {
  const groups = new Map();
  for (const letter of letters) {
    const key = letter.submission_id || letter.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(letter);
  }
  return [...groups.values()].map((members) => {
    const view = toDeanLetterView(members.find((letter) => letter.status === 'pending') || members[0]);
    if (members.length < 2) return view;
    const professors = [...new Set(members.map((letter) => letter.course?.professor?.full_name).filter(Boolean))];
    const statuses = [...new Set(members.map((letter) => letterStatusLabel(letter.status)))];
    return {
      ...view,
      course: `${members.map((letter) => letter.course?.course_code || 'Course').join(', ')} · ${members.length} courses`,
      professor: professors.join(', ') || 'Not assigned',
      status: statuses.length === 1 ? statuses[0] : 'Mixed',
      courseCount: members.length,
    };
  });
}

function toProfessorLetterView(letter) {
  const course = letter.course;
  return {
    id: letter.id,
    courseId: letter.course_id,
    course: course
      ? `${course.course_code} · ${course.course_name}`
      : 'Course unavailable',
    studentSection: letter.student_section || '',
    dateFrom: letter.absence_start,
    dateTo: letter.absence_end,
    reason: letter.reason,
    parentContact: letter.contact?.parent_guardian_phone || '',
    submitted: letter.submitted_at,
    status: letterStatusLabel(letter.status),
    rawStatus: letter.status,
    approvedAt: letter.decided_at,
    professorDecidedAt: letter.professor_decided_at || null,
    professorComment: letter.professor_comment || '',
  };
}

function parentContactSchemaFailureMessage(error) {
  const message = `${error?.message || ''} ${error?.details || ''}`.toLowerCase();
  const missingContactFunction = (error?.code === 'PGRST202' || error?.code === '42883')
    && message.includes('create_student_excuse_letter');
  const missingContactRelation = ['PGRST200', '42P01'].includes(error?.code)
    && message.includes('excuse_letter_contacts');

  if (missingContactFunction) {
    return 'Student Professor and section selection is not enabled in the database yet. Apply migration 20261206162315_simplify_academic_workflows.sql, then retry.';
  }
  if (missingContactRelation) {
    return 'Parent/guardian contact support is not enabled in the database yet. Apply migration 20261112180000_parent_guardian_contact.sql, then retry.';
  }
  return '';
}

function studentDataFailureMessage(error) {
  if (import.meta.env.DEV) console.error('Student excuse-letter request failed.', error);
  if (error instanceof StudentLetterSubmissionError) return error.message;
  if (error instanceof EvidenceUploadError) return error.message;
  const parentContactMessage = parentContactSchemaFailureMessage(error);
  if (parentContactMessage) return parentContactMessage;
  if (error?.code === '42501' || error?.code === 'PGRST301') {
    return 'You do not have permission to access this student data. Refresh your session or contact support.';
  }
  if (error?.code === '23503') {
    return 'The selected course is no longer available for your enrollment. Refresh your courses and try again.';
  }
  if (error instanceof TypeError || error?.name === 'AuthRetryableFetchError') {
    return 'Could not reach the student services database. Check your connection and try again.';
  }
  return 'Could not load or save student records. Please try again.';
}

function professorDataFailureMessage(error) {
  if (import.meta.env.DEV) console.error('Professor letter request failed.', error);
  if (error?.code === '42501' || error?.code === 'PGRST301') {
    return 'You do not have permission to access these Professor records. Refresh your session or contact support.';
  }
  if (error instanceof TypeError || error?.name === 'AuthRetryableFetchError') {
    return 'Could not reach the Professor services database. Check your connection and try again.';
  }
  return 'Could not load Professor records. Please try again.';
}

function reviewDataFailureMessage(error) {
  if (import.meta.env.DEV) console.error('Dean review request failed.', error);
  const parentContactMessage = parentContactSchemaFailureMessage(error);
  if (parentContactMessage) return parentContactMessage;
  if (error?.code === '42501' || error?.code === 'PGRST301') {
    return 'You do not have permission to review this letter. Refresh your session or contact support.';
  }
  if (error?.code === 'P0001') {
    return 'This letter has already been decided or is no longer available for review. Refresh the pending queue.';
  }
  if (error instanceof TypeError || error?.name === 'AuthRetryableFetchError') {
    return 'Could not reach the review service. Check your connection and try again.';
  }
  return 'Could not load or save this review. Please try again.';
}

function initials(name) {
  return (name || '?').split(/\s+/).slice(0, 2).map((part) => part[0]).join('').toUpperCase();
}

function Status({ value }) {
  const normalized = value.toLowerCase().replace(/\s+/g, '-');
  const statusClass = normalized === 'rejected' ? 'disapproved' : normalized;
  return <span className={`status ${statusClass}`}>{value}</span>;
}

function StudentCell({ letter }) {
  return (
    <div className="student-cell">
      <span className="mini-avatar">{initials(letter.studentName)}</span>
      <span>
        <span className="student-name">{letter.studentName}</span>
        <span className="student-id">{letter.studentNumber}</span>
      </span>
    </div>
  );
}

function LetterTable({ items, mode, profileRole, onOpen, emptyText, professorIdentities = {}, onRetryProfessorIdentity, tableClass = '' }) {
  if (!items.length) return <div className="empty-state">{emptyText}</div>;
  if (mode === 'student') {
    return (
      <div className={`table-wrap${tableClass ? ` ${tableClass}-wrap` : ''}`}>
        <table className={tableClass}>
          <thead><tr><th>Course</th><th>Professor</th><th>Your section</th><th>Absence dates</th><th>Reason</th><th>Submitted</th><th>Status</th><th /></tr></thead>
          <tbody>
            {items.map((letter) => (
              <tr key={letter.id}>
                <td data-label="Course">{letter.course}</td>
                <td data-label="Professor">{letter.professor}</td>
                <td data-label="Your section">{letter.studentSection || '—'}</td>
                <td data-label="Absence dates">{dateRange(letter)}</td>
                <td data-label="Reason" className="student-reason">{letter.reason}</td>
                <td data-label="Submitted">{formatDate(letter.submitted)}</td>
                <td data-label="Status"><Status value={letter.status} /></td>
                <td className="table-action"><button className="review-link" type="button" onClick={() => onOpen(letter.id)}>Details</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  if (mode === 'professor') {
    return (
      <div className="table-wrap professor-table-wrap">
        <table className="professor-letters-table">
          <thead><tr><th>Student Name</th><th>Student Number</th><th>Course</th><th>Student section</th><th>Absence dates</th><th>Dean approved</th><th>Status</th><th /></tr></thead>
          <tbody>
            {items.map((letter) => (
              <tr key={letter.id}>
                <td data-label="Student" className="professor-identity-cell"><ProfessorIdentityCell identityState={professorIdentities[letter.id]} field="full_name" letterId={letter.id} onRetry={onRetryProfessorIdentity} /></td>
                <td data-label="Student number" className="professor-identity-cell"><ProfessorIdentityCell identityState={professorIdentities[letter.id]} field="student_number" letterId={letter.id} onRetry={onRetryProfessorIdentity} /></td>
                <td data-label="Course" className="professor-course-cell">{letter.course}</td>
                <td data-label="Section">{letter.studentSection || '—'}</td>
                <td data-label="Absence dates">{dateRange(letter)}</td>
                <td data-label="Dean approved">{formatDate(letter.approvedAt)}</td>
                <td data-label="Status"><Status value={letter.status} /></td>
                <td className="table-action"><button className="review-link" type="button" onClick={() => onOpen(letter.id)}>{letter.rawStatus === 'dean_approved' ? 'Review' : 'Details'}</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  if (mode === 'history') {
    return (
      <div className="table-wrap">
        <table>
          <thead><tr><th>Student</th><th>Course / section</th><th>Reason</th><th>Submitted</th><th>Status</th><th /></tr></thead>
          <tbody>
            {items.map((letter) => (
              <tr key={letter.id}>
                <td data-label="Student"><StudentCell letter={letter} /></td>
                <td data-label="Course">{letter.course}</td>
                <td data-label="Reason" className="student-reason">{letter.reason}</td>
                <td data-label="Submitted">{formatDate(letter.submitted)}</td>
                <td data-label="Status"><Status value={letter.status === 'Disapproved' ? 'Rejected' : letter.status} /></td>
                <td className="table-action"><button className="review-link" type="button" onClick={() => onOpen(letter.id)}>Details</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Student</th>
            {mode !== 'recent' && <th>Course</th>}
            {mode === 'history' ? <th>Submitted</th> : <th>Absence dates</th>}
            {mode !== 'history' && <th>Submitted</th>}
            <th>{mode === 'history' ? 'Decision' : 'Status'}</th>
            {mode === 'history' && <th>Dean comment</th>}
            <th />
          </tr>
        </thead>
        <tbody>
          {items.map((letter) => (
            <tr key={letter.id}>
              <td data-label="Student"><StudentCell letter={letter} /></td>
              {mode !== 'recent' && <td data-label="Course">{letter.course}</td>}
              {mode === 'history' ? <td data-label="Submitted">{formatDate(letter.submitted)}</td> : <td data-label="Absence dates">{dateRange(letter)}</td>}
              {mode !== 'history' && <td data-label="Submitted">{formatDate(letter.submitted)}</td>}
              <td data-label={mode === 'history' ? 'Decision' : 'Status'}><Status value={letter.status} /></td>
              {mode === 'history' && <td data-label="Dean comment">{letter.comment || <span className="muted-dash">—</span>}</td>}
              <td className="table-action"><button className="review-link" type="button" onClick={() => onOpen(letter.id)}>{profileRole === 'dean' && letter.status === 'Pending' ? 'Review' : 'Details'}</button></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function QRCode({ letterId }) {
  const [dataUrl, setDataUrl] = useState('');
  const [generationError, setGenerationError] = useState('');
  const letterUrl = getLetterDeepLink(letterId);

  useEffect(() => {
    let active = true;
    setDataUrl('');
    setGenerationError('');
    import('qrcode').then(({ default: QRCodeGenerator }) => QRCodeGenerator.toDataURL(letterUrl, {
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 240,
      color: { dark: '#08285f', light: '#ffffff' },
    })).then((result) => {
      if (active) setDataUrl(result);
    }).catch((error) => {
      if (!active) return;
      console.error('Could not generate the letter QR code.', error);
      setGenerationError('The QR code could not be generated. Use the secure link below instead.');
    });
    return () => { active = false; };
  }, [letterUrl]);

  return (
    <div className="qr-box">
      <div className="detail-label">Open this exact letter</div>
      {dataUrl ? (
        <img className="qr-image" src={dataUrl} alt={`QR code to open excuse letter ${letterId}`} />
      ) : null}
      {generationError && <p className="qr-error" role="alert">{generationError}</p>}
      <a className="qr-link" href={letterUrl}>Open letter {letterId}</a>
      <span className="qr-note">Sign in to Securitres; normal letter-access permissions apply.</span>
    </div>
  );
}

export default function App() {
  const [authUser, setAuthUser] = useState(null);
  const [profile, setProfile] = useState(null);
  const [profileRole, setProfileRole] = useState(null);
  const [studentCourses, setStudentCourses] = useState([]);
  const [studentCoursesStatus, setStudentCoursesStatus] = useState('idle');
  const [studentCoursesError, setStudentCoursesError] = useState('');
  const [studentSelectedProfessorId, setStudentSelectedProfessorId] = useState('');
  const [studentSelectedCourseId, setStudentSelectedCourseId] = useState('');
  // Course-first selection: the course (code + name) is chosen first, then one of its offerings' Professors.
  const [studentSelectedCourseKey, setStudentSelectedCourseKey] = useState('');
  // Additional courses of a multi-course submission: [{ key, offeringId, professorId }].
  const [studentExtraCourses, setStudentExtraCourses] = useState([]);
  const [studentLetters, setStudentLetters] = useState([]);
  const [studentLettersStatus, setStudentLettersStatus] = useState('idle');
  const [studentLettersError, setStudentLettersError] = useState('');
  const [studentRefreshVersion, setStudentRefreshVersion] = useState(0);
  const [studentSubmitting, setStudentSubmitting] = useState(false);
  const [studentSubmitError, setStudentSubmitError] = useState('');
  const [studentSubmissionNotice, setStudentSubmissionNotice] = useState('');
  const [studentSubmissionFiles, setStudentSubmissionFiles] = useState([]);
  const [studentSubmissionFileError, setStudentSubmissionFileError] = useState('');
  const [studentSubmitProgress, setStudentSubmitProgress] = useState('');
  const [studentDetail, setStudentDetail] = useState(null);
  const [studentDetailStatus, setStudentDetailStatus] = useState('idle');
  const [studentDetailError, setStudentDetailError] = useState('');
  const [studentEvidence, setStudentEvidence] = useState([]);
  const [studentEvidenceStatus, setStudentEvidenceStatus] = useState('idle');
  const [studentEvidenceError, setStudentEvidenceError] = useState('');
  const [studentEvidenceFile, setStudentEvidenceFile] = useState(null);
  const [studentEvidenceFileError, setStudentEvidenceFileError] = useState('');
  const [studentEvidenceUploading, setStudentEvidenceUploading] = useState(false);
  const [studentEvidenceSuccess, setStudentEvidenceSuccess] = useState('');
  const [deanLetters, setDeanLetters] = useState([]);
  const [deanLettersStatus, setDeanLettersStatus] = useState('idle');
  const [deanLettersError, setDeanLettersError] = useState('');
  const [deanRefreshVersion, setDeanRefreshVersion] = useState(0);
  const [deanDetail, setDeanDetail] = useState(null);
  const [deanDetailStatus, setDeanDetailStatus] = useState('idle');
  const [deanDetailError, setDeanDetailError] = useState('');
  const [deanDecisionBusy, setDeanDecisionBusy] = useState(false);
  const [deanDecisionError, setDeanDecisionError] = useState('');
  const [deanDecisionSuccess, setDeanDecisionSuccess] = useState('');
  const [professorDecisionBusy, setProfessorDecisionBusy] = useState(false);
  const [professorDecisionError, setProfessorDecisionError] = useState('');
  const [professorDecisionSuccess, setProfessorDecisionSuccess] = useState('');
  const [professorNotificationStates, setProfessorNotificationStates] = useState({});
  // Delivery state of the Student e-mail for decisions this Professor made, loaded from the
  // database (never kept only in memory) so a failed send can still be retried after a reload.
  const [professorDeliveries, setProfessorDeliveries] = useState([]);
  const [professorDeliveriesStatus, setProfessorDeliveriesStatus] = useState('idle');
  const [professorDeliveriesError, setProfessorDeliveriesError] = useState('');
  const [deanNotificationStates, setDeanNotificationStates] = useState({});
  const [professorCourses, setProfessorCourses] = useState([]);
  const [professorCoursesStatus, setProfessorCoursesStatus] = useState('idle');
  const [professorCoursesError, setProfessorCoursesError] = useState('');
  const [professorLetters, setProfessorLetters] = useState([]);
  const [professorLettersStatus, setProfessorLettersStatus] = useState('idle');
  const [professorLettersError, setProfessorLettersError] = useState('');
  const [professorRefreshVersion, setProfessorRefreshVersion] = useState(0);
  const [professorTableIdentities, setProfessorTableIdentities] = useState({ accountId: null, byLetterId: {} });
  const [professorCourseFilter, setProfessorCourseFilter] = useState('all');
  const [professorDateFromFilter, setProfessorDateFromFilter] = useState('');
  const [professorDateToFilter, setProfessorDateToFilter] = useState('');
  const [professorDetail, setProfessorDetail] = useState(null);
  const [professorDetailStatus, setProfessorDetailStatus] = useState('idle');
  const [professorDetailError, setProfessorDetailError] = useState('');
  const [professorStudentIdentity, setProfessorStudentIdentity] = useState(null);
  const [professorStudentIdentityStatus, setProfessorStudentIdentityStatus] = useState('idle');
  const [professorStudentIdentityError, setProfessorStudentIdentityError] = useState('');
  const [professorEvidence, setProfessorEvidence] = useState([]);
  const [professorEvidenceStatus, setProfessorEvidenceStatus] = useState('idle');
  const [professorEvidenceError, setProfessorEvidenceError] = useState('');
  const [authStatus, setAuthStatus] = useState('checking-session');
  const [authError, setAuthError] = useState('');
  const [authLoading, setAuthLoading] = useState(false);
  const [authCheckVersion, setAuthCheckVersion] = useState(0);
  const [signingOut, setSigningOut] = useState(false);
  const [letters, setLetters] = useState(() => readStored(STORAGE_KEYS.letters, seedLetters));
  const [notifications] = useState(() => readStored(STORAGE_KEYS.notifications, seedNotifications));
  const [screen, setScreen] = useState('dashboard');
  const [currentLetterId, setCurrentLetterId] = useState(null);
  const [decisionComment, setDecisionComment] = useState('');
  const [toast, setToast] = useState('');
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('all');
  const [historySearch, setHistorySearch] = useState('');
  const [historyFilter, setHistoryFilter] = useState('all');
  const toastTimer = useRef(null);
  const authResolutionId = useRef(0);
  // The account whose profile and workspace are currently loaded (null while none is).
  const resolvedAuthUserId = useRef(null);
  const studentDetailRequestId = useRef(0);
  const studentEvidenceRequestId = useRef(0);
  const deanDetailRequestId = useRef(0);
  const professorDetailRequestId = useRef(0);
  const professorIdentityRequestId = useRef(0);
  const professorTableIdentityRequestIds = useRef({});
  const professorTableIdentityAccountId = useRef(null);
  const professorEvidenceRequestId = useRef(0);
  const handledDeepLinkId = useRef('');
  const displayName = profile?.full_name || authUser?.email || 'University user';
  const displayInitials = initials(displayName);
  const visibleLetters = profileRole === 'student'
    ? studentLetters.map((letter) => toStudentLetterView(letter, profile, authUser))
    : profileRole === 'dean'
      ? groupDeanLetterViews(deanLetters)
      : profileRole === 'professor'
      ? professorLetters.map(toProfessorLetterView)
      : letters;

  useEffect(() => {
    let active = true;
    if (!isSupabaseConfigured) {
      setAuthStatus('missing-configuration');
      return () => { active = false; };
    }

    let client;
    try {
      client = getSupabaseClient();
    } catch {
      setAuthStatus('missing-configuration');
      return () => { active = false; };
    }

    const resolveSession = async (session) => {
      const requestId = ++authResolutionId.current;
      const user = session?.user ?? null;
      resolvedAuthUserId.current = null;
      setAuthError('');
      setAuthUser(user);
      setProfile(null);
      setProfileRole(null);

      if (!user) {
        setAuthStatus('ready');
        setScreen('dashboard');
        return;
      }

      setAuthStatus('loading-profile');
      try {
        const userProfile = await getProfileForUser(user.id);
        if (!active || requestId !== authResolutionId.current) return;
        if (!userProfile) {
          setAuthStatus('missing-profile');
          return;
        }
        if (!profileRoles.includes(userProfile.role)) {
          setAuthStatus('invalid-role');
          return;
        }
        setProfile(userProfile);
        setProfileRole(userProfile.role);
        setAuthStatus('ready');
        resolvedAuthUserId.current = user.id;
      } catch (error) {
        if (!active || requestId !== authResolutionId.current) return;
        setAuthError(authFailureMessage(error, false, true));
        setAuthStatus('profile-error');
      }
    };

    const initialRequestId = ++authResolutionId.current;
    const { data: { subscription } } = client.auth.onAuthStateChange((event, session) => {
      if (event === 'INITIAL_SESSION' || !active) return;
      // Returning to the tab makes Supabase re-check the session and refresh its token
      // (SIGNED_IN / TOKEN_REFRESHED for the same account). Nothing changed for the app, so
      // keep the loaded workspace (open letter, typed form) instead of reloading everything.
      // API calls read the current token from the client on every request.
      if (event !== 'SIGNED_OUT' && session?.user?.id && session.user.id === resolvedAuthUserId.current) return;
      window.setTimeout(() => {
        if (active) void resolveSession(session);
      }, 0);
    });

    client.auth.getSession()
      .then(({ data: { session }, error }) => {
        if (!active || initialRequestId !== authResolutionId.current) return;
        if (error) {
          setAuthUser(null);
          setProfile(null);
          setProfileRole(null);
          setAuthError(authFailureMessage(error));
          setAuthStatus('error');
          return;
        }
        void resolveSession(session);
      })
      .catch((error) => {
        if (!active || initialRequestId !== authResolutionId.current) return;
        setAuthUser(null);
        setProfile(null);
        setProfileRole(null);
        setAuthError(authFailureMessage(error));
        setAuthStatus('error');
      });

    return () => {
      active = false;
      authResolutionId.current += 1;
      subscription.unsubscribe();
    };
  }, [authCheckVersion]);

  useEffect(() => {
    let active = true;
    if (profileRole !== 'student' || !authUser?.id) {
      setStudentCourses([]);
      setStudentCoursesStatus('idle');
      setStudentCoursesError('');
      setStudentSelectedProfessorId('');
      setStudentSelectedCourseId('');
      setStudentSelectedCourseKey('');
      setStudentExtraCourses([]);
      setStudentLetters([]);
      setStudentLettersStatus('idle');
      setStudentLettersError('');
      return () => { active = false; };
    }

    setStudentCourses([]);
    setStudentCoursesStatus('loading');
    setStudentCoursesError('');
    setStudentSelectedProfessorId('');
    setStudentSelectedCourseId('');
    setStudentSelectedCourseKey('');
    setStudentExtraCourses([]);
    setStudentLetters([]);
    setStudentLettersStatus('loading');
    setStudentLettersError('');

    getStudentCourses(authUser.id)
      .then((coursesForStudent) => {
        if (!active) return;
        setStudentCourses(coursesForStudent);
        setStudentCoursesStatus('ready');
      })
      .catch((error) => {
        if (!active) return;
        setStudentCoursesError(studentDataFailureMessage(error));
        setStudentCoursesStatus('error');
      });

    getStudentLetters(authUser.id)
      .then((lettersForStudent) => {
        if (!active) return;
        setStudentLetters(lettersForStudent);
        setStudentLettersStatus('ready');
      })
      .catch((error) => {
        if (!active) return;
        setStudentLettersError(studentDataFailureMessage(error));
        setStudentLettersStatus('error');
      });

    return () => { active = false; };
  }, [authUser?.id, profileRole, studentRefreshVersion]);

  useEffect(() => {
    let active = true;
    if (profileRole !== 'dean') {
      setDeanLetters([]);
      setDeanLettersStatus('idle');
      setDeanLettersError('');
      return () => { active = false; };
    }

    setDeanLettersStatus('loading');
    setDeanLettersError('');
    getDeanLetters()
      .then((lettersForDean) => {
        if (!active) return;
        setDeanLetters(lettersForDean);
        setDeanLettersStatus('ready');
      })
      .catch((error) => {
        if (!active) return;
        setDeanLetters([]);
        setDeanLettersError(reviewDataFailureMessage(error));
        setDeanLettersStatus('error');
      });

    return () => { active = false; };
  }, [profileRole, deanRefreshVersion]);

  useEffect(() => {
    let active = true;
    if (profileRole !== 'professor' || !authUser?.id) {
      professorTableIdentityAccountId.current = null;
      setProfessorCourses([]);
      setProfessorCoursesStatus('idle');
      setProfessorCoursesError('');
      setProfessorLetters([]);
      setProfessorLettersStatus('idle');
      setProfessorLettersError('');
      setProfessorTableIdentities({ accountId: null, byLetterId: {} });
      Object.keys(professorTableIdentityRequestIds.current).forEach((letterId) => {
        professorTableIdentityRequestIds.current[letterId] += 1;
      });
      setProfessorDetail(null);
      setProfessorDetailStatus('idle');
      setProfessorEvidence([]);
      setProfessorEvidenceStatus('idle');
      return () => { active = false; };
    }

    professorTableIdentityAccountId.current = authUser.id;
    setProfessorCourses([]);
    setProfessorCoursesStatus('loading');
    setProfessorCoursesError('');
    setProfessorLetters([]);
    setProfessorLettersStatus('idle');
    setProfessorLettersError('');
    setProfessorDeliveries([]);
    setProfessorDeliveriesStatus('loading');
    setProfessorDeliveriesError('');
    setProfessorTableIdentities({ accountId: authUser.id, byLetterId: {} });
    Object.keys(professorTableIdentityRequestIds.current).forEach((letterId) => {
      professorTableIdentityRequestIds.current[letterId] += 1;
    });

    getProfessorCourses()
      .then((courses) => {
        if (!active) return;
        setProfessorCourses(courses);
        setProfessorCoursesStatus('ready');
      })
      .catch((error) => {
        if (!active) return;
        setProfessorCourses([]);
        setProfessorCoursesError(professorDataFailureMessage(error));
        setProfessorCoursesStatus('error');
      });

    getProfessorLetters()
      .then((lettersForProfessor) => {
        if (!active) return;
        setProfessorLetters(lettersForProfessor);
        setProfessorLettersStatus('ready');
      })
      .catch((error) => {
        if (!active) return;
        setProfessorLetters([]);
        setProfessorLettersError(professorDataFailureMessage(error));
        setProfessorLettersStatus('error');
      });

    getProfessorNotificationDeliveries()
      .then((rows) => {
        if (!active) return;
        setProfessorDeliveries(Array.isArray(rows) ? rows : []);
        setProfessorDeliveriesStatus('ready');
      })
      .catch((error) => {
        if (!active) return;
        setProfessorDeliveries([]);
        setProfessorDeliveriesError(professorDataFailureMessage(error));
        setProfessorDeliveriesStatus('error');
      });

    return () => { active = false; };
  }, [authUser?.id, profileRole, professorRefreshVersion]);

  useEffect(() => {
    let active = true;
    const accountId = profileRole === 'professor' ? authUser?.id || null : null;
    professorTableIdentityAccountId.current = accountId;

    if (!accountId || professorLettersStatus !== 'ready') {
      setProfessorTableIdentities({ accountId, byLetterId: {} });
      return () => { active = false; };
    }

    setProfessorTableIdentities({
      accountId,
      byLetterId: Object.fromEntries(professorLetters.map((letter) => [
        letter.id,
        { status: 'loading', identity: null },
      ])),
    });
    professorLetters.forEach((letter) => {
      void requestProfessorTableIdentity(letter.id, accountId, () => active);
    });

    return () => { active = false; };
  }, [authUser?.id, profileRole, professorLetters, professorLettersStatus]);

  useEffect(() => {
    if (profileRole === 'dean' && deanLettersStatus !== 'ready') return;
    if (profileRole === 'student' && studentLettersStatus !== 'ready') return;
    if (profileRole !== 'dean' && profileRole !== 'student') return;
    const url = new URL(window.location.href);
    const letterId = url.searchParams.get('letter');
    if (!letterId || handledDeepLinkId.current === letterId) return;

    handledDeepLinkId.current = letterId;
    url.searchParams.delete('letter');
    window.history.replaceState({}, '', url);

    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(letterId)) {
      if (profileRole === 'dean') {
        setDeanDetailError('The letter link is invalid. Open the request from your Dean dashboard.');
        setCurrentLetterId(letterId);
        setDeanDetailStatus('error');
        setDeanRefreshVersion((version) => version + 1);
      } else {
        setStudentDetailError('The letter link is invalid. Open a letter from your records.');
        setCurrentLetterId(letterId);
        setStudentDetailStatus('error');
      }
      return;
    }

    if (profileRole === 'dean') setDeanRefreshVersion((version) => version + 1);
    void openLetter(letterId);
  }, [profileRole, deanLettersStatus, studentLettersStatus]);

  useEffect(() => {
    let active = true;
    const requestId = ++studentEvidenceRequestId.current;
    if (profileRole !== 'student' || !studentDetail?.id) {
      setStudentEvidence([]);
      setStudentEvidenceStatus('idle');
      setStudentEvidenceError('');
      setStudentEvidenceFile(null);
      setStudentEvidenceFileError('');
      setStudentEvidenceSuccess('');
      return () => { active = false; };
    }

    setStudentEvidence([]);
    setStudentEvidenceStatus('loading');
    setStudentEvidenceError('');
    setStudentEvidenceFile(null);
    setStudentEvidenceFileError('');
    setStudentEvidenceSuccess('');

    getStudentEvidence(studentDetail.id)
      .then((records) => {
        if (!active || requestId !== studentEvidenceRequestId.current) return;
        setStudentEvidence(records);
        setStudentEvidenceStatus('ready');
      })
      .catch((error) => {
        if (!active || requestId !== studentEvidenceRequestId.current) return;
        setStudentEvidenceError(studentDataFailureMessage(error));
        setStudentEvidenceStatus('error');
      });

    return () => { active = false; };
  }, [profileRole, studentDetail?.id]);

  function showToast(message) {
    setToast(message);
    window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(''), 2600);
  }

  function persist(key, value, message) {
    try {
      writeStored(key, value);
      return true;
    } catch {
      showToast(message);
      return false;
    }
  }

  function changeLetters(next) {
    if (persist(STORAGE_KEYS.letters, next, 'Could not save this letter. Try fewer or smaller image files.')) {
      setLetters(next);
      return true;
    }
    return false;
  }

  function navigate(nextScreen) {
    if (nextScreen === 'submit' && (profileRole !== 'student' || !profile?.program_id)) return;
    setScreen(nextScreen);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  async function handleLogin(event) {
    event.preventDefault();
    if (!isSupabaseConfigured || authLoading) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const email = String(data.get('email')).trim().toLowerCase();
    const password = String(data.get('password'));
    data.delete('password');
    form.reset();
    setAuthLoading(true);
    setAuthError('');
    try {
      const { data: { session }, error } = await getSupabaseClient().auth.signInWithPassword({ email, password });
      if (error) {
        setAuthError(authFailureMessage(error, true));
        return;
      }
      if (session?.user) {
        const requestId = ++authResolutionId.current;
        resolvedAuthUserId.current = null;
        setAuthUser(session.user);
        setProfile(null);
        setProfileRole(null);
        setAuthStatus('loading-profile');
        try {
          const userProfile = await getProfileForUser(session.user.id);
          if (requestId !== authResolutionId.current) return;
          if (!userProfile) {
            setAuthStatus('missing-profile');
          } else if (!profileRoles.includes(userProfile.role)) {
            setAuthStatus('invalid-role');
          } else {
            setProfile(userProfile);
            setProfileRole(userProfile.role);
            setAuthStatus('ready');
            setScreen('dashboard');
            resolvedAuthUserId.current = session.user.id;
          }
        } catch (error) {
          if (requestId !== authResolutionId.current) return;
          setAuthError(authFailureMessage(error, false, true));
          setAuthStatus('profile-error');
        }
      } else {
        setAuthError('Sign-in did not return an authenticated session. Please try again.');
      }
    } catch (error) {
      setAuthError(authFailureMessage(error, true));
    } finally {
      setAuthLoading(false);
    }
  }

  async function logout() {
    if (signingOut) return;
    setSigningOut(true);
    setAuthError('');
    try {
      const { error } = await getSupabaseClient().auth.signOut({ scope: 'local' });
      if (error) {
        setAuthError(authFailureMessage(error));
        return;
      }
      setScreen('dashboard');
      window.history.replaceState({}, '', '/');
    } catch (error) {
      setAuthError(authFailureMessage(error));
    } finally {
      setSigningOut(false);
    }
  }

  async function openLetter(id) {
    setCurrentLetterId(id);
    setDecisionComment('');
    if (profileRole === 'dean') {
      const requestId = ++deanDetailRequestId.current;
      setDeanDetail(null);
      setDeanDetailError('');
      setDeanDetailStatus('loading');
      setDeanDecisionError('');
      setDeanDecisionSuccess('');
      try {
        const detail = await getDeanLetterDetails(id);
        if (requestId !== deanDetailRequestId.current) return;
        if (!detail) {
          setDeanDetailError('This letter could not be found or is no longer available.');
          setDeanDetailStatus('error');
          return;
        }
        setDeanDetail(detail);
        setDeanDetailStatus('ready');
        if (isFinalLetterStatus(detail.status) && detail.final_reviewer !== 'professor') {
          try {
            const notification = await getStudentDecisionNotification(id, detail.status);
            if (requestId !== deanDetailRequestId.current) return;
            setDeanNotificationStates((current) => ({
              ...current,
              [id]: notification?.status === 'sent'
                ? { status: 'sent', message: 'The student email was sent.' }
                : notification?.status === 'sending'
                  ? { status: 'in_progress', message: 'The student email is being processed.' }
                  : notification?.status === 'failed'
                    ? { status: 'failed', message: 'The previous student email attempt failed. You can retry it.' }
                    : { status: 'not_sent', message: 'No student email attempt is recorded. You can send it now.' },
            }));
          } catch {
            if (requestId !== deanDetailRequestId.current) return;
            setDeanNotificationStates((current) => ({
              ...current,
              [id]: {
                status: 'failed',
                message: 'Could not load the previous email status. You can safely retry the student email.',
              },
            }));
          }
        }
      } catch (error) {
        if (requestId !== deanDetailRequestId.current) return;
        setDeanDetailError(reviewDataFailureMessage(error));
        setDeanDetailStatus('error');
      }
      return;
    }

    if (profileRole === 'professor') {
      const requestId = ++professorDetailRequestId.current;
      const identityRequestId = ++professorIdentityRequestId.current;
      const evidenceRequestId = ++professorEvidenceRequestId.current;
      setProfessorDetail(null);
      setProfessorDetailError('');
      setProfessorDetailStatus('loading');
      setProfessorStudentIdentity(null);
      setProfessorStudentIdentityError('');
      setProfessorStudentIdentityStatus('idle');
      setProfessorEvidence([]);
      setProfessorEvidenceError('');
      setProfessorEvidenceStatus('idle');
      setProfessorDecisionError('');
      setProfessorDecisionSuccess('');
      try {
        const detail = await getProfessorLetterDetails(id);
        if (requestId !== professorDetailRequestId.current) return;
        if (!detail) {
          setProfessorDetailError('This letter could not be found or is no longer available for your review.');
          setProfessorDetailStatus('error');
          return;
        }
        setProfessorDetail(detail);
        setProfessorDetailStatus('ready');
        setProfessorStudentIdentityStatus('loading');
        void loadProfessorStudentIdentity(id, identityRequestId);
        void loadProfessorEvidence(id, evidenceRequestId);
      } catch (error) {
        if (requestId !== professorDetailRequestId.current) return;
        setProfessorDetailError(professorDataFailureMessage(error));
        setProfessorDetailStatus('error');
      }
      return;
    }

    if (profileRole !== 'student') return;

    const requestId = ++studentDetailRequestId.current;
    setStudentDetail(null);
    setStudentDetailError('');
    setStudentDetailStatus('loading');
    try {
      const detail = await getStudentLetterDetails({ studentId: authUser.id, letterId: id });
      if (requestId !== studentDetailRequestId.current) return;
      if (!detail) {
        setStudentDetailError('This letter could not be found or is no longer available.');
        setStudentDetailStatus('error');
        return;
      }
      setStudentDetail(detail);
      setStudentDetailStatus('ready');
    } catch (error) {
      if (requestId !== studentDetailRequestId.current) return;
      setStudentDetailError(studentDataFailureMessage(error));
      setStudentDetailStatus('error');
    }
  }

  function closeLetter() {
    studentDetailRequestId.current += 1;
    studentEvidenceRequestId.current += 1;
    deanDetailRequestId.current += 1;
    professorDetailRequestId.current += 1;
    professorIdentityRequestId.current += 1;
    professorEvidenceRequestId.current += 1;
    setCurrentLetterId(null);
    setStudentDetail(null);
    setStudentDetailError('');
    setStudentDetailStatus('idle');
    setStudentEvidence([]);
    setStudentEvidenceStatus('idle');
    setStudentEvidenceError('');
    setStudentEvidenceFile(null);
    setStudentEvidenceFileError('');
    setStudentEvidenceSuccess('');
    setDeanDetail(null);
    setDeanDetailStatus('idle');
    setDeanDetailError('');
    setDeanDecisionBusy(false);
    setDeanDecisionError('');
    setDeanDecisionSuccess('');
    setProfessorDetail(null);
    setProfessorDetailStatus('idle');
    setProfessorDetailError('');
    setProfessorStudentIdentity(null);
    setProfessorStudentIdentityStatus('idle');
    setProfessorStudentIdentityError('');
    setProfessorEvidence([]);
    setProfessorEvidenceStatus('idle');
    setProfessorEvidenceError('');
  }

  async function loadProfessorStudentIdentity(letterId, requestId) {
    try {
      const identity = await getProfessorLetterStudentIdentity(letterId);
      if (requestId !== professorIdentityRequestId.current) return;
      setProfessorStudentIdentity(identity);
      setProfessorStudentIdentityStatus('ready');
    } catch (error) {
      if (requestId !== professorIdentityRequestId.current) return;
      setProfessorStudentIdentity(null);
      setProfessorStudentIdentityError(professorDataFailureMessage(error));
      setProfessorStudentIdentityStatus('error');
    }
  }

  async function requestProfessorTableIdentity(letterId, accountId, isRequestCurrent = () => true) {
    const requestId = (professorTableIdentityRequestIds.current[letterId] || 0) + 1;
    professorTableIdentityRequestIds.current[letterId] = requestId;
    setProfessorTableIdentities((current) => updateProfessorIdentityState(current, {
      letterId,
      accountId,
      requestId,
      status: 'loading',
      identity: null,
    }));

    try {
      const identity = await getProfessorLetterStudentIdentity(letterId);
      const staleReason = !isRequestCurrent()
        ? 'effect-cleanup'
        : professorTableIdentityAccountId.current !== accountId
          ? 'account-changed'
          : professorTableIdentityRequestIds.current[letterId] !== requestId
            ? 'request-replaced'
            : null;
      if (staleReason) {
        return;
      }

      setProfessorTableIdentities((current) => {
        const next = updateProfessorIdentityState(current, {
          letterId,
          accountId,
          requestId,
          status: identity ? 'ready' : 'unavailable',
          identity,
        });
        return next;
      });
    } catch (error) {
      const staleReason = !isRequestCurrent()
        ? 'effect-cleanup'
        : professorTableIdentityAccountId.current !== accountId
          ? 'account-changed'
          : professorTableIdentityRequestIds.current[letterId] !== requestId
            ? 'request-replaced'
            : null;
      if (staleReason) return;

      console.error('Professor table identity request failed.', error);
      setProfessorTableIdentities((current) => updateProfessorIdentityState(current, {
        letterId,
        accountId,
        requestId,
        status: 'error',
        identity: null,
      }));
    }
  }

  function retryProfessorTableIdentity(letterId) {
    if (
      profileRole !== 'professor'
      || professorLettersStatus !== 'ready'
      || !authUser?.id
      || !professorLetters.some((letter) => letter.id === letterId)
      || professorTableIdentities.accountId === authUser.id
        && professorTableIdentities.byLetterId[letterId]?.status === 'loading'
    ) return;

    void requestProfessorTableIdentity(letterId, authUser.id);
  }

  function retryProfessorStudentIdentity() {
    if (!professorDetail?.id || professorStudentIdentityStatus === 'loading') return;
    const requestId = ++professorIdentityRequestId.current;
    setProfessorStudentIdentity(null);
    setProfessorStudentIdentityError('');
    setProfessorStudentIdentityStatus('loading');
    void loadProfessorStudentIdentity(professorDetail.id, requestId);
  }

  async function loadProfessorEvidence(letterId, requestId) {
    setProfessorEvidence([]);
    setProfessorEvidenceError('');
    setProfessorEvidenceStatus('loading');
    try {
      const records = await getProfessorEvidence(letterId);
      if (requestId !== professorEvidenceRequestId.current) return;
      setProfessorEvidence(records);
      setProfessorEvidenceStatus('ready');
    } catch (error) {
      if (requestId !== professorEvidenceRequestId.current) return;
      setProfessorEvidenceError(professorDataFailureMessage(error));
      setProfessorEvidenceStatus('error');
    }
  }

  function refreshProfessorEvidence() {
    if (!professorDetail?.id || professorEvidenceStatus === 'loading') return;
    const requestId = ++professorEvidenceRequestId.current;
    void loadProfessorEvidence(professorDetail.id, requestId);
  }

  async function decideDeanLetter(decision) {
    if (profileRole !== 'dean' || deanDetail?.status !== 'pending' || deanDecisionBusy) return;
    const label = decision === 'approved' ? 'approve' : 'disapprove';
    const groupedCount = deanDetail.submission_id
      ? deanLetters.filter((letter) => letter.submission_id === deanDetail.submission_id && letter.status === 'pending').length
      : 1;
    const target = groupedCount > 1 ? `this submission (${groupedCount} courses)` : 'this excuse letter';
    if (!window.confirm(`Confirm that you want to ${label} ${target}? This decision cannot be changed.`)) return;

    const letterId = deanDetail.id;
    const requestId = deanDetailRequestId.current;
    setDeanDecisionBusy(true);
    setDeanDecisionError('');
    setDeanDecisionSuccess('');
    try {
      const result = await submitDeanDecision({
        letterId,
        decision,
        comment: decisionComment,
      });
      setDeanDetail((current) => current && current.id === letterId
        ? { ...current, ...result }
        : current);
      const routedToProfessor = result?.status === 'dean_approved';
      const decidedCount = Array.isArray(result?.letters) ? result.letters.length : 1;
      setDeanDecisionSuccess(routedToProfessor
        ? (decidedCount > 1
          ? `Submission approved. Each of its ${decidedCount} courses was sent to its own Professor for the final decision. The student has not been notified yet.`
          : 'Letter approved and sent to the assigned Professor for the final decision. The student has not been notified yet.')
        : (decidedCount > 1
          ? `Submission ${decision} for all ${decidedCount} courses. The decision has been recorded.`
          : `Letter ${decision}. The decision has been recorded.`));
      setDeanRefreshVersion((version) => version + 1);
      showToast(routedToProfessor ? 'Letter sent to the Professor.' : `Letter ${decision}.`);

      // Only a final decision notifies the Student. A Dean approval is intermediate.
      if (!routedToProfessor) {
        // A rejected multi-course submission sends the Student one email that lists every
        // course; the server records it against each course letter of the submission.
        const decidedIds = Array.isArray(result?.letters) && result.letters.length
          ? result.letters.map((letter) => letter.id)
          : [letterId];
        setDeanNotificationStates((current) => ({
          ...current,
          ...Object.fromEntries(decidedIds.map((id) => [id, { status: 'sending', message: 'Sending the student email…' }])),
        }));
        void deliverStudentDecisionNotification(letterId, decidedIds);
      }

      try {
        const refreshedDetail = await getDeanLetterDetails(letterId);
        if (requestId === deanDetailRequestId.current && refreshedDetail) {
          setDeanDetail(refreshedDetail);
        }
      } catch (refreshError) {
        if (requestId === deanDetailRequestId.current) {
          setDeanDetailError(`The decision was saved, but the latest details could not be refreshed. ${reviewDataFailureMessage(refreshError)}`);
        }
      }
    } catch (error) {
      setDeanDecisionError(reviewDataFailureMessage(error));
    } finally {
      setDeanDecisionBusy(false);
    }
  }

  async function retryDeanStudentNotification() {
    const letterId = deanDetail?.id;
    const notificationState = deanNotificationStates[letterId];
    if (profileRole !== 'dean' || !letterId || !isFinalLetterStatus(deanDetail.status)
        || deanDetail.final_reviewer === 'professor'
        || notificationState?.status === 'sending') return;

    setDeanNotificationStates((current) => ({
      ...current,
      [letterId]: { status: 'sending', message: 'Retrying the student email…' },
    }));
    await deliverStudentDecisionNotification(letterId);
  }

  async function deliverStudentDecisionNotification(letterId, letterIds = [letterId]) {
    const forEachLetter = (state) => Object.fromEntries(letterIds.map((id) => [id, state]));
    try {
      const notification = await sendStudentDecisionNotification(letterId);
      setDeanNotificationStates((current) => ({
        ...current,
        ...forEachLetter(notification.inProgress
          ? { status: 'in_progress', message: 'The student email is already being processed. You can check again shortly.' }
          : {
            status: 'sent',
            message: notification.alreadySent
              ? 'The student email was already sent.'
              : 'The student email was sent.',
          }),
      }));
    } catch (error) {
      setDeanNotificationStates((current) => ({
        ...current,
        ...forEachLetter({
          status: 'failed',
          message: error.message || 'The decision was saved, but the student email could not be sent.',
        }),
      }));
    }
  }

  async function decideProfessorLetter(decision) {
    if (profileRole !== 'professor' || professorDetail?.status !== 'dean_approved' || professorDecisionBusy) return;
    const label = decision === 'approved' ? 'approve' : 'disapprove';
    if (!window.confirm(`Confirm that you want to ${label} this excuse letter? This is the final decision and the student will be notified. It cannot be changed.`)) return;

    const letterId = professorDetail.id;
    const requestId = professorDetailRequestId.current;
    setProfessorDecisionBusy(true);
    setProfessorDecisionError('');
    setProfessorDecisionSuccess('');
    try {
      await submitProfessorDecision({ letterId, decision, comment: decisionComment });
      setProfessorNotificationStates((current) => ({
        ...current,
        [letterId]: { status: 'sending', message: 'Sending the student email…' },
      }));
      void deliverProfessorStudentNotification(letterId);

      if (decision === 'disapproved') {
        // A disapproved letter is no longer accessible to the Professor: do not re-read it.
        // Close the detail, refresh the queue, and let the delivery panel track the e-mail.
        closeLetter();
        setProfessorRefreshVersion((version) => version + 1);
        showToast('Letter disapproved. Your final decision is recorded and the letter is no longer available to you.');
        return;
      }

      setProfessorDecisionSuccess(`Letter ${decision}. Your final decision has been recorded.`);
      setProfessorRefreshVersion((version) => version + 1);
      showToast(`Letter ${decision}.`);

      try {
        const refreshedDetail = await getProfessorLetterDetails(letterId);
        if (requestId === professorDetailRequestId.current && refreshedDetail) {
          setProfessorDetail(refreshedDetail);
        }
      } catch (refreshError) {
        if (requestId === professorDetailRequestId.current) {
          setProfessorDecisionError(`The decision was saved, but the latest details could not be refreshed. ${professorDataFailureMessage(refreshError)}`);
        }
      }
    } catch (error) {
      setProfessorDecisionError(error?.status === 409 || error?.status === 404
        ? error.message
        : professorDataFailureMessage(error));
    } finally {
      setProfessorDecisionBusy(false);
    }
  }

  async function reloadProfessorDeliveries() {
    try {
      const rows = await getProfessorNotificationDeliveries();
      setProfessorDeliveries(Array.isArray(rows) ? rows : []);
      setProfessorDeliveriesStatus('ready');
      setProfessorDeliveriesError('');
    } catch (error) {
      setProfessorDeliveriesError(professorDataFailureMessage(error));
      setProfessorDeliveriesStatus('error');
    }
  }

  async function deliverProfessorStudentNotification(letterId) {
    try {
      const notification = await sendStudentDecisionNotification(letterId);
      setProfessorNotificationStates((current) => ({
        ...current,
        [letterId]: notification.inProgress
          ? { status: 'in_progress', message: 'The student email is already being processed. You can check again shortly.' }
          : { status: 'sent', message: notification.alreadySent ? 'The student email was already sent.' : 'The student email was sent.' },
      }));
    } catch (error) {
      setProfessorNotificationStates((current) => ({
        ...current,
        [letterId]: {
          status: 'failed',
          message: error.message || 'The decision was saved, but the student email could not be sent.',
        },
      }));
    } finally {
      // Always re-read the authoritative state from the database.
      await reloadProfessorDeliveries();
    }
  }

  // Works for any final decision this Professor made, including a disapproved letter that
  // they can no longer open. The server re-checks that the caller made the decision and
  // enforces the cool-down and idempotency; the button is only a convenience.
  async function retryProfessorStudentNotification(requestedLetterId) {
    const letterId = typeof requestedLetterId === 'string' ? requestedLetterId : professorDetail?.id;
    const known = professorDeliveries.some((delivery) => delivery.letter_id === letterId)
      || (professorDetail?.id === letterId && isFinalLetterStatus(professorDetail.status));
    if (profileRole !== 'professor' || !letterId || !known
        || professorNotificationStates[letterId]?.status === 'sending') return;
    setProfessorNotificationStates((current) => ({
      ...current,
      [letterId]: { status: 'sending', message: 'Retrying the student email…' },
    }));
    await deliverProfessorStudentNotification(letterId);
  }

  function selectStudentEvidence(event) {
    const file = event.target.files?.[0] ?? null;
    event.target.value = '';
    setStudentEvidenceSuccess('');
    setStudentEvidenceFileError(file ? validateEvidenceFile(file) : '');
    setStudentEvidenceFile(file);
  }

  function selectSubmissionEvidence(event) {
    const files = Array.from(event.target.files || []);
    event.target.value = '';
    const validationErrors = files
      .map((file) => {
        const error = validateEvidenceFile(file);
        return error ? `${file.name}: ${error}` : '';
      })
      .filter(Boolean);

    setStudentSubmissionFiles(files);
    setStudentSubmissionFileError(validationErrors.join(' '));
    setStudentSubmitError('');
    setStudentSubmissionNotice('');
  }

  function removeSubmissionEvidence(indexToRemove) {
    const remainingFiles = studentSubmissionFiles.filter((_, index) => index !== indexToRemove);
    const validationErrors = remainingFiles
      .map((file) => {
        const error = validateEvidenceFile(file);
        return error ? `${file.name}: ${error}` : '';
      })
      .filter(Boolean);
    setStudentSubmissionFiles(remainingFiles);
    setStudentSubmissionFileError(validationErrors.join(' '));
  }

  async function submitStudentEvidence(event) {
    event.preventDefault();
    if (!studentDetail?.id || !studentEvidenceFile || studentEvidenceUploading) return;

    const validationError = validateEvidenceFile(studentEvidenceFile);
    if (validationError) {
      setStudentEvidenceFileError(validationError);
      return;
    }

    const requestId = studentEvidenceRequestId.current;
    setStudentEvidenceUploading(true);
    setStudentEvidenceFileError('');
    setStudentEvidenceError('');
    setStudentEvidenceSuccess('');
    try {
      await uploadStudentEvidence({ letterId: studentDetail.id, file: studentEvidenceFile });
      if (requestId !== studentEvidenceRequestId.current) return;
      setStudentEvidenceFile(null);
      setStudentEvidenceSuccess('Evidence uploaded successfully.');
      try {
        const records = await getStudentEvidence(studentDetail.id);
        if (requestId !== studentEvidenceRequestId.current) return;
        setStudentEvidence(records);
        setStudentEvidenceStatus('ready');
      } catch (error) {
        if (requestId !== studentEvidenceRequestId.current) return;
        setStudentEvidenceStatus('error');
        setStudentEvidenceError(studentDataFailureMessage(error));
      }
    } catch (error) {
      if (requestId !== studentEvidenceRequestId.current) return;
      setStudentEvidenceFileError(studentDataFailureMessage(error));
    } finally {
      if (requestId === studentEvidenceRequestId.current) setStudentEvidenceUploading(false);
    }
  }

  async function refreshStudentEvidence() {
    if (!studentDetail?.id) return;
    const requestId = ++studentEvidenceRequestId.current;
    setStudentEvidenceStatus('loading');
    setStudentEvidenceError('');
    try {
      const records = await getStudentEvidence(studentDetail.id);
      if (requestId !== studentEvidenceRequestId.current) return;
      setStudentEvidence(records);
      setStudentEvidenceStatus('ready');
    } catch (error) {
      if (requestId !== studentEvidenceRequestId.current) return;
      setStudentEvidenceError(studentDataFailureMessage(error));
      setStudentEvidenceStatus('error');
    }
  }

  async function handleSubmitLetter(event) {
    event.preventDefault();
    if (profileRole !== 'student' || !authUser?.id || studentSubmitting) return;
    if (!profile?.program_id) {
      setStudentSubmitError(studentProgramMissingMessage);
      return;
    }
    const form = event.currentTarget;
    const data = new FormData(event.currentTarget);
    const professorId = String(data.get('professorId') || '');
    const courseId = String(data.get('courseId') || '');
    const studentSection = String(data.get('studentSection') || '').trim();
    const absenceStart = String(data.get('absenceStart') || '');
    const absenceEnd = String(data.get('absenceEnd') || '');
    const reason = String(data.get('reason') || '').trim();
    const parentGuardianPhone = String(data.get('parentGuardianPhone') || '').trim();
    setStudentSubmitError('');
    setStudentSubmissionNotice('');
    setStudentSubmitProgress('');

    if (!studentCourses.some((course) => course.id === courseId && course.professor_id === professorId)) {
      setStudentSubmitError('Choose a course taught by the selected Professor in which you are enrolled.');
      return;
    }
    if (studentExtraCourses.some((row) => !row.offeringId || !row.professorId)) {
      setStudentSubmitError('Choose a course and its Professor for every added course, or remove the empty row.');
      return;
    }
    const selections = [
      { courseId, professorId },
      ...studentExtraCourses.map((row) => ({ courseId: row.offeringId, professorId: row.professorId })),
    ];
    if (new Set(selections.map((selection) => selection.courseId)).size !== selections.length) {
      setStudentSubmitError('Each course can only be chosen once.');
      return;
    }
    if (!professorId || !courseId || !studentSection || !absenceStart || !absenceEnd || !reason || !parentGuardianPhone) {
      setStudentSubmitError('Complete the Professor, course, your section, absence dates, reason, and parent/guardian phone fields.');
      return;
    }
    if (studentSection.length > 40) {
      setStudentSubmitError('Your section must be 40 characters or fewer.');
      return;
    }
    if (parentGuardianPhone.length > 40) {
      setStudentSubmitError('The parent/guardian phone number must be 40 characters or fewer.');
      return;
    }
    if (absenceEnd < absenceStart) {
      setStudentSubmitError('The end date must be on or after the start date.');
      return;
    }
    if (studentCoursesStatus !== 'ready') {
      setStudentSubmitError('Your enrolled courses are not ready. Refresh them and try again.');
      return;
    }
    const validationErrors = studentSubmissionFiles
      .map((file) => {
        const error = validateEvidenceFile(file);
        return error ? `${file.name}: ${error}` : '';
      })
      .filter(Boolean);
    if (validationErrors.length) {
      setStudentSubmissionFileError(validationErrors.join(' '));
      return;
    }

    setStudentSubmitting(true);
    setStudentSubmitProgress(selections.length > 1 ? `Creating your excuse letter for ${selections.length} courses…` : 'Creating your excuse letter…');
    try {
      if (selections.length > 1) {
        const submission = await createStudentSubmissionWithEvidence({
          programId: profile.program_id,
          selections,
          studentSection,
          absenceStart,
          absenceEnd,
          reason,
          parentGuardianPhone,
          enrolledCourses: studentCourses,
          evidenceFiles: studentSubmissionFiles,
          onEvidenceProgress: (current, total) => {
            setStudentSubmitProgress(`Uploading evidence ${current} of ${total}…`);
          },
        });
        setStudentLetters((current) => [...submission.letters, ...current]);
        setStudentLettersStatus('ready');
        form.reset();
        setStudentSelectedProfessorId('');
        setStudentSelectedCourseId('');
        setStudentSelectedCourseKey('');
        setStudentExtraCourses([]);
        setStudentSubmissionFiles([]);
        setStudentSubmissionFileError('');
        setStudentSubmitProgress('');
        navigate('letters');
        showToast(`Your excuse letter was submitted for ${submission.letters.length} courses.`);
        return;
      }
      const createdLetter = await createStudentLetterWithEvidence({
        programId: profile.program_id,
        courseId,
        professorId,
        studentSection,
        absenceStart,
        absenceEnd,
        reason,
        parentGuardianPhone,
        enrolledCourses: studentCourses,
        evidenceFiles: studentSubmissionFiles,
        onEvidenceProgress: (current, total) => {
          setStudentSubmitProgress(`Uploading evidence ${current} of ${total}…`);
        },
      });
      setStudentLetters((current) => [createdLetter, ...current]);
      setStudentLettersStatus('ready');
      form.reset();
      setStudentSelectedProfessorId('');
      setStudentSelectedCourseId('');
      setStudentSelectedCourseKey('');
      setStudentExtraCourses([]);
      setStudentSubmissionFiles([]);
      setStudentSubmissionFileError('');
      setStudentSubmitProgress('');
      navigate('letters');
      showToast(studentSubmissionFiles.length
        ? 'Your excuse letter and evidence were submitted for review.'
        : 'Your excuse letter was submitted for review.');
    } catch (error) {
      if (error instanceof StudentLetterSubmissionError) {
        const createdLetters = error.letters || [error.letter];
        const createdIds = new Set(createdLetters.map((letter) => letter.id));
        setStudentLetters((current) => [...createdLetters, ...current.filter((letter) => !createdIds.has(letter.id))]);
        setStudentLettersStatus('ready');
        setStudentSubmissionNotice(error.message);
        form.reset();
        setStudentSelectedProfessorId('');
        setStudentSelectedCourseId('');
        setStudentSelectedCourseKey('');
        setStudentExtraCourses([]);
        setStudentSubmissionFiles([]);
        setStudentSubmissionFileError('');
        navigate('letters');
        return;
      }
      setStudentSubmitError(studentDataFailureMessage(error));
    } finally {
      setStudentSubmitting(false);
      setStudentSubmitProgress('');
    }
  }

  const sortedLetters = [...visibleLetters].sort((a, b) => (b.submitted || '').localeCompare(a.submitted || ''));
  const studentCourseChoices = getStudentCourseChoices(studentCourses);
  const professorOfferingsForSelectedCourse = getProfessorOfferingsForStudentCourse(
    studentCourses,
    studentSelectedCourseKey,
  );
  const deanLetterSummary = sortedLetters.reduce((summary, letter) => {
    if (letter.status === 'Pending') summary.pending += 1;
    if (letter.status === 'Approved') summary.approved += 1;
    if (letter.status === 'Disapproved') summary.rejected += 1;
    return summary;
  }, { pending: 0, approved: 0, rejected: 0 });
  const dashboardLetters = profileRole === 'dean' ? sortedLetters.filter((letter) => letter.status === 'Pending') : sortedLetters;
  const matches = (letter, text, status) => (!text || `${letter.studentName} ${letter.studentNumber} ${letter.course} ${letter.professor}`.toLowerCase().includes(text.toLowerCase()))
    && (status === 'all' || letter.status.toLowerCase() === status.toLowerCase());
  const allLetters = sortedLetters.filter((letter) => profileRole === 'dean'
    ? letter.status === 'Pending'
    : matches(letter, search, filter));
  const historyLetters = sortedLetters.filter((letter) => matches(letter, historySearch, historyFilter));
  const professorCourseFilterOptions = [...new Map([
    ...professorCourses,
    ...professorLetters
      .map((letter) => letter.course && { ...letter.course, id: letter.course_id })
      .filter(Boolean),
  ].map((course) => [course.id, course])).values()];
  const professorFilteredLetters = professorLetters
    .map(toProfessorLetterView)
    .filter((letter) => (!search || letter.course.toLowerCase().includes(search.toLowerCase()))
      && (professorCourseFilter === 'all' || letter.courseId === professorCourseFilter)
      && (!professorDateFromFilter || letter.dateTo >= professorDateFromFilter)
      && (!professorDateToFilter || letter.dateFrom <= professorDateToFilter));
  const professorTableIdentityByLetterId = getProfessorIdentityStatesForAccount(
    professorTableIdentities,
    authUser?.id,
  );
  // Shown on both Professor screens (Overview and Letters for review): after a disapproval the
  // letter disappears from the queue, so this is the only place its e-mail can be retried.
  const professorDeliveryPanel = profileRole !== 'professor' ? null : professorDeliveries.some((delivery) => delivery.delivery !== 'sent') ? (
    <div className="professor-delivery-panel" role="region" aria-label="Student email delivery">
      <div className="panel-title">Student email delivery</div>
      <p className="panel-kicker">Decisions you made whose student email has not been delivered yet.</p>
      <ul>
        {professorDeliveries.filter((delivery) => delivery.delivery !== 'sent').map((delivery) => {
          const live = professorNotificationStates[delivery.letter_id];
          const sending = live?.status === 'sending' || delivery.delivery === 'sending';
          return (
            <li key={delivery.letter_id}>
              <span>{delivery.decision === 'approved' ? 'Approved' : 'Disapproved'} · {formatDate(delivery.decided_at)} · {sending ? 'Sending…' : delivery.delivery === 'failed' ? 'Email not delivered' : 'Email not sent yet'}</span>
              {delivery.can_retry && !sending && <button className="secondary" type="button" onClick={() => retryProfessorStudentNotification(delivery.letter_id)}>Retry student email</button>}
              {live?.status === 'failed' && <span className="student-data-error" role="alert"> {live.message}</span>}
            </li>
          );
        })}
      </ul>
    </div>
  ) : null;

  const professorLatestApprovals = [...professorLetters]
    .sort((a, b) => (b.decided_at || '').localeCompare(a.decided_at || ''))
    .slice(0, 4)
    .map(toProfessorLetterView);
  const pendingCount = profileRole === 'dean'
    ? deanLetterSummary.pending
    : profileRole === 'professor'
      ? professorCoursesStatus === 'error' || professorLettersStatus === 'error' ? '—' : professorLetters.filter((letter) => letter.status === 'dean_approved').length
      : visibleLetters.filter((letter) => letter.status === 'Pending').length;
  const activeLetter = profileRole === 'student'
    ? studentDetail && toStudentLetterView(studentDetail, profile, authUser)
    : profileRole === 'dean'
      ? deanDetail && toDeanLetterView(deanDetail)
      : profileRole === 'professor'
        ? professorDetail && toProfessorLetterView(professorDetail)
        : letters.find((letter) => letter.id === currentLetterId);
  const studentDetailOpen = profileRole === 'student' && Boolean(currentLetterId);
  const deanDetailOpen = profileRole === 'dean' && Boolean(currentLetterId);
  const professorDetailOpen = profileRole === 'professor' && Boolean(currentLetterId);
  const modalOpen = studentDetailOpen || deanDetailOpen || professorDetailOpen || Boolean(activeLetter);

  if (authStatus === 'checking-session' || authStatus === 'loading-profile') {
    return <main className="auth-loading" role="status">{authStatus === 'loading-profile' ? 'Loading your account profile…' : 'Checking your sign-in session…'}</main>;
  }

  if (['error', 'profile-error', 'missing-profile', 'invalid-role', 'missing-configuration'].includes(authStatus)) {
    const recoveryMessage = {
      error: authError,
      'profile-error': authError,
      'missing-profile': 'Your signed-in account does not have a profile. Contact an administrator to provision your account.',
      'invalid-role': 'Your profile has an unsupported role. Access is blocked; contact an administrator.',
      'missing-configuration': 'Supabase is not configured. Set VITE_SUPABASE_URL and VITE_SUPABASE_PUBLISHABLE_KEY, then restart Vite.',
    }[authStatus];
    return (
      <section className="login-screen">
        <div className="login-aside">
          <div className="login-brand"><img src={logo} alt="University of the Assumption seal" /><div><div className="login-brand-name">University of the Assumption</div><div className="login-brand-sub">Student Affairs · San Fernando, Pampanga</div></div></div>
          <div className="login-message"><div className="eyebrow">Account access</div><h1>We could not verify your account.</h1><p>Your dashboard is unavailable until your account and profile can be verified.</p></div>
          <div className="login-footer">Academic year 2026-2027 · University of the Assumption</div>
        </div>
        <div className="login-panel"><div className="login-card">
          <h2>Account check</h2><p className="login-error" role="alert">{recoveryMessage}</p>
          {authStatus !== 'missing-configuration' && <button className="secondary auth-retry" type="button" onClick={() => { setAuthError(''); setAuthStatus('checking-session'); setAuthCheckVersion((version) => version + 1); }}>Retry</button>}
          {authUser && <button className="secondary auth-retry" type="button" onClick={logout} disabled={signingOut}>{signingOut ? 'Signing out…' : 'Sign out'}</button>}
        </div></div>
      </section>
    );
  }

  if (!authUser) {
    return (
      <section className="login-screen">
        <div className="login-aside">
          <div className="login-brand"><img src={logo} alt="University of the Assumption seal" /><div><div className="login-brand-name">University of the Assumption</div><div className="login-brand-sub">Student Affairs · San Fernando, Pampanga</div></div></div>
          <div className="login-message"><div className="eyebrow">Digital student services</div><h1>Welcome to your excuse letter desk.</h1><p>Sign in with your university account to submit, review, or access approved excuse letters.</p></div>
          <div className="login-footer">Academic year 2026-2027 · University of the Assumption</div>
        </div>
        <div className="login-panel">
          <form className="login-card" onSubmit={handleLogin}>
            <div className="eyebrow">Account access</div><h2>Sign in</h2>
            <p>{isSupabaseConfigured
              ? 'Sign in with your university account.'
              : 'Sign-in is unavailable until Supabase is configured.'}</p>
            <div className="field"><label htmlFor="login-email">University email</label><input id="login-email" name="email" type="email" autoComplete="username" required disabled={!isSupabaseConfigured || authLoading} placeholder="example@ua.edu.ph" /></div>
            <div className="field"><label htmlFor="login-password">Password</label><PasswordInput id="login-password" name="password" autoComplete="current-password" required disabled={!isSupabaseConfigured || authLoading} placeholder="Enter your password" /></div>
            <button className="primary login-submit" type="submit" disabled={!isSupabaseConfigured || authLoading}>{authLoading ? 'Signing in…' : 'Sign in'}</button>
            <a className="login-forgot" href="/reset-password.html">Forgot your password?</a>
            {authError && <p className="login-error" role="alert">{authError}</p>}
          </form>
        </div>
      </section>
    );
  }

  const roleCopy = {
    student: ['Good morning, Mika.', 'Your excuse letters, all in one place.', 'Recent letters', 'A quick look at your latest submissions', 'Excuse letters', 'Your submissions and their current status.', 'My letters'],
    dean: ['Good morning, Dean.', 'Review requests and record decisions.', 'Needs your review', 'Pending requests are ready for a decision', 'Pending Reviews', 'Review submissions and record a decision with an optional comment.', 'Pending Reviews'],
    professor: [`Good morning, ${displayName.split(/\s+/)[0]}.`, 'Your assigned courses and Dean-approved excuse letters awaiting your decision.', 'Awaiting your decision', 'Only Dean-approved letters for your assigned course offerings', 'Letters for review', 'Review Dean-approved letters for your assigned courses and make the final decision.', 'Letters for review'],
  }[profileRole];
  const statuses = ['all', 'Pending', 'Awaiting Professor', 'Approved', 'Disapproved'];

  return (
    <>
      <div className="shell">
        <aside className="sidebar">
          <div className="brand"><img className="brand-mark" src={logo} alt="University of the Assumption seal" /><div><div className="brand-name">University of the<br />Assumption</div><div className="brand-sub">Pampanga · Student Affairs</div></div></div>
          <div className="side-label">Workspace</div>
          <nav className="nav" aria-label="Main navigation">
            {[['dashboard', 'OV', 'Overview'], ['letters', 'EL', roleCopy[6]], ...(profileRole === 'student' ? [['history', 'HI', 'Letter history']] : profileRole === 'dean' ? [['history', 'HI', 'Letter History']] : []), ...(profileRole === 'professor' ? [['registration', 'RG', 'Registration']] : [])].map(([key, icon, label]) => (
              <button className={screen === key || (screen === 'submit' && key === 'letters') ? 'active' : ''} data-screen={key} key={key} onClick={() => navigate(key)} type="button">
                <span className="nav-icon">{icon}</span>{label}{key === 'letters' && <span className="nav-count">{pendingCount}</span>}
              </button>
            ))}
          </nav>
          <div className="side-foot"><strong>University of the Assumption</strong><br />San Fernando, Pampanga<br />Academic year 2026-2027</div>
        </aside>
        <main>
          <header className="topbar">
            <div className="crumb">Student Affairs <span aria-hidden="true">/</span> <b>{({ dashboard: 'Overview', letters: roleCopy[4], history: 'Letter history', submit: 'New submission', registration: 'Registration' })[screen]}</b></div>
            <div className="top-actions"><div className="user-chip"><div className="avatar">{displayInitials}</div><div><div className="user-name">{displayName}</div><div className="user-role">{profileRole} profile</div></div></div><button className="secondary" onClick={logout} disabled={signingOut} type="button">{signingOut ? 'Signing out…' : 'Sign out'}</button></div>
          </header>
          {authError && <p className="login-error auth-notice" role="alert">{authError}</p>}
          <div className="content">
            {profileRole === 'student' && !profile?.program_id && <p className="student-program-warning" role="alert">{studentProgramMissingMessage}</p>}
            {screen === 'dashboard' && (
              <section className="screen active">
                <div className="page-heading"><div><div className="eyebrow">University of the Assumption · San Fernando, Pampanga</div><h1>{roleCopy[0].replace('Mika', displayName.split(/\s+/)[0])}</h1><p className="subtitle">{roleCopy[1]}</p></div>{profileRole === 'student' && <button className="primary" onClick={() => navigate('submit')} disabled={!profile?.program_id} type="button">+ &nbsp; New excuse letter</button>}</div>
                <div className={`stats${profileRole === 'professor' ? ' professor-stats' : ''}${profileRole === 'dean' ? ' dean-stats' : ''}`}>
                  {(profileRole === 'dean' ? [
                    ['Pending Letters', deanLettersStatus === 'loading' ? '…' : deanLettersStatus === 'error' ? '—' : pendingCount, 'Awaiting your review', '!', 'stat--pending'],
                    ['Approved Letters', deanLettersStatus === 'loading' ? '…' : deanLettersStatus === 'error' ? '—' : deanLetterSummary.approved, 'Approved requests', '✓', 'stat--approved'],
                    ['Rejected Letters', deanLettersStatus === 'loading' ? '…' : deanLettersStatus === 'error' ? '—' : deanLetterSummary.rejected, 'Rejected requests', '×', 'stat--rejected'],
                    ['Total Reviewed', deanLettersStatus === 'loading' ? '…' : deanLettersStatus === 'error' ? '—' : deanLetterSummary.approved + deanLetterSummary.rejected, 'Approved and rejected', 'Σ', 'stat--reviewed'],
                  ] : profileRole === 'professor' ? [
                    ['Assigned courses', professorCoursesStatus === 'loading' ? '…' : professorCoursesStatus === 'error' ? '—' : professorCourses.length, 'Courses assigned to your account', 'C'],
                    ['Awaiting your decision', professorCoursesStatus === 'error' || professorLettersStatus === 'error' ? '—' : professorLettersStatus === 'loading' || professorCoursesStatus === 'loading' ? '…' : professorLetters.filter((letter) => letter.status === 'dean_approved').length, 'Dean-approved letters for your courses', '✓'],
                  ] : [
                    ['Total letters', profileRole === 'student' && studentLettersStatus === 'loading' ? '…' : profileRole === 'student' && studentLettersStatus === 'error' ? '—' : visibleLetters.length, 'Across your records', 'EL'],
                    ['Awaiting review', profileRole === 'student' && studentLettersStatus === 'loading' ? '…' : profileRole === 'student' && studentLettersStatus === 'error' ? '—' : visibleLetters.filter((item) => item.status === 'Pending' || item.status === 'Awaiting Professor').length, 'Awaiting Dean or Professor review', '…'],
                    ['Approved', profileRole === 'student' && studentLettersStatus === 'loading' ? '…' : profileRole === 'student' && studentLettersStatus === 'error' ? '—' : visibleLetters.filter((item) => item.status === 'Approved').length, 'Ready to view', 'OK'],
                    ['Disapproved', profileRole === 'student' && studentLettersStatus === 'loading' ? '…' : profileRole === 'student' && studentLettersStatus === 'error' ? '—' : visibleLetters.filter((item) => item.status === 'Disapproved').length, 'See Dean comments', 'NO'],
                  ]).map(([label, value, note, mark, cardClass]) => <div className={`stat${cardClass ? ` ${cardClass}` : ''}`} key={label}><div><div className="stat-label">{label}</div><div className="stat-value">{value}</div><div className="stat-note">{note}</div></div><div className="stat-mark">{mark}</div></div>)}
                </div>
                {profileRole === 'professor' ? (
                  <div className="workspace professor-workspace">
                    <section className="panel">
                      <div className="panel-head">
                        <div><div className="panel-title">Excuse letters for your review</div><div className="panel-kicker">Dean-approved letters for your assigned courses</div></div>
                        <button className="secondary" type="button" onClick={() => setProfessorRefreshVersion((version) => version + 1)} disabled={professorCoursesStatus === 'loading' || professorLettersStatus === 'loading'}>Refresh</button>
                      </div>
                      {professorCoursesError && <p className="student-data-error" role="alert">{professorCoursesError}</p>}
                      {professorLettersError && <p className="student-data-error" role="alert">{professorLettersError}</p>}
                      {professorDeliveryPanel}
                      <LetterTable
                        items={dashboardLetters.slice(0, 5)}
                        mode="professor"
                        profileRole="professor"
                        onOpen={openLetter}
                        professorIdentities={professorTableIdentityByLetterId}
                        onRetryProfessorIdentity={retryProfessorTableIdentity}
                        emptyText={professorCoursesStatus === 'loading' ? 'Loading assigned courses…' : professorCoursesStatus === 'error' ? 'Assigned courses could not be loaded.' : professorCourses.length === 0 ? 'No courses are assigned to your account.' : professorLettersStatus === 'loading' ? 'Loading letters for review…' : professorLettersStatus === 'error' ? 'Letters for review could not be loaded.' : 'Your assigned courses have no Dean-approved excuse letters yet.'}
                      />
                    </section>
                    <aside className="right-col">
                      <section className="panel">
                        <div className="panel-head"><div><div className="panel-title">Assigned courses</div><div className="panel-kicker">{professorCoursesStatus === 'loading' ? 'Loading your course assignments…' : professorCoursesStatus === 'error' ? 'Assignments unavailable' : `${professorCourses.length} assigned course${professorCourses.length === 1 ? '' : 's'}`}</div></div></div>
                        {professorCoursesStatus === 'loading' && <div className="empty-state" role="status">Loading assigned courses…</div>}
                        {professorCoursesStatus === 'error' && <div className="professor-course-error"><p className="student-data-error" role="alert">{professorCoursesError}</p><button className="secondary" type="button" onClick={() => setProfessorRefreshVersion((version) => version + 1)}>Retry</button></div>}
                        {professorCoursesStatus === 'ready' && professorCourses.length === 0 && <div className="empty-state">No courses are assigned to your account.</div>}
                        {professorCoursesStatus === 'ready' && professorCourses.length > 0 && <ul className="professor-course-list">{professorCourses.map((course) => <li key={course.id}><strong>{course.course_code} · {course.course_name}</strong><span>{course.section ? `Section ${course.section}` : 'Section not specified'}</span></li>)}</ul>}
                      </section>
                      <section className="panel professor-latest-approvals">
                        <div className="panel-head"><div><div className="panel-title">Latest approvals</div><div className="panel-kicker">Recent Dean decisions for your courses</div></div></div>
                        {professorCoursesStatus === 'loading' && <div className="empty-state" role="status">Loading approved-letter activity…</div>}
                        {(professorCoursesStatus === 'error' || professorLettersStatus === 'error') && <div className="empty-state student-data-error" role="alert">Approval activity could not be loaded.</div>}
                        {professorCoursesStatus === 'ready' && professorLettersStatus === 'loading' && <div className="empty-state" role="status">Loading approved-letter activity…</div>}
                        {professorCoursesStatus === 'ready' && professorLettersStatus === 'ready' && professorLatestApprovals.length === 0 && <div className="empty-state">No approved-letter activity yet.</div>}
                        {professorCoursesStatus === 'ready' && professorLettersStatus === 'ready' && professorLatestApprovals.length > 0 && <div className="professor-activity-list">{professorLatestApprovals.map((letter) => <div className="professor-activity-item" key={letter.id}><strong>{letter.course}</strong><span>Dean approved {formatDate(letter.approvedAt)}</span></div>)}</div>}
                      </section>
                    </aside>
                  </div>
                ) : (
                <div className="workspace">
                  <section className="panel"><div className="panel-head"><div><div className="panel-title">{profileRole === 'dean' ? 'Pending Requests' : roleCopy[2]}</div><div className="panel-kicker">{roleCopy[3]}</div></div><div className="table-tools">{profileRole === 'student' && <button className="secondary" onClick={() => setStudentRefreshVersion((version) => version + 1)} type="button" disabled={studentLettersStatus === 'loading'}>Refresh</button>}{profileRole === 'dean' && <button className="secondary" onClick={() => setDeanRefreshVersion((version) => version + 1)} type="button" disabled={deanLettersStatus === 'loading'}>Refresh</button>}{profileRole === 'student' && <button className="secondary" onClick={() => navigate('history')} type="button">View history</button>}</div></div>
                    {profileRole === 'dean' && deanLettersError && <p className="student-data-error" role="alert">{deanLettersError}</p>}
                    <LetterTable
                      items={dashboardLetters.slice(0, 5)}
                      mode={profileRole === 'student' ? 'student' : profileRole === 'dean' ? 'dean' : 'recent'}
                      profileRole={profileRole}
                      onOpen={openLetter}
                      tableClass={profileRole === 'student' ? 'student-dashboard-table' : ''}
                      emptyText={profileRole === 'dean' ? deanLettersStatus === 'loading' ? 'Loading pending letters…' : deanLettersStatus === 'error' ? 'Pending letters could not be loaded.' : 'There are no pending excuse letters to review.' : profileRole === 'student' && studentLettersStatus === 'loading' ? 'Loading your letters…' : profileRole === 'student' && studentLettersStatus === 'error' ? studentLettersError : profileRole === 'student' ? 'No excuse letters submitted yet.' : 'Nothing here yet. New letters will appear as they are submitted.'}
                    />
                  </section>
                  {profileRole === 'student' && <aside className="right-col">
                    <section className="notice student-dashboard-cta"><div className="notice-title">Ready to submit?</div><p>Start a new excuse letter.</p><button className="secondary" onClick={() => navigate('submit')} disabled={!profile?.program_id} type="button">Start a letter &nbsp; →</button></section>
                    <section className="panel"><div className="panel-head"><div><div className="panel-title">Latest activity</div><div className="panel-kicker">Updates from the letter desk</div></div></div><Activity items={visibleLetters} notifications={notifications} profileRole={profileRole} email={authUser.email} displayName={displayName} loading={studentLettersStatus === 'loading'} error={studentLettersError} /></section>
                  </aside>}
                </div>
                )}
              </section>
            )}
            {screen === 'letters' && <section className="screen active"><div className="page-heading"><div><div className="eyebrow">Excuse letter desk</div><h1>{roleCopy[4]}</h1><p className="subtitle">{roleCopy[5]}</p></div>{profileRole === 'student' && <button className="primary" onClick={() => navigate('submit')} disabled={!profile?.program_id} type="button">+ &nbsp; New excuse letter</button>}</div>
              {profileRole === 'professor' ? (
                <section className="panel">
                  <div className="panel-head professor-letter-tools">
                    <div><div className="panel-title">Approved letters</div><div className="panel-kicker">{professorCoursesStatus === 'loading' ? 'Loading assigned courses…' : professorCoursesStatus === 'error' ? 'Course assignments could not be loaded' : professorLettersStatus === 'loading' ? 'Loading approved letters…' : professorLettersStatus === 'error' ? 'Approved letters could not be loaded' : `${professorFilteredLetters.length} matching approved letter${professorFilteredLetters.length === 1 ? '' : 's'}`}</div></div>
                    <div className="professor-filters">
                      <input className="search" type="search" placeholder="Search courses" aria-label="Search courses" value={search} onChange={(event) => setSearch(event.target.value)} />
                      <select className="filter" aria-label="Filter by course" value={professorCourseFilter} onChange={(event) => setProfessorCourseFilter(event.target.value)} disabled={professorLettersStatus !== 'ready'}><option value="all">All courses</option>{professorCourseFilterOptions.map((course) => <option key={course.id} value={course.id}>{course.course_code} · {course.course_name}</option>)}</select>
                      <label className="professor-date-filter"><span>Absence from</span><input aria-label="Absence date from" type="date" value={professorDateFromFilter} onChange={(event) => setProfessorDateFromFilter(event.target.value)} /></label>
                      <label className="professor-date-filter"><span>Absence to</span><input aria-label="Absence date to" type="date" value={professorDateToFilter} onChange={(event) => setProfessorDateToFilter(event.target.value)} /></label>
                      <button className="secondary" type="button" onClick={() => setProfessorRefreshVersion((version) => version + 1)} disabled={professorCoursesStatus === 'loading' || professorLettersStatus === 'loading'}>Refresh</button>
                    </div>
                  </div>
                  {professorCoursesError && <p className="student-data-error" role="alert">{professorCoursesError}</p>}
                  {professorLettersError && <p className="student-data-error" role="alert">{professorLettersError}</p>}
                  {professorDeliveriesError && <p className="student-data-error" role="alert">{professorDeliveriesError}</p>}
                  {professorDeliveryPanel}
                  <LetterTable items={professorFilteredLetters} mode="professor" profileRole="professor" onOpen={openLetter} professorIdentities={professorTableIdentityByLetterId} onRetryProfessorIdentity={retryProfessorTableIdentity} emptyText={professorLettersStatus === 'loading' ? 'Loading approved letters…' : professorLettersStatus === 'error' ? 'Approved letters could not be loaded.' : professorLetters.length === 0 ? 'No approved letters have been assigned to your account.' : 'No approved letters match these filters.'} />
                </section>
              ) : (
              <section className="panel"><div className="panel-head"><div><div className="panel-title">{profileRole === 'dean' ? 'Pending Reviews' : 'All letters'}</div><div className="panel-kicker">{profileRole === 'dean' ? deanLettersStatus === 'loading' ? 'Loading the review queue…' : `${pendingCount} pending letter${pendingCount === 1 ? '' : 's'}` : profileRole === 'student' && studentLettersStatus === 'loading' ? 'Loading your records…' : `${sortedLetters.length} letter${sortedLetters.length === 1 ? '' : 's'} in this view`}</div></div><div className="table-tools">{profileRole === 'student' && <button className="secondary" onClick={() => setStudentRefreshVersion((version) => version + 1)} type="button" disabled={studentLettersStatus === 'loading'}>Refresh</button>}{profileRole === 'dean' && <button className="secondary" onClick={() => setDeanRefreshVersion((version) => version + 1)} type="button" disabled={deanLettersStatus === 'loading'}>Refresh</button>}{profileRole !== 'dean' && <><input className="search" type="search" placeholder="Search names or course" aria-label="Search letters" value={search} onChange={(event) => setSearch(event.target.value)} /><select className="filter" aria-label="Filter by status" value={filter} onChange={(event) => setFilter(event.target.value)}>{statuses.map((status) => <option key={status} value={status}>{status === 'all' ? 'All statuses' : status}</option>)}</select></>}</div></div>
                {profileRole === 'student' && studentSubmissionNotice && <p className="student-data-error" role="alert">{studentSubmissionNotice}</p>}
                {profileRole === 'student' && studentLettersError && <p className="student-data-error" role="alert">{studentLettersError}</p>}
                {profileRole === 'dean' && deanLettersError && <p className="student-data-error" role="alert">{deanLettersError}</p>}
                <LetterTable items={allLetters} mode={profileRole === 'student' ? 'student' : 'all'} profileRole={profileRole} onOpen={openLetter} emptyText={profileRole === 'dean' ? deanLettersStatus === 'loading' ? 'Loading pending letters…' : deanLettersStatus === 'error' ? 'Pending letters could not be loaded.' : 'There are no pending excuse letters to review.' : profileRole === 'student' && studentLettersStatus === 'loading' ? 'Loading your letters…' : profileRole === 'student' && studentLettersStatus === 'error' ? studentLettersError : profileRole === 'student' ? 'No excuse letters match this view.' : 'No letters match this view.'} />
              </section>
              )}
            </section>}
            {screen === 'history' && (profileRole === 'student' || profileRole === 'dean') && <section className="screen active"><div className="page-heading"><div><div className="eyebrow">Records & decisions</div><h1>Letter History</h1><p className="subtitle">{profileRole === 'dean' ? 'All excuse letters available to your signed-in account, including pending and decided requests.' : 'A record of your submissions and any recorded status changes.'}</p></div></div>
              <section className="panel"><div className="panel-head"><div><div className="panel-title">Complete record</div><div className="panel-kicker">{profileRole === 'dean'
                ? deanLettersStatus === 'loading' ? 'Loading letters visible to your account…' : `${sortedLetters.length} visible letter${sortedLetters.length === 1 ? '' : 's'}`
                : studentLettersStatus === 'loading' ? 'Loading your records…' : `${sortedLetters.length} complete record${sortedLetters.length === 1 ? '' : 's'}`}</div></div><div className="table-tools">{profileRole === 'student' && <button className="secondary" onClick={() => setStudentRefreshVersion((version) => version + 1)} type="button" disabled={studentLettersStatus === 'loading'}>Refresh</button>}{profileRole === 'dean' && <button className="secondary" onClick={() => setDeanRefreshVersion((version) => version + 1)} type="button" disabled={deanLettersStatus === 'loading'}>Refresh</button>}<input className="search" type="search" placeholder="Search history" aria-label="Search history" value={historySearch} onChange={(event) => setHistorySearch(event.target.value)} /><select className="filter" aria-label="Filter history by status" value={historyFilter} onChange={(event) => setHistoryFilter(event.target.value)}>{(profileRole === 'dean' ? [{ value: 'all', label: 'All' }, { value: 'Pending', label: 'Pending' }, { value: 'Approved', label: 'Approved' }, { value: 'Disapproved', label: 'Rejected' }] : statuses.map((status) => ({ value: status, label: status === 'all' ? 'All statuses' : status }))).map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select></div></div>
                {profileRole === 'student' && studentLettersError && <p className="student-data-error" role="alert">{studentLettersError}</p>}
                {profileRole === 'dean' && deanLettersError && <p className="student-data-error" role="alert">{deanLettersError}</p>}
                <LetterTable items={historyLetters} mode={profileRole === 'student' ? 'student' : 'history'} profileRole={profileRole} onOpen={openLetter} emptyText={profileRole === 'dean' ? deanLettersStatus === 'loading' ? 'Loading letters…' : deanLettersStatus === 'error' ? 'Letter history could not be loaded.' : 'No letters match this view.' : profileRole === 'student' && studentLettersStatus === 'loading' ? 'Loading your letters…' : profileRole === 'student' && studentLettersStatus === 'error' ? studentLettersError : 'No letters to show yet.'} />
              </section>
            </section>}
            {screen === 'registration' && profileRole === 'professor' && <RegistrationWorkspace role={profileRole} />}
            {screen === 'submit' && profileRole === 'student' && <section className="screen active"><div className="page-heading"><div><div className="eyebrow">Student services · New request</div><h1>Submit an excuse letter</h1><p className="subtitle">Choose an enrolled course, then its Professor, and enter your section.</p></div></div>
              <div className="letter-layout">
                <form className="panel form-panel" onSubmit={handleSubmitLetter}>
                  <div className="form-section"><h2 className="section-title">Student account</h2><p className="form-account">{profile?.full_name || authUser.email}{profile?.student_number ? ` · ${profile.student_number}` : ''}</p><p className="field-hint" id="student-program">Academic program: {profile?.program || 'Not assigned yet'}</p><p className="field-hint">Your signed-in account is used as the owner of this request.</p><div className="field"><label htmlFor="parent-guardian-phone">Parent/guardian phone number *</label><input id="parent-guardian-phone" name="parentGuardianPhone" type="tel" inputMode="tel" autoComplete="tel" maxLength={40} required placeholder="Enter a contact number" disabled={!profile?.program_id || studentSubmitting} /></div></div>
                  <div className="form-section"><h2 className="section-title">Class and absence</h2><div className="form-grid">
                    <div className="field full"><label htmlFor="course-key">Enrolled course *</label><select id="course-key" required value={studentSelectedCourseKey} onChange={(event) => { const key = event.target.value; const offerings = getProfessorOfferingsForStudentCourse(studentCourses, key); const only = offerings.length === 1 ? offerings[0] : null; setStudentSelectedCourseKey(key); setStudentSelectedCourseId(only ? only.offering_id : ''); setStudentSelectedProfessorId(only ? only.professor_id : ''); }} disabled={!profile?.program_id || studentCoursesStatus !== 'ready' || studentCourseChoices.length === 0 || studentSubmitting}><option value="">{studentCoursesStatus === 'loading' ? 'Loading your enrolled courses…' : studentCoursesStatus === 'error' ? 'Courses could not be loaded' : studentCourseChoices.length === 0 ? 'No enrolled courses in your program' : 'Choose an enrolled course'}</option>{studentCourseChoices.map((course) => <option key={course.key} value={course.key}>{course.course_code} · {course.course_name}</option>)}</select></div>
                    <div className="field full"><label htmlFor="recipient-professor-id">Professor *</label><select id="recipient-professor-id" name="courseId" required value={studentSelectedCourseId} onChange={(event) => { const offering = professorOfferingsForSelectedCourse.find((item) => item.offering_id === event.target.value); setStudentSelectedCourseId(offering ? offering.offering_id : ''); setStudentSelectedProfessorId(offering ? offering.professor_id : ''); }} disabled={!profile?.program_id || studentCoursesStatus !== 'ready' || !studentSelectedCourseKey || professorOfferingsForSelectedCourse.length === 0 || studentSubmitting}><option value="">{!studentSelectedCourseKey ? 'Choose a course first' : professorOfferingsForSelectedCourse.length === 0 ? 'No Professor is assigned to this course' : 'Choose the Professor'}</option>{professorOfferingsForSelectedCourse.map((offering) => <option key={offering.offering_id} value={offering.offering_id}>{offering.label}</option>)}</select><input type="hidden" name="professorId" value={studentSelectedProfessorId} /></div>
                    {studentExtraCourses.map((row, index) => {
                      const usedKeys = new Set([studentSelectedCourseKey, ...studentExtraCourses.filter((_, other) => other !== index).map((item) => item.key)].filter(Boolean));
                      const offerings = getProfessorOfferingsForStudentCourse(studentCourses, row.key);
                      const updateRow = (patch) => setStudentExtraCourses((current) => current.map((item, other) => (other === index ? { ...item, ...patch } : item)));
                      return (
                        <div className="field full extra-course-row" key={`extra-${index}`}>
                          <label htmlFor={`extra-course-key-${index}`}>Additional course {index + 2}</label>
                          <select id={`extra-course-key-${index}`} value={row.key} disabled={studentSubmitting} onChange={(event) => { const key = event.target.value; const options = getProfessorOfferingsForStudentCourse(studentCourses, key); const only = options.length === 1 ? options[0] : null; updateRow({ key, offeringId: only ? only.offering_id : '', professorId: only ? only.professor_id : '' }); }}>
                            <option value="">Choose an enrolled course</option>
                            {studentCourseChoices.filter((course) => course.key === row.key || !usedKeys.has(course.key)).map((course) => <option key={course.key} value={course.key}>{course.course_code} · {course.course_name}</option>)}
                          </select>
                          <label htmlFor={`extra-professor-${index}`}>Professor for this course</label>
                          <select id={`extra-professor-${index}`} value={row.offeringId} disabled={studentSubmitting || !row.key || offerings.length === 0} onChange={(event) => { const offering = offerings.find((item) => item.offering_id === event.target.value); updateRow({ offeringId: offering ? offering.offering_id : '', professorId: offering ? offering.professor_id : '' }); }}>
                            <option value="">{!row.key ? 'Choose a course first' : 'Choose the Professor'}</option>
                            {offerings.map((offering) => <option key={offering.offering_id} value={offering.offering_id}>{offering.label}</option>)}
                          </select>
                          <button className="secondary" type="button" disabled={studentSubmitting} onClick={() => setStudentExtraCourses((current) => current.filter((_, other) => other !== index))}>Remove this course</button>
                        </div>
                      );
                    })}
                    {studentSelectedCourseKey && studentExtraCourses.length + 1 < Math.min(maximumSubmissionCourses, studentCourseChoices.length) && (
                      <div className="field full"><button className="secondary" type="button" disabled={studentSubmitting} onClick={() => setStudentExtraCourses((current) => [...current, { key: '', offeringId: '', professorId: '' }])}>+ Add another course</button><p className="field-hint">Absent from several classes for the same reason? Add each course here. One letter is created per course, the Dean reviews them together, and each Professor decides for their own course.</p></div>
                    )}
                    <div className="field full"><label htmlFor="student-section">Your section *</label><input id="student-section" name="studentSection" type="text" required maxLength={40} placeholder="For example, IT 1A" disabled={!profile?.program_id || studentSubmitting} /></div>
                    {studentCoursesStatus === 'error' && <div className="field full"><p className="student-data-error" role="alert">{studentCoursesError}</p><button className="secondary" type="button" onClick={() => setStudentRefreshVersion((version) => version + 1)}>Retry course loading</button></div>}
                    {studentCoursesStatus === 'ready' && studentCourseChoices.length === 0 && <p className="field-hint full">You are not enrolled in any course of your academic program yet. Ask your Professor to enroll you.</p>}
                    <div className="field"><label htmlFor="absence-start">Absence from *</label><input id="absence-start" name="absenceStart" type="date" required disabled={!profile?.program_id || studentSubmitting} /></div>
                    <div className="field"><label htmlFor="absence-end">Absence to *</label><input id="absence-end" name="absenceEnd" type="date" required disabled={!profile?.program_id || studentSubmitting} /></div>
                    <div className="field full"><label htmlFor="reason">Reason for absence *</label><textarea id="reason" name="reason" required maxLength={4000} placeholder="Briefly explain the reason for your absence" disabled={!profile?.program_id || studentSubmitting} /></div>
                  </div></div>
                  <div className="form-section student-submission-evidence">
                    <h2 className="section-title">Evidence (optional)</h2>
                    <p className="field-hint">Attach PDF, JPG/JPEG, or PNG files. Maximum 8 MiB per file.</p>
                    <label className="upload" htmlFor="student-submission-evidence">
                      Select evidence files
                      <input id="student-submission-evidence" type="file" accept="application/pdf,image/jpeg,image/png,.pdf,.jpg,.jpeg,.png" multiple disabled={!profile?.program_id || studentSubmitting} onChange={selectSubmissionEvidence} />
                    </label>
                    {studentSubmissionFiles.length > 0 && <ul className="submission-evidence-list">{studentSubmissionFiles.map((file, index) => (
                      <li key={`${file.name}-${file.size}-${file.lastModified}-${index}`}>
                        <span><strong>{file.name}</strong><small>{(file.size / 1024 / 1024).toFixed(2)} MiB</small></span>
                        <button className="review-link" type="button" aria-label={`Remove ${file.name}`} disabled={!profile?.program_id || studentSubmitting} onClick={() => removeSubmissionEvidence(index)}>Remove</button>
                      </li>
                    ))}</ul>}
                    {studentSubmissionFileError && <p className="student-data-error" role="alert">{studentSubmissionFileError}</p>}
                    {studentSubmitProgress && <p className="field-hint" role="status" aria-live="polite">{studentSubmitProgress}</p>}
                  </div>
                  {studentSubmitError && <p className="student-data-error" role="alert">{studentSubmitError}</p>}
                  <div className="form-actions"><button type="button" className="secondary" onClick={() => navigate('dashboard')} disabled={studentSubmitting}>Cancel</button><button className="primary" type="submit" disabled={!profile?.program_id || studentSubmitting || Boolean(studentSubmissionFileError) || studentCoursesStatus !== 'ready' || studentCourseChoices.length === 0}>{studentSubmitting ? 'Submitting…' : 'Submit excuse letter'}</button></div>
                </form>
                <aside className="panel side-note"><h3>What happens next</h3>                <p>Your request is saved with a pending status. You can check its current status and any later updates from your letter list.</p><div className="steps"><div className="step"><div className="step-number">1</div><div><strong>Submit your request</strong>Your account, selected Professor, enrolled course, your section, absence dates, and reason are recorded.</div></div><div className="step"><div className="step-number">2</div><div><strong>Await the daily reminder</strong>The Dean receives one daily email summary of pending letters assigned to their programs.</div></div><div className="step"><div className="step-number">3</div><div><strong>Check your records</strong>Open the letter to review its status history.</div></div></div></aside>
              </div>
            </section>}
          </div>
        </main>
      </div>
      <div className={`modal-backdrop${modalOpen ? ' open' : ''}`} role="dialog" aria-modal="true" aria-labelledby="modal-title" onClick={(event) => { if (event.target === event.currentTarget) closeLetter(); }}>
        {modalOpen && <div className="modal">
          {studentDetailOpen ? (
            <>
              <div className="modal-head"><div><h2 id="modal-title">Excuse letter</h2><p>{activeLetter ? `${activeLetter.id} · Submitted ${formatDate(activeLetter.submitted)}` : 'Student record'}</p></div><button className="close" onClick={closeLetter} aria-label="Close" type="button">×</button></div>
              <div className="modal-content">
                {studentDetailStatus === 'loading' && <p className="student-detail-message" role="status">Loading letter details…</p>}
                {studentDetailStatus === 'error' && <p className="student-data-error" role="alert">{studentDetailError}</p>}
                {activeLetter && <div className="detail-grid">
                  <div><div className="detail-label">Status</div><div className="detail-value"><Status value={activeLetter.status} /></div></div>
                  <Detail label="Course" value={activeLetter.course} />
                  <Detail label="Professor" value={activeLetter.professor} />
                  <Detail label="Your section" value={activeLetter.studentSection} />
                  <Detail label="Parent/guardian phone" value={activeLetter.parentContact} />
                  <Detail label="Absence dates" value={dateRange(activeLetter)} />
                  <Detail label="Submitted" value={formatDateTime(activeLetter.submitted)} />
                  <div className="detail-full"><div className="detail-label">Reason</div><div className="detail-value">{activeLetter.reason}</div></div>
                </div>}
                {activeLetter?.comment && <div className="comment-box"><strong>Dean’s comment</strong><br />{activeLetter.comment}</div>}
                {activeLetter && <section className="status-history"><h3>Status history</h3>{studentDetail.statusEvents.length
                  ? <ol>{studentDetail.statusEvents.map((event) => <li key={event.id}><strong>{event.old_status} → {event.new_status}</strong><time>{formatDateTime(event.created_at)}</time>{event.comment && <p>{event.comment}</p>}</li>)}</ol>
                  : <p>No status changes have been recorded yet. A history entry is created when the status changes.</p>}</section>}
                {activeLetter && <div className="qr-center"><QRCode letterId={activeLetter.id} /></div>}
                {activeLetter && <section className="student-evidence">
                  <div className="student-evidence-heading"><h3>Evidence</h3>{studentEvidenceStatus !== 'idle' && <button className="secondary" type="button" disabled={studentEvidenceStatus === 'loading'} onClick={refreshStudentEvidence}>Refresh</button>}</div>
                  {studentEvidenceStatus === 'loading' && <p className="student-detail-message" role="status">Loading evidence…</p>}
                  {studentEvidenceStatus === 'error' && <p className="student-data-error" role="alert">{studentEvidenceError}</p>}
                  {studentEvidenceStatus === 'ready' && studentEvidence.length === 0 && <p className="field-hint">No evidence has been uploaded for this letter.</p>}
                  {studentEvidence.length > 0 && <ul className="student-evidence-list">{studentEvidence.map((item) => (
                    <EvidenceItem key={item.id} item={item} getSignedUrl={getStudentEvidenceSignedUrl} describeError={studentDataFailureMessage} uploadedLabel={formatDateTime(item.uploaded_at)} />
                  ))}</ul>}
                  {studentEvidenceStatus === 'ready' && studentDetail.status === 'pending' && <form className="student-evidence-upload" onSubmit={submitStudentEvidence}>
                    <label htmlFor="student-evidence-file">Add a file (PDF, JPG, or PNG; up to 8 MB)</label>
                    <input id="student-evidence-file" type="file" accept="application/pdf,image/jpeg,image/png,.pdf,.jpg,.jpeg,.png" disabled={studentEvidenceUploading} onChange={selectStudentEvidence} />
                    {studentEvidenceFile && <p className="field-hint">Selected: {studentEvidenceFile.name} · {(studentEvidenceFile.size / 1024 / 1024).toFixed(2)} MB</p>}
                    {studentEvidenceFileError && <p className="student-data-error" role="alert">{studentEvidenceFileError}</p>}
                    {studentEvidenceSuccess && <p className="student-evidence-success" role="status">{studentEvidenceSuccess}</p>}
                    <button className="primary" type="submit" disabled={!studentEvidenceFile || studentEvidenceUploading || Boolean(studentEvidenceFileError)}>{studentEvidenceUploading ? 'Uploading…' : 'Upload evidence'}</button>
                  </form>}
                  {activeLetter.status !== 'pending' && <p className="field-hint">Evidence uploads are available only while the letter is pending. Deletion is not available.</p>}
                </section>}
              </div>
              <div className="modal-actions"><button className="secondary" onClick={closeLetter} type="button">Close</button><span className="modal-hint">Status changes are not available in this phase.</span></div>
            </>
          ) : deanDetailOpen ? (
            <>
              <div className="modal-head"><div><h2 id="modal-title">{deanDetail?.student?.full_name || 'Excuse letter review'}</h2><p>{deanDetail ? `${deanDetail.id} · Submitted ${formatDate(deanDetail.submitted_at)}` : 'Loading submission details'}</p></div><button className="close" onClick={closeLetter} aria-label="Close" type="button">×</button></div>
              <div className="modal-content">
                {deanDetailStatus === 'loading' && <p className="student-detail-message" role="status">Loading letter details…</p>}
                {deanDetailError && <p className="student-data-error" role="alert">{deanDetailError}</p>}
                {deanDetail && <div className="detail-grid">
                  <Detail label="Student" value={deanDetail.student?.full_name} />
                  <Detail label="Student number" value={deanDetail.student?.student_number} />
                  <Detail label="Program" value={deanDetail.student?.program} />
                  <Detail label="Parent/guardian phone" value={activeLetter?.parentContact} />
                  <Detail label="Course" value={activeLetter?.course} />
                  <Detail label="Student section" value={activeLetter?.studentSection} />
                  <Detail label="Professor" value={activeLetter?.professor} />
                  <div><div className="detail-label">Status</div><div className="detail-value"><Status value={activeLetter.status} /></div></div>
                  <Detail label="Absence dates" value={dateRange(activeLetter)} />
                  <Detail label="Submitted" value={formatDateTime(deanDetail.submitted_at)} />
                  <div className="detail-full"><div className="detail-label">Reason</div><div className="detail-value">{deanDetail.reason}</div></div>
                </div>}
                {deanDetail && <section className="student-evidence">
                  <div className="student-evidence-heading"><h3>Evidence</h3></div>
                  {deanDetail.evidence.length === 0 && <p className="field-hint">No evidence has been uploaded for this letter.</p>}
                  {deanDetail.evidence.length > 0 && <ul className="student-evidence-list">{deanDetail.evidence.map((item) => (
                    <EvidenceItem key={item.id} item={item} getSignedUrl={getDeanEvidenceSignedUrl} describeError={reviewDataFailureMessage} uploadedLabel={formatDateTime(item.uploaded_at)} />
                  ))}</ul>}
                </section>}
                {deanDetail && <section className="status-history"><h3>Status history</h3>{deanDetail.statusEvents.length
                  ? <ol>{deanDetail.statusEvents.map((event) => <li key={event.id}><strong>{event.old_status} → {event.new_status}</strong><time>{formatDateTime(event.created_at)}</time>{event.comment && <p>{event.comment}</p>}</li>)}</ol>
                  : <p>No status changes have been recorded yet.</p>}</section>}
                {deanDetail && <div className="qr-center"><QRCode letterId={deanDetail.id} /></div>}
                {deanDecisionError && <p className="student-data-error" role="alert">{deanDecisionError}</p>}
                {deanDecisionSuccess && <p className="student-evidence-success" role="status">{deanDecisionSuccess}</p>}
                {deanDetail && deanNotificationStates[deanDetail.id] && (
                  <p
                    className={deanNotificationStates[deanDetail.id].status === 'failed' ? 'student-data-error' : 'student-evidence-success'}
                    role={deanNotificationStates[deanDetail.id].status === 'failed' ? 'alert' : 'status'}
                  >
                    {deanNotificationStates[deanDetail.id].message}
                  </p>
                )}
              </div>
              {deanDetail?.submission_id && deanDetailStatus === 'ready' && (() => {
                const courses = deanLetters.filter((letter) => letter.submission_id === deanDetail.submission_id);
                return (
                  <p className="field-hint submission-note" role="note">
                    Multi-course submission ({courses.length} courses: {courses.map((letter) => letter.course?.course_code || 'Course').join(', ')}).
                    {deanDetail.status === 'pending' ? ' Your decision applies to every course of it that is still pending; after approval each course goes to its own Professor.' : ''}
                  </p>
                );
              })()}
              {deanDetail?.status === 'pending' && deanDetailStatus === 'ready'
                ? <div className="modal-actions dean-decision-actions">
                    <div className="comment-field"><label htmlFor="dean-decision-comment">Optional decision comment</label><textarea id="dean-decision-comment" placeholder="Add a note for the student" value={decisionComment} onChange={(event) => setDecisionComment(event.target.value)} disabled={deanDecisionBusy} /></div>
                    <div className="action-right"><button className="danger" onClick={() => decideDeanLetter('disapproved')} type="button" disabled={deanDecisionBusy}>{deanDecisionBusy ? 'Saving…' : 'Disapprove'}</button><button className="approve" onClick={() => decideDeanLetter('approved')} type="button" disabled={deanDecisionBusy}>{deanDecisionBusy ? 'Saving…' : 'Approve'}</button></div>
                  </div>
                : <div className="modal-actions"><button className="secondary" onClick={closeLetter} type="button">Close</button><span className="modal-hint">{deanDetail?.status === 'pending' ? 'Decision unavailable until details finish loading.' : 'This letter is no longer pending review.'}</span>{deanDetail && ['failed', 'not_sent', 'in_progress'].includes(deanNotificationStates[deanDetail.id]?.status) && <button className="secondary" onClick={retryDeanStudentNotification} type="button">{deanNotificationStates[deanDetail.id].status === 'not_sent' ? 'Send student email' : deanNotificationStates[deanDetail.id].status === 'in_progress' ? 'Check student email' : 'Retry student email'}</button>}</div>}
            </>
          ) : professorDetailOpen ? (
            <>
              <div className="modal-head"><div><h2 id="modal-title">Excuse letter for review</h2><p>{professorDetail ? `${professorDetail.id} · Submitted ${formatDate(professorDetail.submitted_at)}` : 'Loading letter details'}</p></div><button className="close" onClick={closeLetter} aria-label="Close" type="button">×</button></div>
              <div className="modal-content">
                {professorDetailStatus === 'loading' && <p className="student-detail-message" role="status">Loading letter details…</p>}
                {professorDetailStatus === 'error' && <p className="student-data-error" role="alert">{professorDetailError}</p>}
                {professorDetail && <>
                  <div className="detail-grid">
                    {professorStudentIdentityStatus === 'loading' && <p className="student-detail-message detail-full" role="status">Loading authorized student identity…</p>}
                    {professorStudentIdentityStatus === 'ready' && professorStudentIdentity && <>
                      <Detail label="Student name" value={professorStudentIdentity.full_name} />
                      <Detail label="Student number" value={professorStudentIdentity.student_number} />
                    </>}
                    {professorStudentIdentityStatus === 'ready' && !professorStudentIdentity && <p className="field-hint detail-full">Student identity is unavailable for this letter.</p>}
                    {professorStudentIdentityStatus === 'error' && <div className="detail-full">
                      <p className="student-data-error" role="alert">Student identity could not be loaded: {professorStudentIdentityError}</p>
                      <button className="secondary" type="button" onClick={retryProfessorStudentIdentity}>Retry identity lookup</button>
                    </div>}
                    <Detail label="Parent/guardian phone" value={activeLetter?.parentContact} />
                    <Detail label="Course" value={activeLetter?.course} />
                    <Detail label="Student section" value={activeLetter?.studentSection} />
                    <div><div className="detail-label">Status</div><div className="detail-value"><Status value={activeLetter?.status || letterStatusLabel(professorDetail.status)} /></div></div>
                    <Detail label="Absence dates" value={dateRange(activeLetter)} />
                    <Detail label="Dean approval date" value={formatDateTime(professorDetail.decided_at)} />
                    {professorDetail.professor_decided_at && <Detail label="Your decision date" value={formatDateTime(professorDetail.professor_decided_at)} />}
                    <div className="detail-full"><div className="detail-label">Reason for absence</div><div className="detail-value">{professorDetail.reason}</div></div>
                  </div>
                  <section className="student-evidence">
                    <div className="student-evidence-heading"><h3>Supporting evidence</h3><button className="secondary" type="button" onClick={refreshProfessorEvidence} disabled={professorEvidenceStatus === 'loading'}>Refresh</button></div>
                    {professorEvidenceStatus === 'loading' && <p className="student-detail-message" role="status">Loading authorized evidence…</p>}
                    {professorEvidenceStatus === 'error' && <><p className="student-data-error" role="alert">Evidence could not be loaded: {professorEvidenceError}</p><button className="secondary" type="button" onClick={refreshProfessorEvidence}>Retry evidence access</button></>}
                    {professorEvidenceStatus === 'ready' && professorEvidence.length === 0 && <p className="field-hint">No evidence has been uploaded for this letter.</p>}
                    {professorEvidenceStatus === 'ready' && professorEvidence.length > 0 && <ul className="student-evidence-list">{professorEvidence.map((item) => (
                      <EvidenceItem key={item.id} item={item} getSignedUrl={getProfessorEvidenceSignedUrl} describeError={professorDataFailureMessage} uploadedLabel={formatDateTime(item.uploaded_at)} />
                    ))}</ul>}
                  </section>
                </>}
              </div>
              {professorDecisionError && <p className="student-data-error" role="alert">{professorDecisionError}</p>}
              {professorDecisionSuccess && <p className="student-evidence-success" role="status">{professorDecisionSuccess}</p>}
              {professorDetail && professorNotificationStates[professorDetail.id] && (
                <p
                  className={professorNotificationStates[professorDetail.id].status === 'failed' ? 'student-data-error' : 'student-evidence-success'}
                  role={professorNotificationStates[professorDetail.id].status === 'failed' ? 'alert' : 'status'}
                >
                  {professorNotificationStates[professorDetail.id].message}
                </p>
              )}
              {professorDetail?.status === 'dean_approved' && professorDetailStatus === 'ready'
                ? <div className="modal-actions dean-decision-actions">
                    <div className="comment-field"><label htmlFor="professor-decision-comment">Optional decision comment</label><textarea id="professor-decision-comment" placeholder="Add a note for the student" value={decisionComment} onChange={(event) => setDecisionComment(event.target.value)} disabled={professorDecisionBusy} maxLength={2000} /></div>
                    <div className="action-right"><button className="danger" onClick={() => decideProfessorLetter('disapproved')} type="button" disabled={professorDecisionBusy}>{professorDecisionBusy ? 'Saving…' : 'Disapprove'}</button><button className="approve" onClick={() => decideProfessorLetter('approved')} type="button" disabled={professorDecisionBusy}>{professorDecisionBusy ? 'Saving…' : 'Approve'}</button></div>
                  </div>
                : <div className="modal-actions"><button className="secondary" onClick={closeLetter} type="button">Close</button><span className="modal-hint">{professorDetail && isFinalLetterStatus(professorDetail.status) ? 'Your final decision is recorded and cannot be changed.' : 'Decision unavailable until details finish loading.'}</span>{professorDetail && professorDetail.professor_decided_at && (professorDeliveries.find((delivery) => delivery.letter_id === professorDetail.id)?.can_retry || ['failed', 'in_progress'].includes(professorNotificationStates[professorDetail.id]?.status)) && professorNotificationStates[professorDetail.id]?.status !== 'sending' && <button className="secondary" onClick={() => retryProfessorStudentNotification(professorDetail.id)} type="button">{professorNotificationStates[professorDetail.id]?.status === 'in_progress' ? 'Check student email' : 'Retry student email'}</button>}</div>}
            </>
          ) : activeLetter && (
            <>
              <div className="modal-head"><div><h2 id="modal-title">{activeLetter.studentName}</h2><p>{activeLetter.id} · Submitted {formatDate(activeLetter.submitted)}</p></div><button className="close" onClick={closeLetter} aria-label="Close" type="button">×</button></div>
              <div className="modal-content"><div className="detail-grid">
                <Detail label="Student number" value={activeLetter.studentNumber} /><Detail label="Program / year" value={activeLetter.program} /><Detail label="School email" value={activeLetter.email} /><Detail label="Parent / guardian" value={activeLetter.parentContact || 'Not provided'} />
                <div><div className="detail-label">Status</div><div className="detail-value"><Status value={activeLetter.status} /></div></div><Detail label="Course" value={activeLetter.course} /><Detail label="Assigned professor" value={activeLetter.professor} /><Detail label="Absence dates" value={dateRange(activeLetter)} />
                <div><div className="detail-label">Evidence</div><div className="detail-value"><div className="review-evidence">{(activeLetter.evidence || []).length ? activeLetter.evidence.map((item, index) => { const evidence = typeof item === 'string' ? { name: item } : item; return <Evidence key={`${evidence.name}-${index}`} item={evidence} />; }) : <span>No evidence attached</span>}</div></div></div>
                <div className="detail-full"><div className="detail-label">Reason</div><div className="detail-value">{activeLetter.reason}</div></div>
              </div>
              {activeLetter.comment && <div className="comment-box"><strong>Dean’s comment</strong><br />{activeLetter.comment}</div>}
              {activeLetter.professorComment && <div className="comment-box"><strong>Professor’s comment</strong><br />{activeLetter.professorComment}</div>}
              {activeLetter.submissionId && <p className="field-hint submission-note">Part of a multi-course submission: {studentLetters.filter((letter) => letter.submission_id === activeLetter.submissionId).map((letter) => letter.course_offerings ? letter.course_offerings.course_code : 'Course').join(', ')}. Each course is decided separately by its Professor.</p>}

              </div>
              <div className="modal-actions"><button className="secondary" onClick={closeLetter} type="button">Close</button><span className="modal-hint">{activeLetter.status === 'Awaiting Professor' ? 'Approved by the Dean; awaiting the assigned Professor’s final decision' : activeLetter.status === 'Approved' ? 'Approved by the Dean and the assigned Professor' : activeLetter.status === 'Pending' ? 'Awaiting Dean review' : 'See the comment above for next steps'}</span></div>
            </>
          )}
        </div>}
      </div>
      <div className={`toast${toast ? ' show' : ''}`} role="status">{toast}</div>
    </>
  );
}

function Detail({ label, value }) {
  return <div><div className="detail-label">{label}</div><div className="detail-value">{value || '—'}</div></div>;
}

function Evidence({ item }) {
  if (item.dataUrl) {
    return <a href={item.dataUrl} target="_blank" rel="noopener noreferrer" aria-label={`Open image evidence ${item.name}`}><img src={item.dataUrl} alt={`Evidence: ${item.name}`} /><span>{item.name}</span></a>;
  }
  return <span>{item.name}</span>;
}

function Activity({ items, notifications, profileRole, email, displayName, loading = false, error = '' }) {
  if (profileRole === 'student' && loading) return <div className="empty-state" role="status">Loading your activity…</div>;
  if (profileRole === 'student' && error) return <div className="empty-state student-data-error" role="alert">{error}</div>;
  if (profileRole === 'professor' || profileRole === 'dean') {
    const list = profileRole === 'professor'
      ? notifications.filter((item) => item.email === email || item.user === displayName).slice(0, 4)
      : notifications.slice(0, 3);
    return list.length ? <div className="notification-list">{list.map((item) => <div className="notification-item" key={item.id}><strong>{item.message}</strong><small>{profileRole === 'dean' ? item.user : item.email || 'Email not set'} · {formatDate(item.createdAt)}</small></div>)}</div> : <div className="empty-state">No notifications yet.</div>;
  }
  const recent = [...items].sort((a, b) => (b.submitted || '').localeCompare(a.submitted || '')).slice(0, 3);
  return recent.length ? <div className="activity">{recent.map((letter) => <div className="activity-item" key={letter.id}><div className="activity-dot">{letter.status === 'Approved' ? '✓' : letter.status === 'Pending' ? '…' : '!'}</div><div><div className="activity-text"><strong>{letter.id}</strong> · {letter.studentName}<br />{letter.status}{letter.comment ? `: ${letter.comment}` : ''}</div><div className="activity-time">Submitted {formatDate(letter.submitted)}</div></div></div>)}</div> : <div className="empty-state">No recent activity.</div>;
}

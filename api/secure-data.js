import { randomUUID } from 'node:crypto';
import {
  ApiError,
  authenticateRequest,
  decryptLetter,
  decryptLetterEvents,
  decryptLetterEventRows,
  decryptProfile,
  decryptText,
  encryptText,
  getAuthorizedLetter,
  getProfile,
  getEncryptionMode,
  professorMayViewLetter,
  professorQueueStatuses,
  requireRole,
  respondWithError,
  sendJson,
} from './_lib/secure-data.js';
import { createStudentNumberIndex } from './_lib/student-number-index.js';

const pageSize = 500;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const courseFields = 'id, course_code, course_name, section';
const profileFields = 'id, role, program_id, full_name, full_name_envelope, student_number, student_number_envelope, program, program_envelope';
const evidenceFields = 'id, letter_id, storage_path, original_filename, original_filename_envelope, mime_type, size_bytes, uploaded_at';
const deanResourceUnavailableMessage = 'Dean resource is not available.';
const evidenceSignedUrlLifetimeSeconds = 60;

function decryptProfessorName(profile) {
  if (!profile) return null;
  return {
    id: profile.id,
    full_name: decryptText(
      profile.full_name_envelope,
      profile.full_name,
      'profiles',
      profile.id,
      'full_name',
    ),
  };
}

// Only courses the Student is enrolled in AND that belong to the Student's own academic
// program. The letter-creation RPC enforces the same rule in the database.
export async function getStudentCourseOptions(supabase, studentId, programId) {
  if (!programId) return [];
  const { data: enrollments, error: enrollmentError } = await supabase
    .from('course_enrollments')
    .select('course_id, course_offerings (id, course_code, course_name, section, professor_id, program_id)')
    .eq('student_id', studentId)
    .order('course_id');
  if (enrollmentError) throw enrollmentError;

  const courses = (enrollments || [])
    .map((enrollment) => enrollment.course_offerings)
    .filter((course) => course?.id && course.professor_id && course.program_id === programId);
  const professorIds = [...new Set(courses.map((course) => course.professor_id))];
  if (!professorIds.length) return [];

  const { data: professors, error: professorError } = await supabase
    .from('profiles')
    .select('id, role, full_name, full_name_envelope')
    .in('id', professorIds);
  if (professorError) throw professorError;
  const professorById = new Map();
  for (const professor of professors || []) {
    if (professor.role !== 'professor') continue;
    const decryptedProfessor = decryptProfessorName(professor);
    if (!decryptedProfessor.full_name?.trim()) {
      throw new ApiError(503, 'An assigned Professor profile name could not be verified.');
    }
    professorById.set(professor.id, decryptedProfessor);
  }
  if (professorById.size !== professorIds.length) {
    throw new ApiError(503, 'An enrolled course has an invalid Professor assignment.');
  }

  return courses
    .filter((course) => professorById.has(course.professor_id))
    .map((course) => ({
      ...course,
      professor_name: professorById.get(course.professor_id).full_name,
    }));
}

function decryptContact(contact, letterId) {
  if (!contact) return null;
  return {
    parent_guardian_phone: decryptText(
      contact.parent_guardian_phone_envelope,
      contact.parent_guardian_phone,
      'excuse_letter_contacts',
      letterId,
      'parent_guardian_phone',
    ),
  };
}

function decryptEvidence(evidence) {
  return {
    id: evidence.id,
    original_filename: decryptText(
      evidence.original_filename_envelope,
      evidence.original_filename,
      'excuse_evidence',
      evidence.id,
      'original_filename',
    ),
    mime_type: evidence.mime_type,
    size_bytes: evidence.size_bytes,
    uploaded_at: evidence.uploaded_at,
  };
}

function decryptDeanRelations(letter) {
  if (letter.student) {
    const student = letter.student;
    letter.student = {
      full_name: decryptText(
        student.full_name_envelope,
        student.full_name,
        'profiles',
        student.id,
        'full_name',
      ),
      student_number: decryptText(
        student.student_number_envelope,
        student.student_number,
        'profiles',
        student.id,
        'student_number',
      ),
      program: decryptText(
        student.program_envelope,
        student.program,
        'profiles',
        student.id,
        'program',
      ),
    };
  }
  if (letter.course?.professor) {
    const professor = letter.course.professor;
    letter.course.professor = {
      full_name: decryptText(
        professor.full_name_envelope,
        professor.full_name,
        'profiles',
        professor.id,
        'full_name',
      ),
    };
  }
  letter.recipient_professor_name = letter.course?.professor?.full_name || null;
  letter.contact = decryptContact(letter.contact, letter.id);
  return letter;
}

function decryptDeanLetter(letter) {
  const result = decryptDeanRelations(decryptLetter(letter, true));
  if (Array.isArray(letter.statusEvents)) {
    result.statusEvents = decryptLetterEventRows(letter.statusEvents);
  }
  if (Array.isArray(letter.evidence)) {
    result.evidence = letter.evidence.map(decryptEvidence);
  }
  return result;
}

function throwDeanReadError(error) {
  if (error?.code === 'P0001'
      && error.message === deanResourceUnavailableMessage) {
    throw new ApiError(404, 'The letter was not found or is not accessible.');
  }
  throw error;
}

async function callDeanReadRpc(supabase, functionName, args) {
  const { data, error } = await supabase.rpc(functionName, args);
  if (error) throwDeanReadError(error);
  return data || [];
}

function isIsoDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
}

async function selectLetters(supabase, selection, filter, orderColumn) {
  const rows = [];
  for (let from = 0; ; from += pageSize) {
    let query = supabase.from('excuse_letters').select(selection);
    query = filter(query);
    const { data, error } = await query
      .order(orderColumn, { ascending: false })
      .order('id', { ascending: true })
      .range(from, from + pageSize - 1);
    if (error) throw error;
    rows.push(...data);
    if (data.length < pageSize) return rows;
  }
}

async function getStudentLetters(supabase, userId, letterId) {
  const selection = `
    id, student_id, course_id,
    student_section, recipient_professor_id,
    absence_start, absence_start_envelope,
    absence_end, absence_end_envelope,
    reason, reason_envelope,
    status, dean_comment, dean_comment_envelope,
    professor_comment_envelope, professor_decided_at,
    submitted_at, decided_at, decided_by, created_at, submission_id,
    course_offerings (id, course_code, course_name, section),
    recipient_professor:profiles!excuse_letters_recipient_professor_id_fkey (
      id, role, full_name, full_name_envelope
    ),
    contact:excuse_letter_contacts!excuse_letter_contacts_letter_id_fkey (
      parent_guardian_phone, parent_guardian_phone_envelope
    )
  `;

  if (letterId) {
    const { data: letter, error } = await supabase
      .from('excuse_letters')
      .select(selection)
      .eq('id', letterId)
      .eq('student_id', userId)
      .maybeSingle();
    if (error) throw error;
    if (!letter) throw new ApiError(404, 'The letter was not found or is not accessible.');
    const result = decryptLetter(letter, true);
    result.contact = decryptContact(letter.contact, letter.id);
    result.recipient_professor_name = decryptProfessorName(letter.recipient_professor)?.full_name || null;
    delete result.recipient_professor;
    result.statusEvents = await decryptLetterEvents(supabase, letter.id);
    return result;
  }

  const letters = await selectLetters(
    supabase,
    selection,
    (query) => query.eq('student_id', userId),
    'created_at',
  );
  return letters.map((letter) => {
    const result = decryptLetter(letter, true);
    result.contact = decryptContact(letter.contact, letter.id);
    result.recipient_professor_name = decryptProfessorName(letter.recipient_professor)?.full_name || null;
    delete result.recipient_professor;
    return result;
  });
}

async function attachDeanRecipients(supabase, letters) {
  if (!letters.length) return letters;
  const { data: letterRows, error: letterError } = await supabase
    .from('excuse_letters')
    .select('id, student_section, recipient_professor_id, professor_decided_at, professor_decided_by, submission_id')
    .in('id', letters.map((letter) => letter.id));
  if (letterError) throw letterError;
  const letterById = new Map((letterRows || []).map((letter) => [letter.id, letter]));
  const professorIds = [...new Set((letterRows || [])
    .map((letter) => letter.recipient_professor_id)
    .filter(Boolean))];
  const professorById = new Map();
  if (professorIds.length) {
    const { data: professors, error: professorError } = await supabase
      .from('profiles')
      .select('id, role, full_name, full_name_envelope')
      .in('id', professorIds);
    if (professorError) throw professorError;
    for (const professor of professors || []) {
      if (professor.role === 'professor') {
        professorById.set(professor.id, professor);
      }
    }
  }

  return letters.map((letter) => {
    const recipient = letterById.get(letter.id);
    letter.student_section = recipient?.student_section || null;
    letter.submission_id = recipient?.submission_id || null;
    // Tells the Dean whether the final decision (and student email) belongs to a Professor.
    letter.professor_decided_at = recipient?.professor_decided_at || null;
    letter.final_reviewer = recipient?.professor_decided_by ? 'professor' : 'dean';
    if (letter.course) {
      letter.course.professor = professorById.get(recipient?.recipient_professor_id) || null;
    }
    return letter;
  });
}

export async function getDeanLetters(supabase, deanId, letterId) {
  if (letterId) {
    const [letter] = await callDeanReadRpc(supabase, 'get_dean_letters_encrypted', {
      p_dean_id: deanId,
      p_letter_id: letterId,
      p_limit: 1,
      p_offset: 0,
    });
    if (!letter) {
      throw new ApiError(404, 'The letter was not found or is not accessible.');
    }
    const [withRecipient] = await attachDeanRecipients(supabase, [letter]);
    return decryptDeanLetter(withRecipient);
  }

  const letters = [];
  for (let offset = 0; ; offset += pageSize) {
    const page = await callDeanReadRpc(supabase, 'get_dean_letters_encrypted', {
      p_dean_id: deanId,
      p_letter_id: null,
      p_limit: pageSize,
      p_offset: offset,
    });
    const withRecipients = await attachDeanRecipients(supabase, page);
    letters.push(...withRecipients.map(decryptDeanLetter));
    if (page.length < pageSize) return letters;
  }
}

export async function getDeanEvidence(supabase, deanId, letterId) {
  const evidence = await callDeanReadRpc(supabase, 'get_dean_evidence_encrypted', {
    p_dean_id: deanId,
    p_letter_id: letterId,
  });
  return evidence.map(decryptEvidence);
}

async function getDeanEvidenceSignedUrl(supabase, userSupabase, deanId, evidenceId) {
  const storagePath = await callDeanReadRpc(supabase, 'get_dean_evidence_storage_path', {
    p_dean_id: deanId,
    p_evidence_id: evidenceId,
  });
  if (typeof storagePath !== 'string' || !storagePath) {
    throw new ApiError(404, 'The evidence was not found or is not accessible.');
  }

  const { data, error } = await userSupabase.storage
    .from('excuse-evidence')
    .createSignedUrl(storagePath, evidenceSignedUrlLifetimeSeconds);
  if (error) throw error;
  if (typeof data?.signedUrl !== 'string' || !data.signedUrl) {
    throw new ApiError(502, 'The evidence link could not be generated.');
  }
  return data.signedUrl;
}

export async function getProfessorLetters(supabase, professorId, letterId) {
  // Letters belong to the Professor recorded as recipient at submission. Course
  // reassignment affects only future letters, so no course-offering lookup is used here.
  if (letterId) {
    const letter = await getAuthorizedLetter(supabase, { id: professorId }, letterId, 'professor');
    const selection = `
      id, course_id, student_id,
      absence_start, absence_start_envelope,
      absence_end, absence_end_envelope,
      reason, reason_envelope,
      status, submitted_at, decided_at, student_section,
      professor_decided_at, professor_comment_envelope,
      course:course_offerings!excuse_letters_course_id_fkey (${courseFields}),
      contact:excuse_letter_contacts!excuse_letter_contacts_letter_id_fkey (
        parent_guardian_phone, parent_guardian_phone_envelope
      )
    `;
    const { data, error } = await supabase
      .from('excuse_letters')
      .select(selection)
      .eq('id', letter.id)
      .single();
    if (error) throw error;
    const result = decryptLetter(data, false, true);
    result.contact = decryptContact(data.contact, letter.id);
    return result;
  }

  const selection = `
    id, course_id, student_id,
    absence_start, absence_start_envelope,
    absence_end, absence_end_envelope,
    reason, reason_envelope,
    status, submitted_at, decided_at, student_section,
    professor_decided_at,
    course:course_offerings!excuse_letters_course_id_fkey (${courseFields})
  `;
  return selectLetters(
    supabase,
    selection,
    (query) => query
      .eq('recipient_professor_id', professorId)
      .in('status', professorQueueStatuses),
    'decided_at',
  ).then((letters) => letters
    .filter(professorMayViewLetter)
    .map((letter) => decryptLetter(letter, false)));
}

// Delivery state of the Student e-mail for final decisions THIS Professor made. A Professor
// who disapproved a letter can no longer open it, so the retry control cannot live in the
// letter detail; it is served from here instead. Deliberately minimal: letter id, decision,
// timestamps and delivery state only - no student identity, reason, evidence or comments.
// Scoped to letters where the caller is both the recorded recipient and the deciding Professor.
export const professorNotificationLimit = 25;

export async function getProfessorNotificationDeliveries(supabase, professorId) {
  const { data: letters, error } = await supabase
    .from('excuse_letters')
    .select('id, status, professor_decided_at')
    .eq('recipient_professor_id', professorId)
    .eq('professor_decided_by', professorId)
    .in('status', ['approved', 'disapproved'])
    .order('professor_decided_at', { ascending: false })
    .order('id', { ascending: true })
    .limit(professorNotificationLimit);
  if (error) throw error;
  if (!letters?.length) return [];

  const { data: notifications, error: notificationError } = await supabase
    .from('student_decision_notifications')
    .select('letter_id, notification_type, status, attempt_count, last_attempt_at, sent_at, error_code')
    .in('letter_id', letters.map((letter) => letter.id));
  if (notificationError) throw notificationError;

  const byLetter = new Map((notifications || []).map((row) => [
    `${row.letter_id}:${row.notification_type}`,
    row,
  ]));
  const now = Date.now();
  return letters.map((letter) => {
    const row = byLetter.get(`${letter.id}:${letter.status}`);
    const lastAttempt = row?.last_attempt_at ? Date.parse(row.last_attempt_at) : null;
    let delivery = 'not_sent';
    if (row?.status === 'sent') delivery = 'sent';
    else if (row?.status === 'failed') delivery = 'failed';
    else if (row?.status === 'sending') {
      // Mirrors the claim RPC: a send older than 15 minutes is considered abandoned.
      delivery = lastAttempt !== null && now - lastAttempt > 15 * 60 * 1000 ? 'failed' : 'sending';
    }
    return {
      letter_id: letter.id,
      decision: letter.status,
      decided_at: letter.professor_decided_at,
      delivery,
      attempt_count: row?.attempt_count ?? 0,
      last_attempt_at: row?.last_attempt_at ?? null,
      // The server (claim RPC) remains the authority on cool-downs and idempotency.
      can_retry: delivery === 'not_sent' || delivery === 'failed',
    };
  });
}

async function getAuthorizedEvidence(supabase, profile, role, letterId) {
  const letter = await getAuthorizedLetter(supabase, profile, letterId, role);
  const { data, error } = await supabase
    .from('excuse_evidence')
    .select(evidenceFields)
    .eq('letter_id', letter.id)
    .order('uploaded_at', { ascending: true });
  if (error) throw error;
  return (data || []).map(decryptEvidence);
}

async function handleRead(req, res, supabase, userSupabase, user, profile) {
  const action = req.query.action;
  const letterId = typeof req.query.letterId === 'string' ? req.query.letterId : null;
  if (letterId && !uuidPattern.test(letterId)) throw new ApiError(400, 'A valid letter ID is required.');

  if (action === 'profile') {
    const encryptionMode = getEncryptionMode();
    const pendingEnvelopes = {};
    let expectedStudentNumberIndex = null;
    const plaintextSnapshot = {
      full_name: profile.full_name,
      student_number: profile.student_number,
      program: profile.program,
    };
    const initiallyDecrypted = decryptProfile(profile);
    for (const field of Object.keys(plaintextSnapshot)) {
      if (plaintextSnapshot[field] !== null
          && plaintextSnapshot[field] !== undefined
          && initiallyDecrypted[field] !== plaintextSnapshot[field]) {
        throw new ApiError(503, 'Stored profile encryption could not be verified.');
      }
    }
    for (const [field, envelopeField] of [
      ['full_name', 'full_name_envelope'],
      ['student_number', 'student_number_envelope'],
      ['program', 'program_envelope'],
    ]) {
      if (encryptionMode === 'legacy' && !profile[envelopeField] && profile[field] !== null) {
        pendingEnvelopes[envelopeField] = encryptText(profile[field], 'profiles', profile.id, field);
      }
    }
    const currentStudentNumber = decryptText(
      pendingEnvelopes.student_number_envelope || profile.student_number_envelope,
      pendingEnvelopes.student_number_envelope ? null : profile.student_number,
      'profiles',
      profile.id,
      'student_number',
    );
    if (currentStudentNumber !== null) {
      expectedStudentNumberIndex = createStudentNumberIndex(currentStudentNumber);
      if (profile.student_number_index
          && profile.student_number_index !== expectedStudentNumberIndex) {
        throw new ApiError(503, 'Student-number uniqueness protection could not be verified.');
      }
    }
    for (const [field, envelopeField] of [
      ['full_name', 'full_name_envelope'],
      ['student_number', 'student_number_envelope'],
      ['program', 'program_envelope'],
    ]) {
      if (!pendingEnvelopes[envelopeField]) continue;
      const { error } = await supabase
        .from('profiles')
        .update({ [envelopeField]: pendingEnvelopes[envelopeField] })
        .eq('id', profile.id)
        .eq(field, plaintextSnapshot[field])
        .is(envelopeField, null);
      if (error) throw error;
    }
    if (expectedStudentNumberIndex && !profile.student_number_index) {
      let indexUpdate = supabase
        .from('profiles')
        .update({ student_number_index: expectedStudentNumberIndex })
        .eq('id', profile.id)
        .is('student_number_index', null);
      indexUpdate = profile.student_number !== null && profile.student_number !== undefined
        ? indexUpdate
          .eq('student_number', profile.student_number)
          .eq(
            'student_number_envelope',
            JSON.stringify(pendingEnvelopes.student_number_envelope || profile.student_number_envelope),
          )
        : indexUpdate.eq(
          'student_number_envelope',
          JSON.stringify(pendingEnvelopes.student_number_envelope || profile.student_number_envelope),
        );
      const { error } = await indexUpdate;
      if (error) throw error;
    }
    const refreshedProfile = await getProfile(supabase, profile.id);
    if (expectedStudentNumberIndex
        && refreshedProfile.student_number_index !== expectedStudentNumberIndex) {
      throw new ApiError(503, 'Student-number uniqueness protection could not be verified.');
    }
    if (expectedStudentNumberIndex
        && createStudentNumberIndex(decryptText(
          refreshedProfile.student_number_envelope,
          refreshedProfile.student_number,
          'profiles',
          profile.id,
          'student_number',
        )) !== refreshedProfile.student_number_index) {
      throw new ApiError(503, 'Student-number uniqueness protection could not be verified.');
    }
    const decryptedProfile = decryptProfile(refreshedProfile);
    for (const field of Object.keys(plaintextSnapshot)) {
      if (plaintextSnapshot[field] !== null
          && decryptedProfile[field] !== plaintextSnapshot[field]) {
        throw new ApiError(503, 'Stored profile encryption could not be verified.');
      }
    }

    const finalProfile = await getProfile(supabase, profile.id);
    return sendJson(res, 200, decryptProfile(finalProfile));
  }
  if (action === 'student-letters') {
    requireRole(profile, 'student');
    return sendJson(res, 200, await getStudentLetters(supabase, user.id, letterId));
  }
  if (action === 'student-course-options') {
    requireRole(profile, 'student');
    return sendJson(res, 200, await getStudentCourseOptions(supabase, user.id, profile.program_id));
  }
  if (action === 'dean-letters') {
    requireRole(profile, 'dean');
    return sendJson(res, 200, await getDeanLetters(supabase, user.id, letterId));
  }
  if (action === 'dean-evidence-url') {
    requireRole(profile, 'dean');
    const evidenceId = req.query.evidenceId;
    if (typeof evidenceId !== 'string' || !uuidPattern.test(evidenceId)) {
      throw new ApiError(400, 'A valid evidence ID is required.');
    }
    const signedUrl = await getDeanEvidenceSignedUrl(
      supabase,
      userSupabase,
      user.id,
      evidenceId,
    );
    return sendJson(res, 200, { signedUrl });
  }
  if (action === 'professor-letters') {
    requireRole(profile, 'professor');
    return sendJson(res, 200, await getProfessorLetters(supabase, user.id, letterId));
  }
  if (action === 'professor-notifications') {
    requireRole(profile, 'professor');
    return sendJson(res, 200, await getProfessorNotificationDeliveries(supabase, user.id));
  }
  if (action === 'professor-identity') {
    requireRole(profile, 'professor');
    if (!letterId || !uuidPattern.test(letterId)) throw new ApiError(400, 'A valid letter ID is required.');
    const letter = await getAuthorizedLetter(supabase, profile, letterId, 'professor');
    const { data: student, error } = await supabase
      .from('profiles')
      .select(profileFields)
      .eq('id', letter.student_id)
      .maybeSingle();
    if (error) throw error;
    if (!student) throw new ApiError(404, 'Student identity is unavailable.');
    const identity = decryptProfile(student);
    return sendJson(res, 200, {
      full_name: identity.full_name,
      student_number: identity.student_number,
    });
  }
  if (action === 'student-evidence' || action === 'dean-evidence' || action === 'professor-evidence') {
    const role = action.split('-')[0];
    requireRole(profile, role);
    if (!letterId || !uuidPattern.test(letterId)) throw new ApiError(400, 'A valid letter ID is required.');
    if (role === 'dean') {
      return sendJson(res, 200, await getDeanEvidence(supabase, user.id, letterId));
    }
    return sendJson(res, 200, await getAuthorizedEvidence(supabase, profile, role, letterId));
  }

  throw new ApiError(400, 'Unknown encrypted-data request.');
}

export async function handleStudentLetter(body, supabase, user, profile) {
  requireRole(profile, 'student');
  const {
    courseId,
    professorId,
    studentSection,
    absenceStart,
    absenceEnd,
    reason,
    parentGuardianPhone,
  } = body || {};
  if (typeof courseId !== 'string'
      || !uuidPattern.test(courseId)
      || typeof professorId !== 'string'
      || !uuidPattern.test(professorId)
      || typeof studentSection !== 'string'
      || !studentSection.trim()
      || studentSection.trim().length > 40
      || typeof absenceStart !== 'string'
      || typeof absenceEnd !== 'string'
      || !isIsoDate(absenceStart)
      || !isIsoDate(absenceEnd)
      || absenceEnd < absenceStart
      || typeof reason !== 'string'
      || !reason.trim()
      || typeof parentGuardianPhone !== 'string'
      || !parentGuardianPhone.trim()
      || parentGuardianPhone.trim().length > 40) {
    throw new ApiError(400, 'Complete the Professor, course, your section, absence dates, reason, and parent/guardian phone fields.');
  }

  const letterId = randomUUID();
  const args = {
    p_letter_id: letterId,
    p_student_id: user.id,
    p_course_id: courseId,
    p_recipient_professor_id: professorId,
    p_student_section: studentSection.trim(),
    p_absence_start_envelope: encryptText(absenceStart, 'excuse_letters', letterId, 'absence_start'),
    p_absence_end_envelope: encryptText(absenceEnd, 'excuse_letters', letterId, 'absence_end'),
    p_reason_envelope: encryptText(reason, 'excuse_letters', letterId, 'reason'),
    p_parent_guardian_phone_envelope: encryptText(
      parentGuardianPhone.trim(),
      'excuse_letter_contacts',
      letterId,
      'parent_guardian_phone',
    ),
  };
  const { data, error } = await supabase.rpc('create_student_excuse_letter_encrypted', args);
  if (error) throw error;
  return data?.[0] || data;
}

export const maximumSubmissionCourses = 8;

// One submission, one ordinary letter per course (2 to 8 courses). The shared fields are
// encrypted separately for every letter because each envelope is bound to its own row.
export async function handleStudentSubmission(body, supabase, user, profile) {
  requireRole(profile, 'student');
  const {
    courses,
    studentSection,
    absenceStart,
    absenceEnd,
    reason,
    parentGuardianPhone,
  } = body || {};
  const validCourses = Array.isArray(courses)
    && courses.length >= 2
    && courses.length <= maximumSubmissionCourses
    && courses.every((course) => typeof course?.courseId === 'string'
      && uuidPattern.test(course.courseId)
      && typeof course?.professorId === 'string'
      && uuidPattern.test(course.professorId))
    && new Set(courses.map((course) => course.courseId)).size === courses.length;
  if (!validCourses) {
    throw new ApiError(400, `Choose 2 to ${maximumSubmissionCourses} different courses, each with its Professor.`);
  }
  if (typeof studentSection !== 'string'
      || !studentSection.trim()
      || studentSection.trim().length > 40
      || typeof absenceStart !== 'string'
      || typeof absenceEnd !== 'string'
      || !isIsoDate(absenceStart)
      || !isIsoDate(absenceEnd)
      || absenceEnd < absenceStart
      || typeof reason !== 'string'
      || !reason.trim()
      || typeof parentGuardianPhone !== 'string'
      || !parentGuardianPhone.trim()
      || parentGuardianPhone.trim().length > 40) {
    throw new ApiError(400, 'Complete your section, absence dates, reason, and parent/guardian phone fields.');
  }

  const submissionId = randomUUID();
  const letters = courses.map(({ courseId, professorId }) => {
    const letterId = randomUUID();
    return {
      letter_id: letterId,
      course_id: courseId,
      professor_id: professorId,
      absence_start_envelope: encryptText(absenceStart, 'excuse_letters', letterId, 'absence_start'),
      absence_end_envelope: encryptText(absenceEnd, 'excuse_letters', letterId, 'absence_end'),
      reason_envelope: encryptText(reason, 'excuse_letters', letterId, 'reason'),
      parent_guardian_phone_envelope: encryptText(
        parentGuardianPhone.trim(),
        'excuse_letter_contacts',
        letterId,
        'parent_guardian_phone',
      ),
    };
  });
  const { data, error } = await supabase.rpc('create_student_excuse_submission_encrypted', {
    p_submission_id: submissionId,
    p_student_id: user.id,
    p_student_section: studentSection.trim(),
    p_letters: letters,
  });
  if (error?.code === '42501') {
    throw new ApiError(403, 'One of the selected courses is not an enrolled course of your program taught by the selected Professor. Nothing was submitted.');
  }
  if (error?.code === '22023') {
    throw new ApiError(400, `Choose 2 to ${maximumSubmissionCourses} different courses, each with its Professor.`);
  }
  if (error) throw error;
  const order = new Map(letters.map((letter, index) => [letter.letter_id, index]));
  return {
    submission_id: submissionId,
    letters: (data || [])
      .map((letter) => ({ ...letter, submission_id: submissionId }))
      .sort((left, right) => order.get(left.id) - order.get(right.id)),
  };
}

// Copies one uploaded evidence file of a submission to every other still-pending letter of the
// same submission, so each Professor reaches it only through their own letter. Idempotent: the
// copy's path is derived from the source evidence id, and existing copies are skipped.
export async function handleShareSubmissionEvidence(body, supabase, user, profile) {
  requireRole(profile, 'student');
  const evidenceId = body?.evidenceId;
  if (typeof evidenceId !== 'string' || !uuidPattern.test(evidenceId)) {
    throw new ApiError(400, 'A valid evidence ID is required.');
  }
  const { data: evidence, error: evidenceError } = await supabase
    .from('excuse_evidence')
    .select('id, letter_id, storage_path, original_filename, original_filename_envelope, mime_type, size_bytes')
    .eq('id', evidenceId)
    .maybeSingle();
  if (evidenceError) throw evidenceError;
  if (!evidence) throw new ApiError(404, 'The evidence was not found or is not accessible.');
  await getAuthorizedLetter(supabase, profile, evidence.letter_id, 'student');

  const { data: source, error: sourceError } = await supabase
    .from('excuse_letters')
    .select('id, submission_id')
    .eq('id', evidence.letter_id)
    .eq('student_id', user.id)
    .maybeSingle();
  if (sourceError) throw sourceError;
  if (!source?.submission_id) throw new ApiError(409, 'This letter is not part of a multi-course submission.');

  const { data: siblings, error: siblingError } = await supabase
    .from('excuse_letters')
    .select('id, status')
    .eq('submission_id', source.submission_id)
    .eq('student_id', user.id)
    .eq('status', 'pending')
    .neq('id', source.id);
  if (siblingError) throw siblingError;

  const originalFilename = decryptText(
    evidence.original_filename_envelope,
    evidence.original_filename,
    'excuse_evidence',
    evidence.id,
    'original_filename',
  );
  const extension = evidence.storage_path.split('.').pop();
  let shared = 0;
  for (const sibling of siblings || []) {
    const targetPath = `${user.id}/${sibling.id}/${evidence.id}.${extension}`;
    const { data: existing, error: existingError } = await supabase
      .from('excuse_evidence')
      .select('id')
      .eq('letter_id', sibling.id)
      .eq('storage_path', targetPath)
      .maybeSingle();
    if (existingError) throw existingError;
    if (existing) continue;

    const { error: copyError } = await supabase.storage
      .from('excuse-evidence')
      .copy(evidence.storage_path, targetPath);
    if (copyError && !/exists/i.test(copyError.message || '')) throw copyError;

    const copyId = randomUUID();
    const { error: recordError } = await supabase.rpc('create_student_evidence_record_encrypted', {
      p_evidence_id: copyId,
      p_student_id: user.id,
      p_letter_id: sibling.id,
      p_storage_path: targetPath,
      p_original_filename_envelope: encryptText(originalFilename, 'excuse_evidence', copyId, 'original_filename'),
      p_mime_type: evidence.mime_type,
      p_size_bytes: evidence.size_bytes,
    });
    if (recordError) throw recordError;
    shared += 1;
  }
  return { shared };
}

export async function handleDeanDecision(body, supabase, user, profile) {
  requireRole(profile, 'dean');
  const letterId = body?.letterId;
  const decision = body?.decision;
  const comment = typeof body?.comment === 'string' ? body.comment.trim() : '';
  if (typeof letterId !== 'string'
      || !uuidPattern.test(letterId)
      || !['approved', 'disapproved'].includes(decision)) {
    throw new ApiError(400, 'A valid letter ID and decision are required.');
  }

  // A letter that belongs to a multi-course submission is decided together with every other
  // still-pending course of that submission (one Dean decision per submission).
  const { data: grouping, error: groupingError } = await supabase
    .from('excuse_letters')
    .select('id, status, submission_id')
    .eq('id', letterId)
    .maybeSingle();
  if (groupingError) throw groupingError;
  if (grouping?.submission_id && grouping.status === 'pending') {
    return decideDeanSubmission(supabase, user, letterId, grouping.submission_id, decision, comment);
  }

  const eventId = randomUUID();
  const args = {
    p_dean_id: user.id,
    p_letter_id: letterId,
    p_decision: decision,
    p_event_id: eventId,
    p_dean_comment_envelope: encryptText(comment || null, 'excuse_letters', letterId, 'dean_comment'),
    p_event_comment_envelope: encryptText(comment || null, 'letter_status_events', eventId, 'comment'),
  };
  const { data, error } = await supabase.rpc('decide_excuse_letter_encrypted', args);
  if (error?.code === '42501') {
    throw new ApiError(404, 'The letter was not found or is not accessible.');
  }
  if (error?.code === 'P0001'
      && error.message === 'Letter was not found or is no longer pending.') {
    throw new ApiError(409, 'This letter is no longer pending review.');
  }
  if (error?.code === 'P0001'
      && error.message === 'The recorded Professor for this letter is unavailable.') {
    throw new ApiError(409, 'This letter cannot be approved because its recorded Professor recipient is no longer a Professor account. Disapprove it or contact an administrator.');
  }
  if (error) throw error;
  return data?.[0] || data;
}

async function decideDeanSubmission(supabase, user, letterId, submissionId, decision, comment) {
  const { data: pending, error: pendingError } = await supabase
    .from('excuse_letters')
    .select('id')
    .eq('submission_id', submissionId)
    .eq('status', 'pending');
  if (pendingError) throw pendingError;
  const items = (pending || []).map(({ id }) => {
    const eventId = randomUUID();
    return {
      letter_id: id,
      event_id: eventId,
      dean_comment_envelope: encryptText(comment || null, 'excuse_letters', id, 'dean_comment'),
      event_comment_envelope: encryptText(comment || null, 'letter_status_events', eventId, 'comment'),
    };
  });
  const { data, error } = await supabase.rpc('decide_excuse_submission_encrypted', {
    p_dean_id: user.id,
    p_submission_id: submissionId,
    p_decision: decision,
    p_items: items,
  });
  if (error?.code === '42501') {
    throw new ApiError(404, 'The letter was not found or is not accessible.');
  }
  if (error?.code === 'P0001' && error.message === 'The recorded Professor for this letter is unavailable.') {
    throw new ApiError(409, 'This submission cannot be approved because one of its recorded Professors is no longer a Professor account. Disapprove it or contact an administrator.');
  }
  if (error?.code === 'P0001') {
    throw new ApiError(409, 'This submission changed or is no longer pending. Reload it and try again.');
  }
  if (error) throw error;
  const letters = data || [];
  const own = letters.find((letter) => letter.id === letterId) || letters[0] || {};
  return { ...own, id: letterId, submission_id: submissionId, letters };
}

export async function handleProfessorDecision(body, supabase, user, profile) {
  requireRole(profile, 'professor');
  const letterId = body?.letterId;
  const decision = body?.decision;
  const comment = typeof body?.comment === 'string' ? body.comment.trim() : '';
  if (typeof letterId !== 'string'
      || !uuidPattern.test(letterId)
      || !['approved', 'disapproved'].includes(decision)
      || comment.length > 2000) {
    throw new ApiError(400, 'A valid letter ID and decision are required.');
  }
  const eventId = randomUUID();
  const args = {
    p_professor_id: user.id,
    p_letter_id: letterId,
    p_decision: decision,
    p_event_id: eventId,
    p_professor_comment_envelope: encryptText(comment || null, 'excuse_letters', letterId, 'professor_comment'),
    p_event_comment_envelope: encryptText(comment || null, 'letter_status_events', eventId, 'comment'),
  };
  const { data, error } = await supabase.rpc('decide_excuse_letter_as_professor_encrypted', args);
  if (error?.code === '42501') {
    throw new ApiError(404, 'The letter was not found or is not accessible.');
  }
  if (error?.code === 'P0001'
      && error.message === 'Letter was not found or is no longer awaiting Professor review.') {
    throw new ApiError(409, 'This letter is no longer awaiting your review.');
  }
  if (error) throw error;
  return data?.[0] || data;
}

async function handleEvidenceMetadata(body, supabase, user, profile) {
  requireRole(profile, 'student');
  const { letterId, storagePath, originalFilename, mimeType, sizeBytes } = body || {};
  if (typeof letterId !== 'string'
      || !uuidPattern.test(letterId)
      || typeof storagePath !== 'string'
      || typeof originalFilename !== 'string'
      || !originalFilename.trim()
      || typeof mimeType !== 'string'
      || !['application/pdf', 'image/jpeg', 'image/png'].includes(mimeType)
      || !Number.isSafeInteger(sizeBytes)
      || sizeBytes < 1
      || sizeBytes > 8 * 1024 * 1024) {
    throw new ApiError(400, 'Evidence metadata is invalid.');
  }
  const letter = await getAuthorizedLetter(supabase, profile, letterId, 'student');
  if (letter.status !== 'pending') throw new ApiError(403, 'Evidence can only be attached to a pending letter.');

  const evidenceId = randomUUID();
  const { data, error } = await supabase.rpc('create_student_evidence_record_encrypted', {
    p_evidence_id: evidenceId,
    p_student_id: user.id,
    p_letter_id: letter.id,
    p_storage_path: storagePath,
    p_original_filename_envelope: encryptText(
      originalFilename,
      'excuse_evidence',
      evidenceId,
      'original_filename',
    ),
    p_mime_type: mimeType,
    p_size_bytes: sizeBytes,
  });
  if (error) throw error;
  return decryptEvidence(data?.[0] || data);
}

export default async function handler(req, res) {
  try {
    const { user, supabase, userSupabase } = await authenticateRequest(req);
    const profile = await getProfile(supabase, user.id);
    if (req.method === 'GET') {
      return await handleRead(req, res, supabase, userSupabase, user, profile);
    }
    if (req.method !== 'POST') {
      res.setHeader('Allow', 'GET, POST');
      return sendJson(res, 405, { error: 'Method not allowed.' });
    }

    if (req.body?.action === 'create-student-letter') {
      return sendJson(res, 201, await handleStudentLetter(req.body, supabase, user, profile));
    }
    if (req.body?.action === 'decide-letter') {
      return sendJson(res, 200, await handleDeanDecision(req.body, supabase, user, profile));
    }
    if (req.body?.action === 'professor-decide-letter') {
      return sendJson(res, 200, await handleProfessorDecision(req.body, supabase, user, profile));
    }
    if (req.body?.action === 'create-student-submission') {
      return sendJson(res, 201, await handleStudentSubmission(req.body, supabase, user, profile));
    }
    if (req.body?.action === 'share-submission-evidence') {
      return sendJson(res, 200, await handleShareSubmissionEvidence(req.body, supabase, user, profile));
    }
    if (req.body?.action === 'create-evidence-metadata') {
      return sendJson(res, 201, await handleEvidenceMetadata(req.body, supabase, user, profile));
    }
    throw new ApiError(400, 'Unknown encrypted-data request.');
  } catch (error) {
    return respondWithError(res, error);
  }
}

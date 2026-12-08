import { getSupabaseClient } from '../lib/supabase.js';
import { getSecureData, postSecureData } from './secureApi.js';
import { uploadStudentEvidence, validateEvidenceFile } from './studentEvidence.js';

export async function getStudentCourses(studentId) {
  const { data: { user }, error } = await getSupabaseClient().auth.getUser();
  if (error) throw error;
  if (!user || user.id !== studentId) throw new Error('You can only load your own courses.');
  return getSecureData('student-course-options');
}

export async function getStudentLetters(studentId) {
  const { data: { user }, error } = await getSupabaseClient().auth.getUser();
  if (error) throw error;
  if (!user || user.id !== studentId) throw new Error('You can only load your own letters.');
  return getSecureData('student-letters');
}

function requireAssignedProgram(programId) {
  if (!programId) {
    throw new Error('Your academic program is not assigned yet. Contact Student Affairs to complete your account setup.');
  }
}

export async function createStudentLetter({
  programId,
  courseId,
  professorId,
  studentSection,
  absenceStart,
  absenceEnd,
  reason,
  parentGuardianPhone,
  enrolledCourses,
}) {
  requireAssignedProgram(programId);
  if (!enrolledCourses.some((course) => course.id === courseId)) {
    throw new Error('Choose a course in which you are currently enrolled.');
  }
  const selectedCourse = enrolledCourses.find((course) => course.id === courseId);
  if (!professorId || selectedCourse.professor_id !== professorId) {
    throw new Error('Choose a Professor who teaches the selected course.');
  }
  const normalizedStudentSection = String(studentSection || '').trim();
  if (!normalizedStudentSection || normalizedStudentSection.length > 40) {
    throw new Error('Enter your section using 1 to 40 characters.');
  }
  const normalizedParentGuardianPhone = String(parentGuardianPhone || '').trim();
  if (!normalizedParentGuardianPhone || normalizedParentGuardianPhone.length > 40) {
    throw new Error('Enter a parent or guardian phone number of 40 characters or fewer.');
  }

  const data = await postSecureData('create-student-letter', {
    courseId,
    professorId,
    studentSection: normalizedStudentSection,
    absenceStart,
    absenceEnd,
    reason,
    parentGuardianPhone: normalizedParentGuardianPhone,
  });
  return {
    ...data,
    course_offerings: selectedCourse,
    recipient_professor_name: selectedCourse.professor_name,
    student_section: normalizedStudentSection,
  };
}

export class StudentLetterSubmissionError extends Error {
  constructor({ letter, uploadedEvidenceCount, totalEvidenceCount, cause }) {
    const cleanupWarning = cause?.cleanupFailed
      ? ` Cleanup of the failed file also failed; contact support and provide letter ID ${letter.id}.`
      : '';
    super(
      `The letter was created, but evidence upload stopped after ${uploadedEvidenceCount} of ${totalEvidenceCount} files. Open the letter from your list to review saved files and add the remaining evidence.${cleanupWarning}`,
    );
    this.name = 'StudentLetterSubmissionError';
    this.letter = letter;
    this.uploadedEvidenceCount = uploadedEvidenceCount;
    this.totalEvidenceCount = totalEvidenceCount;
    this.evidenceError = cause;
  }
}

export async function createStudentLetterWithEvidence({
  programId,
  courseId,
  professorId,
  studentSection,
  absenceStart,
  absenceEnd,
  reason,
  parentGuardianPhone,
  enrolledCourses,
  evidenceFiles = [],
  onEvidenceProgress,
}) {
  requireAssignedProgram(programId);

  for (const file of evidenceFiles) {
    const validationError = validateEvidenceFile(file);
    if (validationError) throw new Error(`${file?.name || 'Selected file'}: ${validationError}`);
  }

  const letter = await createStudentLetter({
    programId,
    courseId,
    professorId,
    studentSection,
    absenceStart,
    absenceEnd,
    reason,
    parentGuardianPhone,
    enrolledCourses,
  });

  let uploadedEvidenceCount = 0;
  for (const [index, file] of evidenceFiles.entries()) {
    onEvidenceProgress?.(index + 1, evidenceFiles.length);
    try {
      await uploadStudentEvidence({ letterId: letter.id, file });
      uploadedEvidenceCount += 1;
    } catch (error) {
      throw new StudentLetterSubmissionError({
        letter,
        uploadedEvidenceCount,
        totalEvidenceCount: evidenceFiles.length,
        cause: error,
      });
    }
  }

  return letter;
}

export async function getStudentLetterDetails({ studentId, letterId }) {
  const { data: { user }, error } = await getSupabaseClient().auth.getUser();
  if (error) throw error;
  if (!user || user.id !== studentId) throw new Error('You can only load your own letters.');
  try {
    return await getSecureData('student-letters', { letterId });
  } catch (requestError) {
    if (requestError.status === 404) return null;
    throw requestError;
  }
}

export const maximumSubmissionCourses = 8;

// Several courses at once: the server creates one ordinary letter per course in a single
// transaction (all or nothing). Evidence is uploaded once, to the first letter, and the server
// copies it to the other letters of the submission.
export async function createStudentSubmissionWithEvidence({
  programId,
  selections,
  studentSection,
  absenceStart,
  absenceEnd,
  reason,
  parentGuardianPhone,
  enrolledCourses,
  evidenceFiles = [],
  onEvidenceProgress,
}) {
  requireAssignedProgram(programId);
  if (!Array.isArray(selections) || selections.length < 2 || selections.length > maximumSubmissionCourses) {
    throw new Error(`Choose 2 to ${maximumSubmissionCourses} courses.`);
  }
  if (new Set(selections.map((selection) => selection.courseId)).size !== selections.length) {
    throw new Error('Each course can only be chosen once.');
  }
  const selectedCourses = selections.map(({ courseId, professorId }) => {
    const course = enrolledCourses.find((item) => item.id === courseId);
    if (!course || !professorId || course.professor_id !== professorId) {
      throw new Error('Choose, for every course, a Professor who teaches it.');
    }
    return course;
  });
  for (const file of evidenceFiles) {
    const validationError = validateEvidenceFile(file);
    if (validationError) throw new Error(`${file?.name || 'Selected file'}: ${validationError}`);
  }
  const normalizedStudentSection = String(studentSection || '').trim();
  if (!normalizedStudentSection || normalizedStudentSection.length > 40) {
    throw new Error('Enter your section using 1 to 40 characters.');
  }
  const normalizedParentGuardianPhone = String(parentGuardianPhone || '').trim();
  if (!normalizedParentGuardianPhone || normalizedParentGuardianPhone.length > 40) {
    throw new Error('Enter a parent or guardian phone number of 40 characters or fewer.');
  }

  const result = await postSecureData('create-student-submission', {
    courses: selections.map(({ courseId, professorId }) => ({ courseId, professorId })),
    studentSection: normalizedStudentSection,
    absenceStart,
    absenceEnd,
    reason,
    parentGuardianPhone: normalizedParentGuardianPhone,
  });
  const letters = (result?.letters || []).map((letter) => {
    const course = selectedCourses.find((item) => item.id === letter.course_id) || null;
    return {
      ...letter,
      submission_id: result.submission_id,
      absence_start: absenceStart,
      absence_end: absenceEnd,
      reason,
      course_offerings: course,
      recipient_professor_name: course?.professor_name || null,
      student_section: normalizedStudentSection,
    };
  });
  if (!letters.length) throw new Error('The submission returned no letters. Reload your letters.');

  let uploadedEvidenceCount = 0;
  for (const [index, file] of evidenceFiles.entries()) {
    onEvidenceProgress?.(index + 1, evidenceFiles.length);
    try {
      const evidence = await uploadStudentEvidence({ letterId: letters[0].id, file });
      await postSecureData('share-submission-evidence', { evidenceId: evidence.id });
      uploadedEvidenceCount += 1;
    } catch (error) {
      const submissionError = new StudentLetterSubmissionError({
        letter: letters[0],
        uploadedEvidenceCount,
        totalEvidenceCount: evidenceFiles.length,
        cause: error,
      });
      submissionError.letters = letters;
      throw submissionError;
    }
  }
  return { submission_id: result.submission_id, letters };
}

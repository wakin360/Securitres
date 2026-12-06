import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import {
  getStudentProfessors,
  getCoursesForStudentProfessor,
  getStudentCourseChoices,
  getProfessorOfferingsForStudentCourse,
  getStudentCourseKey,
} from '../src/utils/studentLetterOptions.js';
import {
  getStudentCourseOptions,
  handleStudentLetter,
} from '../api/secure-data.js';

const app = await readFile(new URL('../src/App.jsx', import.meta.url), 'utf8');
const registrationApi = await readFile(new URL('../api/registration.js', import.meta.url), 'utf8');
const registrationUi = await readFile(new URL('../src/components/RegistrationWorkspace.jsx', import.meta.url), 'utf8');
const migration = await readFile(
  new URL('../supabase/migrations/20261204000000_simplify_academic_workflows.sql', import.meta.url),
  'utf8',
);
const studentId = '00000000-0000-4000-8000-000000000001';
const professorId = '00000000-0000-4000-8000-000000000002';
const otherProfessorId = '00000000-0000-4000-8000-000000000003';
const invalidProfessorId = '00000000-0000-4000-8000-000000000006';
const courseId = '00000000-0000-4000-8000-000000000004';
const letterId = '00000000-0000-4000-8000-000000000005';

function createQueryClient(dataByTable) {
  return {
    from(table) {
      const request = { filters: [], inFilters: [] };
      const builder = {
        select() { return builder; },
        eq(column, value) { request.filters.push({ column, value }); return builder; },
        in(column, values) { request.inFilters.push({ column, values }); return builder; },
        order() { return builder; },
        then(resolve, reject) {
          const rows = (dataByTable[table] || []).filter((row) => (
            request.filters.every(({ column, value }) => row[column] === value)
            && request.inFilters.every(({ column, values }) => values.includes(row[column]))
          ));
          return Promise.resolve({ data: rows, error: null }).then(resolve, reject);
        },
      };
      return builder;
    },
  };
}

test('Professor and course choices are derived only from the Student enrolled-course records', () => {
  const courses = [
    { id: 'course-a', professor_id: professorId, professor_name: 'Professor One' },
    { id: 'course-b', professor_id: professorId, professor_name: 'Professor One' },
    { id: 'course-c', professor_id: otherProfessorId, professor_name: 'Professor Two' },
    { id: 'course-unassigned', professor_id: null, professor_name: null },
  ];

  assert.deepEqual(getStudentProfessors(courses), [
    { id: professorId, full_name: 'Professor One' },
    { id: otherProfessorId, full_name: 'Professor Two' },
  ]);
  assert.deepEqual(
    getCoursesForStudentProfessor(courses, professorId).map((course) => course.id),
    ['course-a', 'course-b'],
  );
});

test('course-first choices: one entry per course, then only that course\'s Professors (by offering)', () => {
  const courses = [
    { id: 'off-1', course_code: 'IT101', course_name: 'Programming', section: 'A', professor_id: professorId, professor_name: 'Professor One' },
    { id: 'off-2', course_code: 'IT101', course_name: 'Programming', section: 'B', professor_id: otherProfessorId, professor_name: 'Professor Two' },
    { id: 'off-3', course_code: 'IT102', course_name: 'Networks', section: 'A', professor_id: professorId, professor_name: 'Professor One' },
    { id: 'off-4', course_code: 'IT102', course_name: 'Networks', section: 'B', professor_id: professorId, professor_name: 'Professor One' },
    { id: 'off-x', course_code: 'IT103', course_name: 'Unassigned', section: 'A', professor_id: null, professor_name: null },
  ];
  assert.deepEqual(getStudentCourseChoices(courses).map((choice) => choice.course_code), ['IT101', 'IT102']);
  assert.deepEqual(
    getProfessorOfferingsForStudentCourse(courses, getStudentCourseKey(courses[0])),
    [
      { offering_id: 'off-1', professor_id: professorId, label: 'Professor One' },
      { offering_id: 'off-2', professor_id: otherProfessorId, label: 'Professor Two' },
    ],
  );
  assert.deepEqual(
    getProfessorOfferingsForStudentCourse(courses, getStudentCourseKey(courses[2])).map((offering) => offering.label),
    ['Professor One · Section A', 'Professor One · Section B'],
    'one Professor teaching two sections stays unambiguous',
  );
  assert.deepEqual(getProfessorOfferingsForStudentCourse(courses, 'unknown'), []);
});

test('the submission UI orders course, then Professor, then section; auto-selects a single Professor', () => {
  const coursePosition = app.indexOf('id="course-key"');
  const professorPosition = app.indexOf('id="recipient-professor-id"');
  const sectionPosition = app.indexOf('id="student-section"');
  assert.ok(coursePosition >= 0 && coursePosition < professorPosition);
  assert.ok(professorPosition < sectionPosition);
  assert.match(app, /const only = offerings\.length === 1 \? offerings\[0\] : null;/);
  assert.match(app, /setStudentSelectedCourseId\(only \? only\.offering_id : ''\); setStudentSelectedProfessorId\(only \? only\.professor_id : ''\);/);
  assert.match(app, /<input type="hidden" name="professorId" value=\{studentSelectedProfessorId\} \/>/);
  assert.match(app, /Academic program: \{profile\?\.program/);
  assert.match(app, /name="studentSection" type="text" required maxLength=\{40\}/);
  assert.match(app, /studentSection,\s*absenceStart/);
  assert.match(app, /enrolledCourses: studentCourses/);
});

test('student course options only include enrolled courses of the Student\'s own program with a valid Professor profile', async () => {
  const client = createQueryClient({
    course_enrollments: [
      { student_id: studentId, course_id: courseId, course_offerings: { id: courseId, professor_id: professorId, course_code: 'IT101', course_name: 'Programming', program_id: 'program-a' } },
      { student_id: studentId, course_id: 'course-b', course_offerings: { id: 'course-b', professor_id: otherProfessorId, course_code: 'IT102', course_name: 'Networks', program_id: 'program-b' } },
      { student_id: studentId, course_id: 'course-c', course_offerings: { id: 'course-c', professor_id: null, course_code: 'IT103', course_name: 'Unassigned', program_id: 'program-a' } },
      { student_id: 'another-student', course_id: 'course-d', course_offerings: { id: 'course-d', professor_id: professorId, course_code: 'IT104', course_name: 'Other student', program_id: 'program-a' } },
    ],
    profiles: [
      { id: professorId, role: 'professor', full_name: 'Professor One', full_name_envelope: null },
      { id: otherProfessorId, role: 'professor', full_name: 'Professor Two', full_name_envelope: null },
    ],
  });

  assert.deepEqual(await getStudentCourseOptions(client, studentId, 'program-a'), [
    {
      id: courseId,
      professor_id: professorId,
      course_code: 'IT101',
      course_name: 'Programming',
      program_id: 'program-a',
      professor_name: 'Professor One',
    },
  ], 'the enrolled program-b course is excluded: Students only see courses of their own program');
  assert.deepEqual(await getStudentCourseOptions(client, studentId, null), [], 'no program assigned -> no courses');
});

test('student course options fail explicitly when an assigned profile is not a Professor', async () => {
  const client = createQueryClient({
    course_enrollments: [
      { student_id: studentId, course_id: courseId, course_offerings: { id: courseId, professor_id: invalidProfessorId, course_code: 'IT101', course_name: 'Programming', program_id: 'program-a' } },
    ],
    profiles: [
      { id: invalidProfessorId, role: 'dean', full_name: 'Invalid assignment', full_name_envelope: null },
    ],
  });
  await assert.rejects(
    getStudentCourseOptions(client, studentId, 'program-a'),
    (error) => error.status === 503 && /invalid Professor assignment/.test(error.message),
  );
});

test('letter API passes the explicitly selected recipient and student section to the database RPC', async () => {
  const previous = {
    mode: process.env.SECURITRES_ENCRYPTION_MODE,
    version: process.env.SECURITRES_KEK_ACTIVE_VERSION,
    key: process.env.SECURITRES_KEK_V1_B64URL,
    node: process.env.NODE_ENV,
  };
  process.env.SECURITRES_ENCRYPTION_MODE = 'legacy';
  process.env.SECURITRES_KEK_ACTIVE_VERSION = '1';
  process.env.SECURITRES_KEK_V1_B64URL = randomBytes(32).toString('base64url');
  process.env.NODE_ENV = 'test';
  try {
    let rpcCall;
    const result = await handleStudentLetter({
      courseId,
      professorId,
      studentSection: 'IT 1A',
      absenceStart: '2026-12-01',
      absenceEnd: '2026-12-01',
      reason: 'Medical appointment',
      parentGuardianPhone: '555-0101',
    }, {
      async rpc(name, args) {
        rpcCall = { name, args };
        return { data: [{ id: letterId, status: 'pending' }], error: null };
      },
    }, { id: studentId }, { role: 'student' });

    assert.deepEqual(result, { id: letterId, status: 'pending' });
    assert.equal(rpcCall.name, 'create_student_excuse_letter_encrypted');
    assert.equal(rpcCall.args.p_student_id, studentId);
    assert.equal(rpcCall.args.p_course_id, courseId);
    assert.equal(rpcCall.args.p_recipient_professor_id, professorId);
    assert.equal(rpcCall.args.p_student_section, 'IT 1A');
  } finally {
    for (const [name, value] of [
      ['SECURITRES_ENCRYPTION_MODE', previous.mode],
      ['SECURITRES_KEK_ACTIVE_VERSION', previous.version],
      ['SECURITRES_KEK_V1_B64URL', previous.key],
      ['NODE_ENV', previous.node],
    ]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('database authorization is recipient-specific for letters, evidence, and storage while retaining Dean access', () => {
  assert.match(migration, /recipient_professor_id = \(SELECT auth\.uid\(\)\)/);
  assert.match(migration, /letter\.recipient_professor_id = \(SELECT auth\.uid\(\)\)/);
  assert.match(migration, /securitres_private\.can_dean_access_letter\(letter\.id\)/);
  assert.match(migration, /ADD COLUMN recipient_professor_id uuid/);
  assert.match(migration, /ADD COLUMN student_section text/);
  assert.match(migration, /course\.professor_id = p_recipient_professor_id/);
  assert.match(migration, /student\.id = p_student_id/);
  assert.match(migration, /enrollment\.course_id/);
  assert.match(migration, /course\.id = p_course_id/);
  assert.match(migration, /prevent_excuse_letter_recipient_changes/);
});

test('Dean course operations preserve assignments, scope Professors by program, and avoid duplicate courses', () => {
  const assignStart = migration.indexOf('CREATE OR REPLACE FUNCTION public.assign_professor_to_course_offering(');
  const reassignStart = migration.indexOf('CREATE FUNCTION public.reassign_professor_to_course_offering(');
  const addProfessorStart = migration.indexOf('CREATE FUNCTION public.add_professor_to_existing_course(');
  const courseCreateStart = migration.indexOf('CREATE OR REPLACE FUNCTION public.create_course_offering_for_program(');
  const assignBody = migration.slice(assignStart, reassignStart);
  const addProfessorBody = migration.slice(addProfessorStart, migration.indexOf('$function$;', addProfessorStart));
  const courseCreateBody = migration.slice(courseCreateStart, migration.indexOf('$function$;', courseCreateStart));

  assert.match(assignBody, /v_existing_professor_id IS NOT NULL[\s\S]*INSERT INTO public\.course_offerings/);
  assert.match(assignBody, /UPDATE public\.course_offerings\s+SET professor_id = p_professor_id/);
  assert.match(assignBody, /lock_dean_program_authorizations/);
  assert.match(assignBody, /lock_professor_program_authorizations/);
  assert.match(addProfessorBody, /This Professor is already assigned to this course/);
  assert.match(addProfessorBody, /pg_advisory_xact_lock/);
  assert.match(courseCreateBody, /This course already exists/);
  assert.match(courseCreateBody, /can_dean_access_program/);
  assert.match(registrationApi, /add_professor_to_existing_course/);
  assert.match(registrationUi, /Add another Professor/);
  assert.match(registrationUi, /programIds: \[\.\.\.new Set\(options\.courses/);
  assert.match(registrationUi, /setStudentHomeProgram\(\(current\) => programIds\.includes\(current\) \? current : programIds\[0\]/);
});

export function getStudentProfessors(courses) {
  const professors = new Map();
  for (const course of courses) {
    if (course.professor_id && course.professor_name) {
      professors.set(course.professor_id, {
        id: course.professor_id,
        full_name: course.professor_name,
      });
    }
  }
  return [...professors.values()].sort((left, right) => left.full_name.localeCompare(right.full_name));
}

export function getCoursesForStudentProfessor(courses, professorId) {
  return courses.filter((course) => course.professor_id === professorId);
}

// Course-first selection: a "course" is identified by code + name; each enrolled offering of
// that course contributes exactly one Professor (the offering's assigned Professor).
export function getStudentCourseKey(course) {
  return `${course.course_code}\u0000${course.course_name}`;
}

export function getStudentCourseChoices(courses) {
  const choices = new Map();
  for (const course of courses) {
    if (!course.professor_id || !course.professor_name) continue;
    const key = getStudentCourseKey(course);
    if (!choices.has(key)) {
      choices.set(key, { key, course_code: course.course_code, course_name: course.course_name });
    }
  }
  return [...choices.values()].sort((left, right) => (
    `${left.course_code} ${left.course_name}`.localeCompare(`${right.course_code} ${right.course_name}`)
  ));
}

// Options are course OFFERINGS (value = offering id), so the selected Professor always maps to
// exactly one offering; the section is shown only when one Professor teaches several sections.
export function getProfessorOfferingsForStudentCourse(courses, courseKey) {
  const offerings = courses.filter((course) => (
    course.professor_id && course.professor_name && getStudentCourseKey(course) === courseKey
  ));
  const perProfessor = new Map();
  for (const offering of offerings) {
    perProfessor.set(offering.professor_id, (perProfessor.get(offering.professor_id) || 0) + 1);
  }
  return offerings
    .map((offering) => ({
      offering_id: offering.id,
      professor_id: offering.professor_id,
      label: perProfessor.get(offering.professor_id) > 1 && offering.section
        ? `${offering.professor_name} · Section ${offering.section}`
        : offering.professor_name,
    }))
    .sort((left, right) => left.label.localeCompare(right.label));
}

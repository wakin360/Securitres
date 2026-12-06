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

// A multi-course submission is decided once by the Dean, so the Dean sees and counts it once,
// and a Dean rejection sends the Student one email that lists every course. Static checks.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');

test('the Dean list groups course letters by submission', async () => {
  const app = await read('../src/App.jsx');
  assert.match(app, /: profileRole === 'dean'\s*\? groupDeanLetterViews\(deanLetters\)/);
  assert.match(app, /const key = letter\.submission_id \|\| letter\.id;/);
  // The row opens a still-pending course letter so the Dean can decide the submission.
  assert.match(app, /members\.find\(\(letter\) => letter\.status === 'pending'\) \|\| members\[0\]/);
  assert.match(app, /status: statuses\.length === 1 \? statuses\[0\] : 'Mixed'/);
  const css = await read('../src/styles.css');
  assert.match(css, /\.mixed \{/);
});

test('a Dean rejection requests one email for the whole submission', async () => {
  const app = await read('../src/App.jsx');
  assert.match(app, /void deliverStudentDecisionNotification\(letterId, decidedIds\);/);
  assert.doesNotMatch(app, /for \(const id of decidedIds\) void deliverStudentDecisionNotification\(id\);/);
});

test('the email endpoint claims and records every course letter of a Dean-decided submission', async () => {
  const api = await read('../api/notify-student-decision.js');
  assert.match(api, /claim\.reviewer_role === 'dean' && letter\.submission_id/);
  assert.match(api, /sibling\.status !== claim\.decision \|\| sibling\.professor_decided_by/);
  assert.match(api, /siblingClaims\.map\(\(sibling\) => finishClaim\(/);
  // Every outcome is recorded for all claimed letters, never for the first one alone.
  assert.doesNotMatch(api, /await finishClaim\(supabase, letterId/);
  assert.match(api, /`\$\{label\}: \$\{value\}`/);
});

test('the student email names the Professor of each course and who reviewed it', async () => {
  const api = await read('../api/notify-student-decision.js');
  assert.match(api, /recipient_professor:profiles!excuse_letters_recipient_professor_id_fkey \(id, full_name, full_name_envelope\)/);
  // The name is decrypted, and a name that cannot be read never blocks the email.
  assert.match(api, /function professorNameOf\(letter\) \{[\s\S]*?try \{[\s\S]*?decryptText\(professor\.full_name_envelope[\s\S]*?\} catch \{\s*return '';/);
  assert.match(api, /`Reviewed By: \$\{reviewedBy\}`/);
  assert.match(api, /`Remarks from \$\{professorName\}`/);
  assert.match(api, /escapeHtml\(reviewedBy\)/);
});

test('the daily Dean reminder counts a submission once', async () => {
  const sql = await read('../supabase/migrations/20261208193226_count_submissions_once_in_dean_digest.sql');
  assert.match(sql, /count\(DISTINCT coalesce\(letter\.submission_id, letter\.id\)\)/);
});

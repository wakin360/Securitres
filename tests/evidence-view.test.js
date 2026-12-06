// Evidence in letter details: inline image previews and one-click opening (static checks).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');

test('only JPG and PNG are previewed, as <img>, never as embedded documents', async () => {
  const component = await read('../src/components/EvidenceItem.jsx');
  assert.match(component, /previewableEvidenceTypes = new Set\(\['image\/jpeg', 'image\/png'\]\)/);
  assert.match(component, /<img src=\{previewUrl\}/);
  assert.match(component, /referrerPolicy="no-referrer"/);
  assert.doesNotMatch(component, /<iframe|<object|<embed|dangerouslySetInnerHTML/);
});

test('every view asks for a fresh signed link and the new tab cannot reach the app', async () => {
  const component = await read('../src/components/EvidenceItem.jsx');
  assert.match(component, /const tab = window\.open\('', '_blank'\);\s*if \(tab\) tab\.opener = null;/);
  assert.match(component, /const url = await getSignedUrl\(item\.id\);\s*if \(!mounted\.current\) \{\s*tab\?\.close\(\);/);
  assert.match(component, /rel="noopener noreferrer"/);
});

test('uploads still accept only PDF, JPG and PNG', async () => {
  const [app, service] = await Promise.all([read('../src/App.jsx'), read('../src/services/studentEvidence.js')]);
  for (const match of app.matchAll(/accept="([^"]+)"/g)) {
    assert.equal(match[1], 'application/pdf,image/jpeg,image/png,.pdf,.jpg,.jpeg,.png');
  }
  assert.match(service, /\['application\/pdf', 'pdf'\]/);
  assert.doesNotMatch(service, /image\/svg|text\/html/);
});

test('Student, Dean and Professor details use the shared evidence view with their own link source', async () => {
  const app = await read('../src/App.jsx');
  assert.match(app, /<EvidenceItem key=\{item\.id\} item=\{item\} getSignedUrl=\{getStudentEvidenceSignedUrl\} describeError=\{studentDataFailureMessage\}/);
  assert.match(app, /<EvidenceItem key=\{item\.id\} item=\{item\} getSignedUrl=\{getDeanEvidenceSignedUrl\} describeError=\{reviewDataFailureMessage\}/);
  assert.match(app, /<EvidenceItem key=\{item\.id\} item=\{item\} getSignedUrl=\{getProfessorEvidenceSignedUrl\} describeError=\{professorDataFailureMessage\}/);
  assert.doesNotMatch(app, /Get secure link|Open private file/);
});

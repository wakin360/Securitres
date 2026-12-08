// Returning to the browser tab makes Supabase re-check the session and refresh its token, which
// emits SIGNED_IN / TOKEN_REFRESHED for the same account. That must not reload the workspace
// (it closed open letters and wiped typed forms). Static checks.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';

const read = (path) => readFile(new URL(path, import.meta.url), 'utf8');

test('same-account auth events keep the loaded workspace; sign-out still resets it', async () => {
  const app = await read('../src/App.jsx');
  const listener = app.slice(app.indexOf('client.auth.onAuthStateChange('), app.indexOf('client.auth.getSession()'));
  assert.match(listener, /if \(event !== 'SIGNED_OUT' && session\?\.user\?\.id && session\.user\.id === resolvedAuthUserId\.current\) return;/);
  // The account is recorded only once its profile has loaded, and cleared whenever it reloads.
  assert.equal((app.match(/resolvedAuthUserId\.current = null;/g) || []).length, 2);
  assert.match(app, /setAuthStatus\('ready'\);\s*resolvedAuthUserId\.current = user\.id;/);
  assert.match(app, /setScreen\('dashboard'\);\s*resolvedAuthUserId\.current = session\.user\.id;/);
});

test('API calls read the current token from the client on every request', async () => {
  const api = await read('../src/services/secureApi.js');
  assert.match(api, /await client\.auth\.getSession\(\)/);
  assert.match(api, /Authorization: `Bearer \$\{session\.access_token\}`/);
});

test('the developer page reloads its data only when the account changes', async () => {
  const admin = await read('../src/components/AdminConsole.jsx');
  assert.match(admin, /const sessionUserId = session\?\.user\?\.id \|\| null;/);
  assert.match(admin, /\}, \[sessionUserId, load\]\);/);
  assert.doesNotMatch(admin, /\}, \[session, load\]\);/);
});

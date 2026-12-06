// Browser stand-in for @supabase/supabase-js used ONLY by tests/professor-delivery.browser.test.js.
// It provides a signed-in session and canned table reads; all letter data still flows through
// the app's real /api/* calls, which the test serves from a stateful mock.
const config = () => window.__SECURITRES_FAKE__ || {};

function builder(table) {
  const rows = () => (config().tables || {})[table] || [];
  const result = () => Promise.resolve({ data: rows(), error: null });
  const chain = {
    select() { return chain; }, eq() { return chain; }, in() { return chain; }, order() { return chain; },
    range() { return chain; }, limit() { return chain; },
    maybeSingle() { return Promise.resolve({ data: rows()[0] ?? null, error: null }); },
    single() { return Promise.resolve({ data: rows()[0] ?? null, error: null }); },
    then(resolve, reject) { return result().then(resolve, reject); },
  };
  return chain;
}

export function createClient() {
  const session = () => ({ access_token: 'browser-test-token', user: { id: config().userId, email: 'user@example.invalid' } });
  return {
    auth: {
      getSession: async () => ({ data: { session: session() }, error: null }),
      getUser: async () => ({ data: { user: session().user }, error: null }),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe() {} } } }),
      signOut: async () => ({ error: null }),
      signInWithPassword: async () => ({ data: { session: session() }, error: null }),
    },
    from: builder,
    storage: { from: () => ({ createSignedUrl: async () => ({ data: { signedUrl: 'about:blank' }, error: null }) }) },
  };
}

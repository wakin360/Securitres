// Reads the Supabase recovery token hash from a reset link's URL fragment (#token_hash=…).
export function readResetToken(hash) {
  const value = new URLSearchParams(String(hash || '').replace(/^#/, '')).get('token_hash');
  return value && /^[A-Za-z0-9_-]{8,200}$/.test(value) ? value : null;
}

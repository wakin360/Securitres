import { requestSecureApi } from './secureApi.js';

export function getRegistrationOptions() {
  return requestSecureApi('/api/registration?action=options', { method: 'GET' });
}

export function submitRegistrationAction(action, data = {}) {
  return requestSecureApi('/api/registration', {
    method: 'POST',
    body: JSON.stringify({ ...data, action }),
  });
}

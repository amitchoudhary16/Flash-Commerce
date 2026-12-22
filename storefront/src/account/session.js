import { request } from '../shared/api.js';

function csrf() {
  return document.cookie.split('; ').find(value => value.startsWith('fc_csrf='))?.slice(8);
}

let renewal;
function renew(previous) {
  async function rotate() {
    if (csrf() !== previous) return;
    try {
      await request('/auth/refresh', { method: 'POST', headers: { 'X-CSRF-Token': previous } });
    } catch (error) {
      if (error.status === 401) window.dispatchEvent(new Event('session-expired'));
      throw error;
    }
  }
  if (!renewal) {
    const work = navigator.locks ? navigator.locks.request('flash-commerce-session', rotate) : rotate();
    renewal = work.finally(() => { renewal = null; });
  }
  return renewal;
}

export async function authenticatedRequest(path, options = {}) {
  const previous = csrf();
  const send = () => request(path, { ...options, headers: { 'X-CSRF-Token': csrf() || '' } });
  try {
    return await send();
  } catch (error) {
    if (error.status !== 401 || !previous) throw error;
    await renew(previous);
    return send();
  }
}

export function logout() {
  return request('/auth/logout', { method: 'POST', headers: { 'X-CSRF-Token': csrf() || '' } });
}

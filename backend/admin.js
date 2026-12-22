import { internalFetch } from './context.js';
import { sendError } from './errors.js';

export function requireAdmin(authUrl) {
  return async (req, res, next) => {
    const access = req.cookies.fc_access;
    if (!access) return sendError(res, 401, 'UNAUTHORIZED', 'Authentication required.');
    const read = req.method === 'GET' || req.method === 'HEAD';
    let check;
    try {
      check = await internalFetch(new URL(read ? '/api/v1/admin/me' : '/api/v1/auth/admin-access', authUrl), {
        method: read ? 'GET' : 'POST', redirect: 'error', signal: AbortSignal.timeout(3000),
        headers: { cookie: 'fc_access=' + encodeURIComponent(access),
          origin: req.get('origin') ?? '', 'x-csrf-token': req.get('x-csrf-token') ?? '' }
      });
      await check.body?.cancel();
    } catch {
      return sendError(res, 503, 'AUTH_UNAVAILABLE', 'Authorization temporarily unavailable.');
    }
    if (check.status === 401) return sendError(res, 401, 'UNAUTHORIZED', 'Authentication required.');
    if (check.status === 403) return sendError(res, 403, 'FORBIDDEN', 'Admin authorization required.');
    if (check.status !== (read ? 200 : 204)) return sendError(res, 503, 'AUTH_UNAVAILABLE', 'Authorization temporarily unavailable.');
    next();
  };
}

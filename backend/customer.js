import { internalFetch, upstreamFailure } from './context.js';
import cookieParser from 'cookie-parser';
import { sendError } from './errors.js';

export function requireCustomer(authUrl) {
  return [cookieParser(), async (req, res, next) => {
    const access = req.cookies.fc_access;
    if (!access) return sendError(res, 401, 'UNAUTHORIZED', 'Sign in to continue.');

    const read = ['GET', 'HEAD'].includes(req.method);
    const path = read ? '/api/v1/auth/me' : '/api/v1/auth/customer-access';
    req.customerHeaders = {
      cookie: 'fc_access=' + encodeURIComponent(access),
      origin: req.get('origin') || '',
      'x-csrf-token': req.get('x-csrf-token') || ''
    };
    let status;
    try {
      const response = await internalFetch(new URL(path, authUrl), {
        method: read ? 'GET' : 'POST', headers: req.customerHeaders,
        signal: AbortSignal.timeout(3000), redirect: 'error'
      }, 'Customer authentication');
      status = response.status;
      if (response.status === 401 || response.status === 403) {
        return sendError(res, response.status, 'ACCESS_DENIED', 'Access denied. Please sign in again.');
      }
      if (!response.ok) throw new Error();
      req.customerId = (await response.json()).user.id;
      if (!req.customerId) throw new Error();
    } catch (error) {
      upstreamFailure('auth', error, status);
      return sendError(res, 503, 'AUTH_UNAVAILABLE', 'Authentication temporarily unavailable.');
    }
    next();
  }];
}

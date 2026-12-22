import express from 'express';
import cookieParser from 'cookie-parser';
import { authRateLimiter } from './rate-limit.js';
import { activeProfile, changeSession, login, register } from './service.js';
import { accessSeconds, accessTokens, csrfFor } from './tokens.js';
import { sendError } from '../errors.js';

function credentials(body, signup) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const allowed = signup ? ['email', 'password', 'name'] : ['email', 'password'];
  if (Object.keys(body).some(key => !allowed.includes(key))) return null;
  const email = typeof body.email === 'string' && body.email.trim().toLowerCase();
  const password = body.password;
  if (!email || email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  if (typeof password !== 'string' || !password.length || Buffer.byteLength(password) > 256) return null;
  if (!signup) return { email, password };
  const name = typeof body.name === 'string' && body.name.trim();
  if (!name || name.length > 100 || [...password].length < 15) return null;
  return { email, password, name };
}

export function authRouter({ db, privateKey, origin, redis, rateLimitKey, rateLimitOptions }) {
  const router = express.Router();
  const tokens = accessTokens(privateKey);
  const cookies = { httpOnly: true, sameSite: 'lax', secure: new URL(origin).protocol === 'https:', path: '/' };
  const refreshCookies = { ...cookies, path: '/api/v1/auth' };
  const csrfCookies = { ...cookies, httpOnly: false };
  const unauthorized = res => sendError(res, 401, 'UNAUTHORIZED', 'Authentication required.');
  const limit = authRateLimiter(redis, rateLimitKey || privateKey.export({ type: 'pkcs8', format: 'der' }), rateLimitOptions);

  async function issue(res, session, status) {
    const access = await tokens.sign(session.user, session.familyId, csrfFor(session.refresh));
    const maxAge = session.expiresAt.getTime() - Date.now();
    res.cookie('fc_access', access, { ...cookies, maxAge: accessSeconds * 1000 });
    res.cookie('fc_refresh', session.refresh, { ...refreshCookies, maxAge });
    res.cookie('fc_csrf', csrfFor(session.refresh), { ...csrfCookies, maxAge });
    res.status(status).json({ user: session.user });
  }

  router.use(cookieParser());
  router.use((req, res, next) => {
    if (req.method === 'POST' && req.get('origin') !== origin) {
      return sendError(res, 403, 'INVALID_ORIGIN', 'Trusted origin required.');
    }
    next();
  });

  for (const action of ['register', 'login']) {
    const signup = action === 'register';
    router.post('/auth/' + action, limit(action, 'ip'), express.json({ limit: '4kb' }), (req, res, next) => {
      req.credentials = credentials(req.body, signup);
      if (!req.credentials) return sendError(res, 400, 'INVALID_INPUT', 'Invalid account details.');
      next();
    }, limit(action, 'account'), async (req, res) => {
      try {
        const session = signup ? await register(db, req.credentials) : await login(db, req.credentials);
        if (!session) return unauthorized(res);
        await issue(res, session, signup ? 201 : 200);
      } catch (error) {
        if (signup && error.code === 'P2002') return sendError(res, 409, 'EMAIL_TAKEN', 'Email already registered.');
        throw error;
      }
    });
  }

  for (const action of ['refresh', 'logout']) {
    router.post('/auth/' + action, async (req, res) => {
      const refresh = req.cookies.fc_refresh;
      if (typeof refresh !== 'string' || !/^[\w-]{43}$/.test(refresh)) return unauthorized(res);
      if (req.get('x-csrf-token') !== csrfFor(refresh)) {
        return sendError(res, 403, 'INVALID_CSRF', 'CSRF token required.');
      }
      const session = await changeSession(db, refresh, action);
      if (action === 'refresh') {
        if (!session) return unauthorized(res);
        return issue(res, session, 200);
      }
      res.clearCookie('fc_access', cookies);
      res.clearCookie('fc_refresh', refreshCookies);
      res.clearCookie('fc_csrf', csrfCookies);
      res.sendStatus(204);
    });
  }

  async function authenticated(req, res, next) {
    let claims;
    try {
      claims = await tokens.verify(req.cookies.fc_access);
    } catch {
      return unauthorized(res);
    }
    req.sessionCsrf = claims.csrf;
    req.user = await activeProfile(db, claims);
    if (!req.user) return unauthorized(res);
    next();
  }

  router.get('/auth/me', authenticated, (req, res) => res.json({ user: req.user }));
  function requireSessionCsrf(req, res, next) {
    if (!req.sessionCsrf || req.get('x-csrf-token') !== req.sessionCsrf) {
      return sendError(res, 403, 'INVALID_CSRF', 'Session CSRF token required.');
    }
    next();
  }
  router.post(['/auth/cart-access', '/auth/customer-access'], authenticated, requireSessionCsrf, (req, res) => {
    res.json({ user: { id: req.user.id } });
  });
  router.post('/auth/admin-access', authenticated, requireSessionCsrf, (req, res) => {
    if (req.user.role !== 'ADMIN') return sendError(res, 403, 'FORBIDDEN', 'Administrator access required.');
    res.sendStatus(204);
  });
  router.get('/admin/me', authenticated, (req, res) => {
    if (req.user.role !== 'ADMIN') return sendError(res, 403, 'FORBIDDEN', 'Administrator access required.');
    res.json({ user: req.user });
  });
  return express.Router().use('/api/v1', router);
}

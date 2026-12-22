import { redisOperation } from '../storage-telemetry.js';
import { createHmac } from 'node:crypto';
import { resolve } from 'node:path';
import { ipKeyGenerator } from 'express-rate-limit';
import { createClient } from 'redis';
import { sendError } from '../errors.js';

const defaults = {
  login: { ip: 60, account: 10 },
  register: { ip: 20, account: 5 }
};

// A single Redis script owns counter creation, expiration and admission.
const admit = `
local count = tonumber(redis.call('GET', KEYS[1]) or '0')
if count >= tonumber(ARGV[1]) then
  return math.max(1, redis.call('PTTL', KEYS[1]))
end
if redis.call('INCR', KEYS[1]) == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[2])
end
return 0
`;

export function authRedis(env = process.env) {
  if (env.NODE_ENV === 'production' && !env.AUTH_REDIS_URL) {
    throw new Error('AUTH_REDIS_URL is required in production.');
  }
  const client = createClient({
    ...(env.AUTH_REDIS_URL ? { url: env.AUTH_REDIS_URL } : {}),
    socket: { connectTimeout: 2000, ...(!env.AUTH_REDIS_URL && {
      path: resolve(env.AUTH_REDIS_SOCKET || '.local-redis/cart.sock')
    }) },
    disableOfflineQueue: true
  });
  client.on('error', () => {}); // Requests fail closed and readiness reports the outage.
  return client;
}

export function authRateLimiter(client, secret, { windowMs = 900_000, limits = defaults } = {}) {
  if (!client || !secret) throw new Error('Auth rate limiting requires Redis and a shared key.');
  return (operation, scope) => async (req, res, next) => {
    const identifier = scope === 'account' ? req.credentials.email :
      ipKeyGenerator(req.ip.replace(/^::ffff:(?=\d+\.)/i, ''));
    const digest = createHmac('sha256', secret).update('flash-auth-limit-v1:' + identifier).digest('hex');
    const key = 'auth-rate:' + operation + ':' + scope + ':' + digest;
    let wait;
    try {
      wait = await redisOperation('rate_limit', () => client.withAbortSignal(AbortSignal.timeout(1000)).eval(admit, {
        keys: [key], arguments: [String(limits[operation][scope]), String(windowMs)]
      }));
    } catch {
      console.warn(JSON.stringify({ event: 'auth_rate_limit_unavailable', operation, scope, requestId: res.locals.requestId }));
      res.set('Retry-After', '1');
      return sendError(res, 503, 'AUTH_UNAVAILABLE', 'Authentication temporarily unavailable.');
    }
    if (wait > 0) {
      console.warn(JSON.stringify({ event: 'auth_rate_limited', operation, scope, requestId: res.locals.requestId }));
      res.set('Retry-After', String(Math.ceil(wait / 1000)));
      return sendError(res, 429, 'RATE_LIMITED', 'Try again later.');
    }
    next();
  };
}

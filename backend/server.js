import { authRedis } from './auth/rate-limit.js';
import { serve } from './runtime.js';
import { createPrivateKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { authRouter } from './auth/router.js';
import { createApp } from './app.js';
import { readPort } from './config.js';

import { connectDatabase, databaseReady } from './database.js';

const host = process.env.BIND_HOST || '127.0.0.1';
const port = readPort(process.env.PORT);

const db = connectDatabase(process.env.DATABASE_URL);
const privateKey = createPrivateKey(readFileSync(process.env.AUTH_SIGNING_KEY_FILE || '.local-postgres/auth-signing.pem'));
const origin = process.env.APP_ORIGIN || `http://${host}:${port}`;
if (process.env.REQUIRE_HTTPS === '1' && new URL(origin).protocol !== 'https:') {
  throw new Error('Production APP_ORIGIN must use HTTPS.');
}
const redis = authRedis();
const rateLimitKey = process.env.AUTH_RATE_LIMIT_KEY_FILE ?
  readFileSync(process.env.AUTH_RATE_LIMIT_KEY_FILE) : undefined;
if (process.env.NODE_ENV === 'production' && !rateLimitKey?.length) {
  throw new Error('AUTH_RATE_LIMIT_KEY_FILE is required in production.');
}
redis.connect().catch(() => {});
const routes = authRouter({ db, privateKey, origin, redis, rateLimitKey });
serve(createApp({ isReady: () => redis.isReady && databaseReady(db), routes }), port, null, async () => {
  if (redis.isOpen) redis.destroy();
  await db.$disconnect();
});

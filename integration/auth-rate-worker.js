import { createPrivateKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { authRedis } from '../backend/auth/rate-limit.js';
import { authRouter } from '../backend/auth/router.js';
import { createApp } from '../backend/app.js';
import { testDatabase } from './fixtures.js';

const redis = authRedis(process.env);
const db = testDatabase(process.env.DATABASE_URL);
await redis.connect();
const routes = authRouter({
  db, redis, origin: 'http://localhost:5173',
  privateKey: createPrivateKey(readFileSync(process.env.FIXTURE_AUTH_KEY)),
  rateLimitOptions: {
    windowMs: 5000,
    limits: { login: { ip: 8, account: 4 }, register: { ip: 2, account: 1 } }
  }
});
const server = createApp({ routes, trustedProxies: '127.0.0.1' }).listen(0, '127.0.0.1', () => {
  process.send(server.address().port);
});
process.on('SIGTERM', () => server.close(async () => {
  redis.destroy();
  await db.$disconnect();
  process.disconnect();
}));

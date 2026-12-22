import { redisFixture } from './redis-fixture.js';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { before, after, test } from 'node:test';
import { SignJWT } from 'jose';
import { authRouter } from '../backend/auth/router.js';
import { createApp } from '../backend/app.js';
import { testDatabase } from './fixtures.js';
import { digest } from '../backend/auth/tokens.js';

const db = testDatabase(process.env.DATABASE_URL);
const origin = 'http://127.0.0.1:3000';
const { privateKey } = generateKeyPairSync('ed25519');
let server;
let base;

let redis;

before(async () => {
  redis = await redisFixture();
  const [target] = await db.$queryRaw`SELECT current_database() AS name, current_user AS login`;
  assert.deepEqual(target, { name: 'flash_auth_test', login: 'fc_auth' });
  server = createApp({ routes: authRouter({ db, privateKey, origin, redis: redis.client }) }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  base = `http://127.0.0.1:${server.address().port}/api/v1`;
});

after(async () => {
  await redis?.close();
  if (server) await new Promise(resolve => server.close(resolve));
  await db.$disconnect();
});

function request(path, { method = 'POST', body, jar = {}, headers } = {}) {
  return fetch(base + path, { method, headers: {
    origin, 'content-type': 'application/json', 'x-csrf-token': jar.fc_csrf ?? '',
    cookie: Object.entries(jar).map(([k,v]) => k + '=' + v).join('; '), ...headers
  }, body: body && JSON.stringify(body) });
}

function cookies(response) {
  return Object.fromEntries(response.headers.getSetCookie().map(line => line.split(';')[0].split('=')));
}

async function signup() {
  const email = randomUUID() + '@example.test';
  const password = randomUUID();
  const body = { name: 'Test shopper', email: email.toUpperCase(), password };
  const response = await request('/auth/register', { body });
  assert.equal(response.status, 201);
  const { user } = await response.json();
  assert.deepEqual(user, { id: user.id, email, name: body.name, role: 'CUSTOMER' });
  return { user, email, password, body, jar: cookies(response), response };
}

test('registration creates safe profile, password hash and digested session atomically', async () => {
  const { user, body, jar, response } = await signup();
  const stored = await db.user.findUniqueOrThrow({ where: { id: user.id }, include: { sessions: true } });
  assert.match(stored.passwordHash, /^\$argon2id\$/);
  assert.equal(stored.sessions[0].digest, digest(jar.fc_refresh));
  for (const line of response.headers.getSetCookie().filter(v => !v.startsWith('fc_csrf'))) {
    assert.match(line, /HttpOnly/i);
    assert.match(line, /SameSite=Lax/i);
  }
  assert.equal((await request('/auth/register', { body })).status, 409);
  assert.equal((await request('/auth/register', { body: { ...body, role: 'ADMIN' } })).status, 400);
  assert.equal((await request('/auth/register', { body: { ...body, password: 'short' } })).status, 400);
});

test('login, own profile, current admin role, expiry and logout', async () => {
  const { user, email, password, jar: original } = await signup();
  const response = await request('/auth/login', { body: { email, password } });
  assert.equal(response.status, 200);
  const jar = cookies(response);
  assert.notEqual(jar.fc_refresh, original.fc_refresh);
  const get = path => request(path, { method: 'GET', jar });
  assert.deepEqual(await (await get('/auth/me?userId=' + randomUUID())).json(), { user });
  assert.equal((await get('/admin/me')).status, 403);
  await db.user.update({ where: { id: user.id }, data: { role: 'ADMIN' } });
  assert.equal((await get('/admin/me')).status, 200);
  for (const emailInput of [email, randomUUID() + '@example.test']) {
    assert.equal((await request('/auth/login', { body: { email: emailInput, password: 'wrong' } })).status, 401);
  }
  const current = await db.refreshSession.findUniqueOrThrow({ where: { digest: digest(jar.fc_refresh) } });
  const expired = await new SignJWT({ sid: current.familyId }).setSubject(user.id)
    .setIssuer('flash-commerce-auth').setAudience('flash-commerce-api')
    .setProtectedHeader({ alg: 'EdDSA' }).setExpirationTime(1).sign(privateKey);
  assert.equal((await request('/auth/me', { method: 'GET', jar: { fc_access: expired } })).status, 401);
  assert.equal((await request('/auth/me', { method: 'GET', jar: { fc_access: 'invalid' } })).status, 401);
  const logout = await request('/auth/logout', { jar });
  assert.equal(logout.status, 204);
  assert.equal(logout.headers.getSetCookie().length, 3);
  assert.equal((await get('/auth/me')).status, 401);
  assert.equal((await request('/auth/refresh', { jar })).status, 401);
  assert.equal((await request('/auth/me', { method: 'GET', jar: original })).status, 200);
});

test('rotation issues a successor and replay revokes that family', async () => {
  const { jar } = await signup();
  const rotated = await request('/auth/refresh', { jar });
  assert.equal(rotated.status, 200);
  const next = cookies(rotated);
  assert.notEqual(next.fc_refresh, jar.fc_refresh);
  assert.notEqual(next.fc_access, jar.fc_access);
  assert.equal((await request('/auth/me', { method: 'GET', jar: next })).status, 200);
  assert.equal((await request('/auth/refresh', { jar })).status, 401);
  assert.equal((await request('/auth/refresh', { jar: next })).status, 401);
  assert.equal((await request('/auth/me', { method: 'GET', jar: next })).status, 401);
});

test('simultaneous refreshes cannot leave a usable successor after replay', async () => {
  const { jar } = await signup();
  const results = await Promise.all([request('/auth/refresh', { jar }), request('/auth/refresh', { jar })]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 401]);
  assert.equal((await request('/auth/refresh', { jar: cookies(results.find(r => r.ok)) })).status, 401);
});

test('cross-origin and missing CSRF requests fail without consuming the token', async () => {
  const { jar } = await signup();
  assert.equal((await request('/auth/refresh', { jar, headers: { origin: 'https://other.example' } })).status, 403);
  assert.equal((await request('/auth/logout', { jar, headers: { 'x-csrf-token': '' } })).status, 403);
  assert.equal((await request('/auth/refresh', { jar })).status, 200);
});

test('expired refresh is rejected and repeated account attempts are limited', async () => {
  const { email, jar } = await signup();
  await db.refreshSession.update({ where: { digest: digest(jar.fc_refresh) }, data: { expiresAt: new Date(0) } });
  assert.equal((await request('/auth/refresh', { jar })).status, 401);
  for (let n = 0; n < 10; n++) {
    assert.equal((await request('/auth/login', { body: { email, password: 'wrong' } })).status, 401);
  }
  assert.equal((await request('/auth/login', { body: { email, password: 'wrong' } })).status, 429);
});

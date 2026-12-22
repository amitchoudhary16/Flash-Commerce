import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { redisFixture } from './redis-fixture.js';

test('independent Auth processes enforce shared limits through contention, Redis restart and expiry', async t => {
  const redis = await redisFixture();
  t.after(() => redis.close());
  const dir = await mkdtemp('/tmp/flash-auth-rate-');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const keyFile = join(dir, 'signing.pem');
  const { privateKey } = generateKeyPairSync('ed25519');
  await writeFile(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  async function start() {
    const proc = fork(new URL('./auth-rate-worker.js', import.meta.url), [], {
      execArgv: [], env: { ...process.env, AUTH_REDIS_URL: '', AUTH_REDIS_SOCKET: redis.client.options.socket.path, FIXTURE_AUTH_KEY: keyFile }
    });
    const exited = once(proc, 'exit');
    t.after(async () => {
      proc.kill('SIGTERM');
      await exited;
    });
    const [port] = await Promise.race([
      once(proc, 'message'),
      exited.then(([code]) => { throw new Error('Auth worker exited early: ' + code); })
    ]);
    return port;
  }
  const ports = await Promise.all([start(), start()]);
  async function request(worker, ip, path, body) {
    return fetch('http://127.0.0.1:' + ports[worker] + '/api/v1/auth/' + path, {
      method: 'POST', body: JSON.stringify(body), headers: {
        'content-type': 'application/json', origin: 'http://localhost:5173', 'x-forwarded-for': ip
      }
    });
  }
  const email = randomUUID() + '@example.test';
  const password = randomUUID();
  assert.equal((await request(0, '192.0.2.1', 'register', { email, password, name: 'Rate test' })).status, 201);
  assert.equal((await request(1, '192.0.2.2', 'register', {
    email: ' ' + email.toUpperCase() + ' ', password, name: 'Rate test'
  })).status, 429);
  assert.equal((await request(1, '192.0.2.1', 'register', {
    email: randomUUID() + '@example.test', password, name: 'Rate test'
  })).status, 201);
  assert.equal((await request(0, '192.0.2.1', 'register', {
    email: randomUUID() + '@example.test', password, name: 'Rate test'
  })).status, 429);

  const ipBatch = await Promise.all(Array.from({ length: 12 }, (_, i) =>
    request(i % 2, '2001:db8:aa:1::' + (i + 1), 'login', {
      email: randomUUID() + '@example.test', password: 'incorrect'
    })));
  assert.equal(ipBatch.filter(response => response.status === 401).length, 8);
  assert.equal(ipBatch.filter(response => response.status === 429).length, 4);

  const accountBatch = await Promise.all(Array.from({ length: 12 }, (_, i) =>
    request(i % 2, '198.51.100.' + (i + 1), 'login', {
      email: i % 2 ? ' ' + email.toUpperCase() + ' ' : email, password: 'incorrect'
    })));
  assert.equal(accountBatch.filter(response => response.status === 401).length, 4);
  assert.equal(accountBatch.filter(response => response.status === 429 && Number(response.headers.get('Retry-After')) > 0).length, 8);

  const login = () => request(0, '192.0.2.5', 'login', { email, password });
  await redis.stop();
  assert.equal((await login()).status, 503);
  await redis.start();
  let response;
  for (let i = 0; i < 50; i++) {
    response = await login();
    if (response.status !== 503) break;
    await delay(30);
  }
  assert.equal(response.status, 429, 'AOF preserved the active counter');
  await delay(Number(response.headers.get('Retry-After')) * 1000 + 100);
  assert.equal((await login()).status, 200);
});

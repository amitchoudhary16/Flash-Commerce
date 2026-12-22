import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import { createApp } from '../app.js';
import { readPort } from '../config.js';

async function start(t, options) {
  const server = createApp(options).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

async function checkError(response, status, code, message) {
  assert.equal(response.status, status);
  assert.match(response.headers.get('content-type'), /application\/json/);
  const requestId = response.headers.get('x-request-id');
  assert.ok(requestId);
  assert.deepEqual(await response.json(), { code, message, requestId });
}

test('live and ready report fresh JSON with distinct server-generated IDs', async t => {
  const url = await start(t);
  const ids = new Set();
  for (const status of ['live', 'ready']) {
    const response = await fetch(`${url}/health/${status}`, {
      headers: { 'X-Request-Id': 'client-value' }
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status });
    assert.equal(response.headers.get('cache-control'), 'no-store');
    const id = response.headers.get('x-request-id');
    assert.match(id, /^[0-9a-f-]{36}$/);
    ids.add(id);
  }
  assert.equal(ids.size, 2);
});

test('unknown route uses the JSON error envelope', async t => {
  const url = await start(t);
  await checkError(await fetch(`${url}/missing`), 404, 'NOT_FOUND', 'Route not found.');
});

test('an unavailable dependency affects readiness only', async t => {
  const url = await start(t, { isReady: () => false });
  await checkError(await fetch(`${url}/health/ready`), 503, 'NOT_READY', 'Service temporarily unavailable.');
  assert.equal((await fetch(`${url}/health/live`)).status, 200);
});

test('unexpected probe failure yields a sanitized 500 and correlated log', async t => {
  const log = t.mock.method(console, 'error', () => {});
  const url = await start(t, {
    isReady: async () => { throw new Error('private diagnostic'); }
  });
  const response = await fetch(`${url}/health/ready`);
  await checkError(response, 500, 'INTERNAL_ERROR', 'Internal server error.');
  assert.deepEqual(JSON.parse(log.mock.calls[0].arguments[0]), {
    event: 'request_failed', requestId: response.headers.get('x-request-id'), kind: 'unclassified'
  });
});

test('port configuration uses a local default and accepts the boundary values', () => {
  assert.equal(readPort(), 3000);
  for (const value of ['1', '3100', '65535']) {
    assert.equal(readPort(value), Number(value));
  }
});

test('invalid port configuration fails before the listener starts', () => {
  for (const value of ['', '0', '-2', '65536', '3.5', '1e3', 'abc']) {
    assert.throws(() => readPort(value), /PORT must be a whole number/);
  }
});

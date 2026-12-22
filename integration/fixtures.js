import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { connectDatabase } from '../backend/database.js';

export function testDatabase(connectionString) {
  const url = new URL(connectionString);
  const owner = { fc_auth: 'auth', fc_product: 'product', fc_checkout: 'checkout' }[url.username];
  if (!owner) throw new Error('Expected a commerce runtime role.');
  url.pathname = '/flash_' + owner + '_test';
  return connectDatabase(url.href);
}

export async function listen(servers, app) {
  const server = app.listen(0, '127.0.0.1');
  servers.push(server);
  await once(server, 'listening');
  return 'http://127.0.0.1:' + server.address().port;
}

export async function shopper(authUrl, origin) {
  const response = await fetch(authUrl + '/api/v1/auth/register', { method: 'POST',
    headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Test shopper', email: randomUUID() + '@example.test', password: randomUUID() })
  });
  assert.equal(response.status, 201);
  const jar = Object.fromEntries(response.headers.getSetCookie().map(v => v.split(';')[0].split('=')));
  return { id: (await response.json()).user.id,
    headers: { cookie: 'fc_access=' + jar.fc_access, 'x-csrf-token': jar.fc_csrf, origin } };
}

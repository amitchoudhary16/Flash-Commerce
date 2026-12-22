import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { redisFixture } from './redis-fixture.js';
import { authRouter } from '../backend/auth/router.js';
import { createApp } from '../backend/app.js';
import { listen, shopper, testDatabase } from './fixtures.js';
import { productRouter } from '../backend/product/router.js';
import { cartRouter } from '../backend/cart/router.js';
import { cartTTL } from '../backend/cart/store.js';

const authDb = testDatabase(process.env.DATABASE_URL);
const productDb = testDatabase(process.env.PRODUCT_DATABASE_URL);
const origin = 'http://127.0.0.1:5173';
const servers = [];
let redis, cartUrl, alice, bob, productId;

before(async () => {
  redis = await redisFixture();
  const { privateKey } = generateKeyPairSync('ed25519');
  const authUrl = await listen(servers, createApp({ routes: authRouter({ db: authDb, privateKey, origin, redis: redis.client }) }));
  const productUrl = await listen(servers, createApp({ routes: productRouter({ db: productDb, authUrl, serviceToken: randomUUID() }) }));
  cartUrl = await listen(servers, createApp({ routes: cartRouter({ client: redis.client, authUrl, productUrl }) }));
  alice = await shopper(authUrl, origin);
  bob = await shopper(authUrl, origin);
  const category = await productDb.category.create({ data: { name: 'Cart fixtures', slug: randomUUID() } });
  productId = (await productDb.product.create({ data: { title: 'Pencil', price: '19.99', categoryId: category.id } })).id;
});

after(async () => {
  await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
  await redis?.close();
  await Promise.all([authDb.$disconnect(), productDb.$disconnect()]);
});

async function cart(method, suffix = '', body, headers = alice.headers) {
  return fetch(cartUrl + '/api/v1/cart' + suffix, { method, headers: { ...headers, 'content-type': 'application/json' },
    body: body && JSON.stringify(body) });
}
const add = quantity => cart('POST', '/items', { productId, quantity });
const items = async (method = 'GET') => (await (await cart(method)).json()).items;

test('session ownership, CSRF and trusted product validation', async () => {
  assert.equal((await cart('GET', '', undefined, {})).status, 401);
  for (const headers of [{ ...alice.headers, origin: 'https://other.example' },
    { ...alice.headers, 'x-csrf-token': '' }]) {
    assert.equal((await cart('POST', '/items', { productId, quantity: 1 }, headers)).status, 403);
  }
  for (const quantity of [0, -1, 100, 2.5, '2']) assert.equal((await add(quantity)).status, 400);
  assert.equal((await cart('POST', '/items', { productId, quantity: 1, userId: bob.id })).status, 400);
  assert.equal((await cart('POST', '/items', { productId: randomUUID(), quantity: 1 })).status, 409);
  await add(2);
  assert.deepEqual((await (await cart('GET', '', undefined, bob.headers)).json()).items, []);
});

test('concurrent adds, exact updates, quantity cap, remove and clear', async () => {
  await cart('DELETE');
  const responses = await Promise.all(Array.from({ length: 5 }, () => add(1)));
  assert.ok(responses.every(r => r.status === 200));
  const initial = await (await cart('GET')).json();
  assert.deepEqual(initial.items, [{ productId, quantity: 5 }]);
  const updated = await (await cart('PUT', '/items/' + productId, { quantity: 99 })).json();
  assert.notEqual(updated.version, initial.version);
  assert.equal((await add(1)).status, 409);
  assert.deepEqual(await items(), [{ productId, quantity: 99 }]);
  assert.equal((await cart('DELETE', '/items/' + productId)).status, 200);
  assert.equal((await cart('PUT', '/items/' + productId, { quantity: 2 })).status, 409);
  await add(1);
  assert.deepEqual(await items('DELETE'), []);
});

test('checkout can only clear the version that was ordered', async () => {
  await cart('DELETE');
  const first = await add(1);
  const second = await add(2);
  const clear = response => cart('DELETE', '', undefined, { ...alice.headers, 'if-match': response.headers.get('etag') });
  assert.equal((await clear(first)).status, 412);
  assert.deepEqual(await items(), [{ productId, quantity: 3 }]);
  assert.equal((await clear(second)).status, 200);
  assert.deepEqual(await items(), []);
});

test('cart has a sliding expiry and reads empty after Redis expires it', async () => {
  await add(1);
  const key = 'cart:' + alice.id;
  await redis.client.expire(key, 10);
  await cart('GET');
  assert.ok(await redis.client.ttl(key) >= cartTTL - 1);
  await redis.client.pExpire(key, 10);
  await delay(50);
  assert.deepEqual(await items(), []);
});

test('storage outage is explicit and persisted cart survives Redis restart', async () => {
  await cart('DELETE');
  await add(3);
  await redis.stop();
  assert.equal((await cart('GET')).status, 503);
  assert.equal((await add(1)).status, 503);
  const ready = once(redis.client, 'ready');
  await redis.start();
  await ready;
  assert.deepEqual(await items(), [{ productId, quantity: 3 }]);
});

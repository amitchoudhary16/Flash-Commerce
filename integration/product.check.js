import { redisFixture } from './redis-fixture.js';
import assert from 'node:assert/strict';
import { randomUUID, generateKeyPairSync } from 'node:crypto';
import { before, after, test } from 'node:test';
import { authRouter } from '../backend/auth/router.js';
import { createApp } from '../backend/app.js';
import { listen, testDatabase } from './fixtures.js';
import { productRouter } from '../backend/product/router.js';

const authDb = testDatabase(process.env.DATABASE_URL);
const db = testDatabase(process.env.PRODUCT_DATABASE_URL);
const origin = 'http://127.0.0.1:3000';
const secret = randomUUID();
const servers = [];
let base, authUrl, admin, customer;

async function signup() {
  const res = await fetch(authUrl + '/api/v1/auth/register', {
    method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Product test', email: randomUUID() + '@example.test', password: randomUUID() })
  });
  assert.equal(res.status, 201);
  const jar = Object.fromEntries(res.headers.getSetCookie().map(cookie => cookie.split(';')[0].split('=')));
  return { user: (await res.json()).user, headers: {
    cookie: 'fc_access=' + jar.fc_access, 'x-csrf-token': jar.fc_csrf, origin
  } };
}

let redis;

before(async () => {
  redis = await redisFixture();
  for (const [client, login] of [[authDb, 'fc_auth'], [db, 'fc_product']]) {
    const [target] = await client.$queryRaw`SELECT current_database() AS db, current_user AS login`;
    assert.deepEqual(target, { db: 'flash_' + login.slice(3) + '_test', login });
  }
  const { privateKey } = generateKeyPairSync('ed25519');
  authUrl = await listen(servers, createApp({ routes: authRouter({ db: authDb, origin, privateKey, redis: redis.client }) }));
  base = await listen(servers, createApp({ routes: productRouter({ db, authUrl, serviceToken: secret }) }));
  admin = await signup();
  customer = await signup();
  await authDb.user.update({ where: { id: admin.user.id }, data: { role: 'ADMIN' } });
});

after(async () => {
  await redis?.close();
  await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
  await Promise.all([db.$disconnect(), authDb.$disconnect()]);
});

function api(path, method = 'GET', body, headers = admin.headers) {
  return fetch(base + '/api/v1' + path, { method, headers: { ...headers, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body) });
}

async function result(response, status) {
  const res = await response;
  assert.equal(res.status, status);
  return res.json();
}

function category() {
  return result(api('/admin/categories', 'POST', { name: 'Audio', slug: randomUUID() }), 201);
}

function product(c, title = 'Headset', price = '199.99', description = null) {
  return result(api('/admin/products', 'POST', { categoryId: c.id, title, price, description }), 201);
}

function quote(ids, token = secret) {
  return fetch(base + '/internal/products/quote', { method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ productIds: ids }) });
}

test('current admin role, trusted origin and session CSRF are required for mutations', async () => {
  const payload = { name: 'Protected', slug: randomUUID() };
  for (const [headers, status] of [[{},401], [customer.headers,403],
    [{ ...admin.headers, origin: 'https://other.example' },403],
    [{ ...admin.headers, 'x-csrf-token': customer.headers['x-csrf-token'] },403]]) {
    assert.equal((await api('/admin/categories', 'POST', payload, headers)).status, status);
  }
  assert.equal(await db.category.count({ where: { slug: payload.slug } }), 0);
  assert.equal((await api('/categories', 'GET', undefined, {})).status, 200);
});

test('admin CRUD, category conflict, retirement and authoritative quotes', async () => {
  const c = await category();
  const item = await product(c);
  const other = await category();
  assert.equal((await api('/admin/categories', 'POST', { name: 'Again', slug: c.slug })).status, 409);
  assert.equal((await api('/admin/categories/' + c.id, 'DELETE')).status, 409);
  assert.equal((await result(api('/admin/categories/' + c.id, 'PATCH', { name: 'Sound' }), 200)).name, 'Sound');
  const patch = { price: '249.95', categoryId: other.id };
  assert.equal((await result(api('/admin/products/' + item.id, 'PATCH', patch), 200)).price, patch.price);
  const detail = await result(api('/products/' + item.id, 'GET', undefined, {}), 200);
  assert.equal(detail.category.id, other.id);
  assert.equal((await quote([item.id], 'wrong')).status, 401);
  assert.equal((await result(quote([item.id]), 200)).items[0].price, patch.price);
  assert.equal((await api('/admin/categories/' + c.id, 'DELETE')).status, 204);
  assert.equal((await api('/admin/products/' + item.id, 'PATCH', { categoryId: c.id })).status, 409);
  assert.equal((await api('/admin/products/' + item.id, 'DELETE')).status, 204);
  assert.equal((await api('/products/' + item.id)).status, 404);
  assert.equal((await quote([item.id])).status, 409);
  assert.equal((await result(api('/products?category=' + other.slug), 200)).items.length, 0);
  assert.equal((await api('/admin/categories/' + other.id, 'DELETE')).status, 204);
  assert.ok(!(await result(api('/categories'), 200)).items.some(row => row.id === c.id));
  assert.ok((await db.product.findUniqueOrThrow({ where: { id: item.id } })).retiredAt);
});

test('combined literal search, category, numeric bounds, sorts and keyset pages', async () => {
  const c = await category();
  const a = await product(c, 'Alpha', '10', 'WIRELESS 100%');
  const b = await product(c, 'Wireless Beta', '9.99');
  const d = await product(c, 'Wireless Delta', '10');
  await product(c, 'Wireless Extra', '10.01');
  await product(c, 'Unrelated', '10');
  const prefix = '/products?q=wireless&category=' + c.slug + '&minPrice=9.99&maxPrice=10';
  const orders = {
    'price-asc': [b.id, ...[a.id, d.id].sort()],
    'price-desc': [...[a.id, d.id].sort(), b.id],
    'name-asc': [a.id, b.id, d.id], 'name-desc': [d.id, b.id, a.id]
  };
  for (const [sort, expected] of Object.entries(orders)) {
    const path = prefix + '&limit=1&sort=' + sort;
    let cursor = null;
    for (const expectedId of expected) {
      const page = await result(api(path + (cursor ? '&cursor=' + cursor : ''), 'GET', undefined, {}), 200);
      assert.deepEqual(page.items.map(row => row.id), [expectedId]);
      cursor = page.nextCursor;
    }
    assert.equal(cursor, null);
  }
  const literal = await result(api('/products?category=' + c.slug + '&q=%25'), 200);
  assert.deepEqual(literal.items.map(row => row.id), [a.id]);
  const page = await result(api(prefix + '&limit=1'), 200);
  assert.equal((await api('/products?cursor=' + page.nextCursor)).status, 400);
});

test('invalid fields, prices, cursors and unbounded pages are rejected', async () => {
  const c = await category();
  const data = { title: 'Example', price: '10', categoryId: c.id };
  for (const patch of [{ price: '-1' }, { price: '1.005' }, { stock: 1 }, { categoryId: 'bad' },
    { imageUrl: 'javascript:void(0)' }, { title: '' }]) {
    assert.equal((await api('/admin/products', 'POST', { ...data, ...patch })).status, 400);
  }
  for (const query of ['sort=no', 'limit=0', 'limit=51', 'cursor=???', 'minPrice=5&maxPrice=1', 'q=x&q=y']) {
    assert.equal((await api('/products?' + query)).status, 400);
  }
});

test('adding a product and retiring its category cannot both succeed concurrently', async () => {
  const c = await category();
  const [add, retire] = await Promise.all([
    api('/admin/products', 'POST', { categoryId: c.id, title: 'Race', price: '1' }),
    api('/admin/categories/' + c.id, 'DELETE')
  ]);
  assert.ok((add.status === 201 && retire.status === 409) || (add.status === 409 && retire.status === 204));
  const row = await db.category.findUniqueOrThrow({ where: { id: c.id }, include: { products: true } });
  assert.equal(row.products.length, row.active ? 1 : 0);
});

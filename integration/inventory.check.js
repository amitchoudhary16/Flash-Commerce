import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, after, test } from 'node:test';
import { once } from 'node:events';
import { createApp } from '../backend/app.js';
import { inventoryRouter } from '../backend/inventory/router.js';
import { inventoryDatabase } from '../backend/inventory/database.js';
import { getStock, setStock, reserve, settle, validateStock, productCreated, lowStock } from '../backend/inventory/service.js';

const db = inventoryDatabase(process.env.INVENTORY_DATABASE_URL);
before(async () => {
  const [target] = await db.$queryRaw`SELECT current_database() AS db, current_user AS role`;
  assert.deepEqual(target, { db: 'flash_inventory_test', role: 'flash_inventory_test_runtime' });
});
after(() => db.$disconnect());

async function stock(onHand) {
  const id = randomUUID();
  await setStock(db, id, onHand, true);
  return id;
}

test('concurrent buyers cannot reserve more than the available quantity', async () => {
  const productId = await stock(2);
  const attempts = Array.from({ length: 8 }, () => reserve(db, randomUUID(), [{ productId, quantity: 1 }]));
  const results = await Promise.allSettled(attempts);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 2);
  for (const result of results.filter(r => r.status === 'rejected')) assert.equal(result.reason.status, 409);
  assert.deepEqual(await getStock(db, productId), { productId, onHand: 2, reserved: 2, available: 0 });
});

test('insufficient stock rejects the entire multi-product reservation', async () => {
  const a = await stock(4), b = await stock(1), id = randomUUID();
  const items = [{ productId: a, quantity: 2 }, { productId: b, quantity: 2 }];
  await assert.rejects(validateStock(db, items), { status: 409 });
  await assert.rejects(reserve(db, id, items), { status: 409 });
  assert.equal(await db.reservation.count({ where: { id } }), 0);
  assert.equal((await getStock(db, a)).available, 4);
});

test('reservation retries, payment confirmation and cancellation are idempotent', async () => {
  const productId = await stock(5), id = randomUUID();
  const items = [{ productId, quantity: 3 }];
  await Promise.all([reserve(db, id, items), reserve(db, id, items)]);
  await assert.rejects(reserve(db, id, [{ productId, quantity: 1 }]), { status: 409 });
  await assert.rejects(setStock(db, productId, 2, false), { status: 409 });
  await settle(db, id, 'COMMITTED');
  await settle(db, id, 'COMMITTED');
  assert.deepEqual(await getStock(db, productId), { productId, available: 2, reserved: 0, onHand: 2 });
  const cancelId = randomUUID();
  await reserve(db, cancelId, [{ productId, quantity: 2 }]);
  await settle(db, cancelId, 'CANCELLED');
  await settle(db, cancelId, 'CANCELLED');
  await assert.rejects(settle(db, cancelId, 'COMMITTED'), { status: 409 });
  assert.equal((await getStock(db, productId)).available, 2);
});

test('persisted deadline releases capacity and rejects a late payment', async () => {
  const productId = await stock(1), id = randomUUID();
  const items = [{ productId, quantity: 1 }];
  await reserve(db, id, items);
  await db.reservation.update({ where: { id }, data: { expiresAt: new Date(0) } });
  assert.equal((await reserve(db, id, items)).state, 'EXPIRED');
  await reserve(db, randomUUID(), items);
  await assert.rejects(settle(db, id, 'COMMITTED'), { status: 409 });
});

test('ProductCreated initializes once and low-stock uses available quantity', async () => {
  const productId = randomUUID();
  const event = { type: 'ProductCreated', version: 1, data: { productId } };
  await productCreated(db, event);
  await setStock(db, productId, 8, false);
  await productCreated(db, event);
  await reserve(db, randomUUID(), [{ productId, quantity: 7 }]);
  assert.deepEqual((await lowStock(db, 1)).find(row => row.productId === productId),
    { productId, onHand: 8, available: 1, reserved: 7 });
});

test('Express routes enforce credentials and accept payment confirmation', async t => {
  const token = randomUUID();
  const routes = inventoryRouter(db, { INVENTORY_SERVICE_TOKEN: token });
  const server = createApp({ routes }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  assert.equal((await fetch(base + '/api/v1/admin/inventory/low-stock')).status, 401);
  const url = base + '/internal/inventory/reservations';
  const id = randomUUID(), productId = await stock(1);
  assert.equal((await fetch(url, { method: 'POST' })).status, 401);
  const headers = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
  const response = await fetch(url, { method: 'POST', headers,
    body: JSON.stringify({ reservationId: id, items: [{ productId, quantity: 1 }] }) });
  assert.equal(response.status, 200);
  const commit = await fetch(url + '/' + id + '/commit', { method: 'POST', headers });
  assert.equal((await commit.json()).state, 'COMMITTED');
});

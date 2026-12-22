import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { after, before, test } from 'node:test';
import { shopper } from './fixtures.js';
import { startShop } from './shop.js';

const origin = 'http://127.0.0.1:5173';
let shop, categoryId;

before(async () => {
  shop = await startShop(origin);
  const category = await shop.productDb.category.create({ data: { name: 'Stationery', slug: randomUUID() } });
  categoryId = category.id;
});
after(() => shop?.close());

async function product(title, price) {
  return shop.productDb.product.create({ data: { categoryId, title, price } });
}

function request(customer, path, body) {
  const url = path.startsWith('/cart') ? shop.cartUrl : shop.checkoutUrl;
  return fetch(url + '/api/v1' + path, {
    method: body ? 'POST' : 'GET', headers: { ...customer.headers, 'content-type': 'application/json' },
    body: body && JSON.stringify(body)
  });
}

async function add(customer, item, quantity) {
  const result = await request(customer, '/cart/items', { productId: item.id, quantity });
  assert.equal(result.status, 200);
}

async function review(customer) {
  const response = await request(customer, '/checkout');
  assert.equal(response.status, 200);
  const { cartVersion, quoteId } = await response.json();
  return { cartVersion, quoteId };
}

test('only a signed-in customer with a matching session and reviewed cart can order', async () => {
  const alice = await shopper(shop.authUrl, origin);
  assert.equal((await request({}, '/checkout')).status, 401);
  assert.equal((await request({}, '/orders')).status, 401);
  assert.equal((await request(alice, '/checkout')).status, 409);
  await add(alice, await product('Notebook', '120'), 1);
  const body = await review(alice);
  for (const override of [{ 'x-csrf-token': '' }, { origin: 'https://other.example' }]) {
    const customer = { headers: { ...alice.headers, ...override } };
    assert.equal((await request(customer, '/checkout', body)).status, 403);
  }
  for (const extra of [{ total: 1 }, { userId: randomUUID() }, { items: [] }, { quoteId: null }]) {
    assert.equal((await request(alice, '/checkout', { ...body, ...extra })).status, 400);
  }
  const bob = await shopper(shop.authUrl, origin);
  assert.equal((await request(bob, '/checkout', body)).status, 409);
  assert.equal(await shop.checkoutDb.order.count({ where: { userId: alice.id } }), 0);
});

test('concurrent clicks create one private order with exact historical prices and quantities', async () => {
  const alice = await shopper(shop.authUrl, origin);
  const pen = await product('Pen', '19.99');
  await add(alice, pen, 3);
  await add(alice, await product('Paper', '0.10'), 2);
  const body = await review(alice);
  const responses = await Promise.all(Array.from({ length: 5 }, () => request(alice, '/checkout', body)));
  assert.deepEqual(responses.map(r => r.status).sort(), [200, 200, 200, 200, 201]);
  const results = await Promise.all(responses.map(r => r.json()));
  const { id } = results[0];
  assert.ok(results.every(result => result.id === id && !result.cartCleared));
  assert.equal((await (await request(alice, '/cart')).json()).items.length, 2);
  await shop.productDb.product.update({ where: { id: pen.id }, data: { title: 'New pen', price: '30' } });
  const order = await (await request(alice, '/orders/' + id)).json();
  assert.equal(order.state, 'RESERVING_STOCK');
  assert.equal(order.total, '60.17');
  assert.equal(order.items.length, 2);
  assert.deepEqual(order.items.find(item => item.productId === pen.id),
    { productId: pen.id, title: 'Pen', unitPrice: '19.99', quantity: 3 });
  const history = await (await request(alice, '/orders')).json();
  assert.deepEqual(history.items.map(entry => entry.id), [id]);
  const bob = await shopper(shop.authUrl, origin);
  assert.equal((await request(bob, '/orders/' + id)).status, 404);
  assert.deepEqual((await (await request(bob, '/orders')).json()).items, []);

  await add(alice, pen, 1);
  const replay = await request(alice, '/checkout', body);
  assert.deepEqual(await replay.json(), { id, cartCleared: false });
  assert.equal((await (await request(alice, '/cart')).json()).items.length, 2);
  assert.equal((await request(alice, '/checkout', await review(alice))).status, 201);
});

test('changed prices, cart edits and retired products require another review', async () => {
  const alice = await shopper(shop.authUrl, origin);
  const item = await product('Ink', '15');
  await add(alice, item, 1);
  const initial = await review(alice);
  await shop.productDb.product.update({ where: { id: item.id }, data: { price: '18' } });
  assert.equal((await request(alice, '/checkout', initial)).status, 409);
  const updated = await review(alice);
  await add(alice, item, 2);
  assert.equal((await request(alice, '/checkout', updated)).status, 409);
  const latest = await review(alice);
  await shop.productDb.product.update({ where: { id: item.id }, data: { retiredAt: new Date() } });
  assert.equal((await request(alice, '/checkout', latest)).status, 409);
  assert.equal(await shop.checkoutDb.order.count({ where: { userId: alice.id } }), 0);
  assert.deepEqual((await (await request(alice, '/cart')).json()).items, [{ productId: item.id, quantity: 3 }]);
});

test('replaying checkout queues one reservation request and retains the unpaid cart', async () => {
  const alice = await shopper(shop.authUrl, origin);
  await add(alice, await product('Folder', '50'), 1);
  const body = await review(alice);
  const { id } = await (await request(alice, '/checkout', body)).json();
  assert.deepEqual(await (await request(alice, '/checkout', body)).json(), { id, cartCleared: false });
  assert.equal(await shop.checkoutDb.outboxEvent.count({ where: { aggregateId: id, type: 'RESERVATION_REQUESTED' } }), 1);
  assert.equal((await (await request(alice, '/cart')).json()).items.length, 1);
});

test('Razorpay binds captured payment to the verified customer, stored order and amount', async t => {
  const { createHmac } = await import('node:crypto');
  const secret = randomUUID(), webhook = randomUUID();
  Object.assign(process.env, { NODE_ENV: 'test', ENABLE_TEST_PAYMENTS: '1', RAZORPAY_KEY_ID: 'rzp_test_fixture',
    RAZORPAY_KEY_SECRET: secret, RAZORPAY_WEBHOOK_SECRET: webhook });
  const alice = await shopper(shop.authUrl, origin);
  await add(alice, await product('Receipt', '15.25'), 2);
  const { id } = await (await request(alice, '/checkout', await review(alice))).json();
  const path = '/orders/' + id + '/payment';
  assert.equal((await request(alice, path, {})).status, 409);
  await shop.checkoutDb.order.update({ where: { id }, data: { state: 'AWAITING_PAYMENT' } });
  const orderId = 'order_' + id.replaceAll('-', ''), paymentId = 'pay_' + id.replaceAll('-', '');
  const entity = { id: paymentId, order_id: orderId, amount: 3050, currency: 'INR', status: 'captured' };
  const original = globalThis.fetch;
  let creates = 0;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (!String(url).startsWith('https://api.razorpay.com/v1/')) return original(url, options);
    if (String(url).includes('?receipt=')) return Response.json({ items: [] });
    if (options.method === 'POST') {
      creates++;
      const body = JSON.parse(options.body);
      assert.deepEqual(body, { receipt: id, amount: 3050, currency: 'INR' });
      return Response.json({ ...body, id: orderId });
    }
    return Response.json(entity);
  });
  const bob = await shopper(shop.authUrl, origin);
  assert.equal((await request(bob, path, {})).status, 404);
  for (const result of await Promise.all([request(alice, path, {}), request(alice, path, {})])) assert.equal(result.status, 200);
  assert.equal(creates, 1);
  const callback = { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: '0'.repeat(64) };
  assert.equal((await request(alice, path + '/verify', callback)).status, 400);
  callback.razorpay_signature = createHmac('sha256', secret).update(orderId + '|' + paymentId).digest('hex');
  assert.equal((await request(alice, path + '/verify', callback)).status, 200);
  const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity } } });
  const signed = createHmac('sha256', webhook).update(body).digest('hex');
  for (const [signature, status] of [['invalid', 400], [signed, 204], [signed, 204]]) {
    const res = await fetch(shop.checkoutUrl + '/webhooks/razorpay', { method: 'POST', body,
      headers: { 'content-type': 'application/json', 'x-razorpay-signature': signature } });
    assert.equal(res.status, status);
  }
  assert.equal(await shop.checkoutDb.outboxEvent.count({ where: { aggregateId: id, type: 'PAYMENT_SUCCESS' } }), 1);
  assert.equal((await (await request(alice, '/orders/' + id)).json()).payments[0].status, 'CAPTURED');
});

test('production rejects test keys and has no simulated payment route', async t => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  t.after(() => { if (previous === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = previous; });
  const alice = await shopper(shop.authUrl, origin);
  assert.equal((await request(alice, '/orders/' + randomUUID() + '/payment', {})).status, 503);
  const result = await fetch(shop.checkoutUrl + '/internal/orders/' + randomUUID() + '/payment', {
    method: 'POST', headers: { authorization: 'Bearer fake' }
  });
  assert.equal(result.status, 404);
});

test('reconciliation survives missed callbacks, expired leases and uncertain refunds without duplicate money movement', async t => {
  const { reconcileOne } = await import('../backend/checkout/reconciliation.js');
  const { finish } = await import('../backend/checkout/razorpay.js');
  const db = shop.checkoutDb;
  const id = randomUUID(), providerOrderId = 'order_' + id.replaceAll('-', ''), providerPaymentId = 'pay_' + id.replaceAll('-', '');
  await db.order.create({ data: { id, userId: randomUUID(), cartVersion: id, requestDigest: id, idempotencyKey: id, state: 'AWAITING_PAYMENT', total: '25' } });
  // Intent was persisted, provider accepted the order, then Checkout died before saving its ID.
  await db.payment.create({ data: { id, orderId: id, mode: 'razorpay', amount: '25', status: 'PENDING', reconcileLease: randomUUID(), reconcileAt: new Date(0) } });
  const entity = { id: providerPaymentId, order_id: providerOrderId, amount: 2500, currency: 'INR', status: 'captured' };
  let refundRequests = 0, uncertain = true;
  const refunds = new Map();
  const original = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (!String(url).startsWith('https://api.razorpay.com/')) return original(url, options);
    if (String(url).includes('?receipt=')) return Response.json({ items: [{ id: providerOrderId, receipt: id, amount: 2500, currency: 'INR' }] });
    if (String(url).endsWith('/payments')) return Response.json({ items: [entity] });
    if (String(url).endsWith('/refund')) {
      refundRequests++;
      const key = options.headers['X-Refund-Idempotency'];
      assert.equal(key, id);
      assert.deepEqual(JSON.parse(options.body), { amount: 2500, speed: 'normal' });
      refunds.set(key, { id: 'rfnd_recovery', payment_id: providerPaymentId, amount: 2500, currency: 'INR', status: 'processed' });
      if (uncertain) { uncertain = false; throw Error('connection lost after accepted refund'); }
      return Response.json({ ...refunds.get(key), status: 'pending' });
    }
    if (String(url).includes('/refunds/')) return Response.json(refunds.get(id));
    return Response.json(entity);
  });
  // Isolate this fixture from payments created in earlier tests.
  await db.$executeRaw`UPDATE checkout.payments SET "reconcileAt"=now()+interval '1 hour' WHERE id<>${id}::uuid`;
  await Promise.all([reconcileOne(db), reconcileOne(db)]);
  assert.equal((await db.order.findUnique({ where: { id } })).state, 'CONFIRMING_STOCK');
  assert.equal(await db.outboxEvent.count({ where: { aggregateId: id, type: 'PAYMENT_SUCCESS' } }), 1);
  // Inventory rejects a late commit; an accepted refund response is lost.
  await db.order.update({ where: { id }, data: { state: 'PAYMENT_REVIEW' } });
  await db.payment.update({ where: { id }, data: { reconcileAt: new Date(0) } });
  await reconcileOne(db);
  assert.equal((await db.payment.findUnique({ where: { id } })).reconcileAttempts, 1);
  await db.payment.update({ where: { id }, data: { reconcileAt: new Date(0) } });
  await Promise.all([reconcileOne(db), reconcileOne(db)]);
  assert.equal((await db.payment.findUnique({ where: { id } })).status, 'REFUND_PENDING');
  assert.equal((await db.order.findUnique({ where: { id } })).state, 'PAYMENT_REVIEW');
  await db.payment.update({ where: { id }, data: { reconcileAt: new Date(0) } });
  await reconcileOne(db);
  assert.equal(refundRequests, 2);
  assert.equal(refunds.size, 1);
  assert.equal((await db.order.findUnique({ where: { id } })).state, 'REFUNDED');
  await finish(db, entity, 'CAPTURED'); // late duplicate cannot reopen a refunded order
  assert.equal((await db.payment.findUnique({ where: { id } })).status, 'REFUNDED');
  assert.equal(await reconcileOne(db), false);
});

test('reconciliation validates provider amounts and compensates captures after cancellation', async t => {
  const { reconcileOne } = await import('../backend/checkout/reconciliation.js');
  const db = shop.checkoutDb, id = randomUUID();
  await db.$executeRaw`UPDATE checkout.payments SET "reconcileAt"=now()+interval '1 hour'`;
  const providerOrderId = 'order_' + id.replaceAll('-', ''), providerPaymentId = 'pay_' + id.replaceAll('-', '');
  await db.order.create({ data: { id, userId: randomUUID(), cartVersion: id, requestDigest: id, idempotencyKey: id, state: 'PAYMENT_CANCELLED', total: '10' } });
  await db.payment.create({ data: { id, orderId: id, mode: 'razorpay', providerOrderId, amount: '10', status: 'CANCELLED', reconcileAt: new Date(0) } });
  let amount = 1;
  const original = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (!String(url).startsWith('https://api.razorpay.com/')) return original(url, options);
    return Response.json({ items: [{ id: providerPaymentId, order_id: providerOrderId, amount, currency: 'INR', status: 'captured' }] });
  });
  await reconcileOne(db);
  assert.equal((await db.order.findUnique({ where: { id } })).state, 'PAYMENT_CANCELLED');
  assert.equal((await db.payment.findUnique({ where: { id } })).reconcileAttempts, 1);
  amount = 1000;
  await db.payment.update({ where: { id }, data: { reconcileAt: new Date(0) } });
  await reconcileOne(db);
  assert.equal((await db.order.findUnique({ where: { id } })).state, 'PAYMENT_REVIEW');
  assert.equal(await db.outboxEvent.count({ where: { aggregateId: id, type: 'PAYMENT_SUCCESS' } }), 0);
});

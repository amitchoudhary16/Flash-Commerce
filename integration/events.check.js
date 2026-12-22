import test from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:net';
import KafkaJS from 'kafkajs';
import { randomUUID, createHmac } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createTopics, kafkaClient, relay, startWorker } from '../backend/events/kafka.js';
import { inventoryDatabase } from '../backend/inventory/database.js';
import { checkoutRouter } from '../backend/checkout/router.js';
import { createApp } from '../backend/app.js';
import { cartOperation } from '../backend/cart/store.js';
import { consumerLag } from '../backend/events/lag.js';
import { startShop } from './shop.js';
import { listen, testDatabase, shopper } from './fixtures.js';
import { redisFixture } from './redis-fixture.js';

async function eventually(check, description) {
  const limit = Date.now() + 90000;
  while (Date.now() < limit) {
    const result = await check();
    if (result) return result;
    await delay(150);
  }
  assert.fail('Timed out waiting for ' + description);
}

test('Kafka replays a published outbox row after a crash and resumes payment and expiry consumers', async t => {
  const brokers = process.env.KAFKA_BROKERS || '127.0.0.1:9092';
  const prefix = 'flash.test.' + randomUUID();
  const options = { brokers, prefix };
  const kafka = kafkaClient('integration', brokers);
  await createTopics(kafka, prefix);
  const product = testDatabase(process.env.PRODUCT_DATABASE_URL);
  const checkout = testDatabase(process.env.CHECKOUT_DATABASE_URL);
  assert.equal(new URL(process.env.INVENTORY_DATABASE_URL).pathname, '/flash_inventory_test');
  const inventory = inventoryDatabase(process.env.INVENTORY_DATABASE_URL);
  const redis = await redisFixture();
  const producer = kafka.producer();
  const workers = [];
  let child, observer;
  async function stopChild() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exit = once(child, 'exit');
    child.kill('SIGKILL');
    await exit;
  }
  async function restartInventory() {
    child = fork(new URL('./inventory-worker.js', import.meta.url), [], { execArgv: [],
      env: { ...process.env, KAFKA_PREFIX: prefix, KAFKA_BROKERS: brokers } });
    await Promise.race([once(child, 'message'), once(child, 'exit').then(() => { throw new Error('Worker exited before startup'); })]);
  }
  const servers = [];
  const token = randomUUID();
  const checkoutUrl = await listen(servers, createApp({ routes: checkoutRouter({
    db: checkout, serviceToken: randomUUID(), paymentToken: token
  }) }));
  async function confirm(id, body, credential = token) {
    return fetch(checkoutUrl + '/internal/orders/' + id + '/payment', { method: 'POST',
      headers: { authorization: 'Bearer ' + credential, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  }
  const dlq = kafka.consumer({ groupId: prefix + '.observer' });
  t.after(async () => {
    await stopChild();
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
    await Promise.all(workers.map(close => close()));
    await Promise.all([dlq.disconnect(), observer?.disconnect(), producer.disconnect(), redis.close(), product.$disconnect(), checkout.$disconnect(), inventory.$disconnect()]);
    const admin = kafka.admin();
    try {
      await admin.connect();
      await admin.deleteTopics({ topics: ['product','inventory','checkout','cart','dead-letter'].map(s => prefix + '.' + s) });
    } finally { await admin.disconnect(); }
  });
  await producer.connect();
  await dlq.connect();
  await dlq.subscribe({ topic: prefix + '.dead-letter', fromBeginning: true });
  const letters = [];
  await dlq.run({ eachMessage: async ({ message }) => { letters.push(JSON.parse(message.value.toString())); } });
  const publish = events => producer.send({ topic: prefix + '.product', acks: -1,
    messages: events.map(e => ({ key: e.aggregateId, value: JSON.stringify(e) })) });
  while (await relay(product, 'product', publish)) { /* Drain older fixture records. */ }
  const category = await product.category.create({ data: { slug: randomUUID(), name: 'Event fixture' } });
  const rolledBack = randomUUID();
  await assert.rejects(product.$transaction(async tx => {
    await tx.product.create({ data: { id: rolledBack, categoryId: category.id, title: 'rollback', price: '1' } });
    throw new Error('rollback');
  }), /rollback/);
  assert.equal(await product.productOutbox.count({ where: { aggregateId: rolledBack } }), 0);
  const item = await product.product.create({ data: { categoryId: category.id, title: 'Event fixture', price: '1' } });
  const pendingItem = () => product.productOutbox.findUniqueOrThrow({
    where: { aggregateId_sequence: { aggregateId: item.id, sequence: 1 } }
  });
  const original = await pendingItem();
  const successor = await product.productOutbox.create({ data: {
    aggregateId: item.id, sequence: 2, type: original.type, payload: original.payload
  } });
  const other = testDatabase(process.env.PRODUCT_DATABASE_URL);
  t.after(() => other.$disconnect());
  const expire = () => product.$executeRaw`UPDATE product.outbox_events SET "leaseExpiresAt" = clock_timestamp()
    WHERE id = ${original.id}::uuid`;
  async function crashRelay(mode, duringLease) {
    const publisher = fork(new URL('./relay-crash-worker.js', import.meta.url), [mode], { execArgv: [],
      env: { ...process.env, KAFKA_PREFIX: prefix, KAFKA_BROKERS: brokers } });
    const ended = once(publisher, 'exit');
    try {
      const ids = await Promise.race([
        once(publisher, 'message').then(([message]) => message.ids),
        ended.then(() => { throw new Error('Publisher exited before reaching crash point'); })
      ]);
      assert.deepEqual(ids, [original.id]);
      const claimed = await pendingItem();
      assert.equal(claimed.publishedAt, null);
      assert.ok(claimed.leaseToken);
      assert.ok(claimed.leaseExpiresAt > new Date());
      const [connections] = await other.$queryRaw`
        SELECT count(*)::int AS total, count(xact_start)::int AS transactions
        FROM pg_stat_activity WHERE application_name = 'flash-relay-crash-fixture'`;
      assert.ok(connections.total >= 1);
      assert.equal(connections.transactions, 0, 'publisher must hold no transaction during Kafka I/O');
      assert.equal(await relay(other, 'product', () => assert.fail('An active lease was reclaimed')), 0);
      await duringLease?.();
    } finally {
      publisher.kill('SIGKILL');
      assert.equal((await ended)[1], 'SIGKILL');
    }
  }

  await crashRelay('before', async () => {
    const independent = await product.product.create({ data: { categoryId: category.id, title: 'Concurrent fixture', price: '1' } });
    assert.equal(await relay(other, 'product', async events => {
      assert.deepEqual(events.map(event => event.aggregateId), [independent.id]);
      await publish(events);
    }), 1);
  });
  assert.equal((await pendingItem()).publishedAt, null);
  assert.equal(await relay(other, 'product', publish), 0);
  await expire();

  // Simulate transport unavailability with a local listener that drops connections.
  const offline = createServer(socket => socket.destroy());
  offline.listen(0, '127.0.0.1');
  await once(offline, 'listening');
  const unavailable = new KafkaJS.Kafka({
    brokers: ['127.0.0.1:' + offline.address().port], logLevel: KafkaJS.logLevel.NOTHING,
    connectionTimeout: 250, requestTimeout: 500, retry: { retries: 0 }
  }).producer({ retry: { retries: 0 } });
  try {
    await assert.rejects(relay(other, 'product', async events => {
      await unavailable.connect();
      await unavailable.send({ topic: prefix + '.product',
        messages: events.map(event => ({ value: JSON.stringify(event) })) });
    }));
  } finally {
    await unavailable.disconnect();
    await new Promise(resolve => offline.close(resolve));
  }
  const deferred = await pendingItem();
  assert.equal(deferred.publishedAt, null);
  assert.equal(deferred.leaseToken, null);
  assert.equal(deferred.relayFailures, 1);
  assert.ok(deferred.nextAttempt > new Date());
  assert.equal(await relay(other, 'product', publish), 0);
  await product.productOutbox.update({ where: { id: original.id }, data: { nextAttempt: new Date(0) } });

  await crashRelay('after');
  assert.equal((await pendingItem()).publishedAt, null);
  await restartInventory();
  await eventually(() => inventory.stock.findUnique({ where: { productId: item.id } }), 'PRODUCT_CREATED');
  await inventory.stock.update({ where: { productId: item.id }, data: { onHand: 12 } });
  await stopChild();
  await expire();
  assert.equal(await relay(product, 'product', async events => {
    assert.deepEqual(events.map(event => event.id), [original.id]);
    await publish(events);
  }), 1);
  const marked = await pendingItem();
  assert.ok(marked.publishedAt);
  assert.equal(marked.leaseToken, null);
  assert.equal(await relay(other, 'product', async events => {
    assert.deepEqual(events.map(event => event.id), [successor.id]);
    await publish(events);
  }), 1);

  // Shutdown must wait for the publication mark after the broker has acked.
  const graceful = await product.product.create({ data: { categoryId: category.id, title: 'Graceful relay fixture', price: '1' } });
  const markEntered = Promise.withResolvers();
  const resumeMark = Promise.withResolvers();
  const gatedStore = new Proxy(product, {
    get(db, key) {
      if (key === '$executeRaw') return async (parts, ...values) => {
        if (parts.some(part => part.includes('SET "publishedAt"'))) {
          markEntered.resolve();
          await resumeMark.promise;
        }
        return db.$executeRaw(parts, ...values);
      };
      const value = db[key];
      return typeof value === 'function' ? value.bind(db) : value;
    }
  });
  const closeRelay = await startWorker('product', gatedStore, options);
  let closing, stopped = false;
  try {
    await eventually(() => Promise.race([markEntered.promise.then(() => true), delay(50, false)]),
      'Kafka acknowledgement before graceful shutdown');
    closing = closeRelay().then(() => { stopped = true; });
    await delay(50);
    assert.equal(stopped, false);
  } finally {
    resumeMark.resolve();
    await (closing || closeRelay());
  }
  const gracefulEvent = await product.productOutbox.findFirstOrThrow({ where: { aggregateId: graceful.id } });
  assert.ok(gracefulEvent.publishedAt);
  await restartInventory();
  workers.push(await startWorker('checkout', checkout, options), await startWorker('cart', redis.client, options));
  // Hold the acknowledgement result at the relay boundary. The broker has
  // accepted the message, but the first publisher cannot yet mark ownership.
  observer = kafka.consumer({ groupId: prefix + '.lease-observer' });
  const observed = [];
  await observer.connect();
  await observer.subscribe({ topic: prefix + '.product', fromBeginning: true });
  await observer.run({ eachMessage: async ({ partition, message }) => {
    // A later DLQ check deliberately produces malformed input.
    try {
      const event = JSON.parse(message.value.toString());
      observed.push({ id: event.id, aggregateId: event.aggregateId, partition, offset: message.offset });
    } catch {
      return;
    }
  } });

  const leaseItem = await product.product.create({ data: {
    categoryId: category.id, title: 'Lease expiry fixture', price: '1'
  } });
  const leaseHead = await product.productOutbox.findFirstOrThrow({ where: { aggregateId: leaseItem.id } });
  const leaseTail = await product.productOutbox.create({ data: {
    aggregateId: leaseItem.id, sequence: 2, type: leaseHead.type, payload: leaseHead.payload
  } });
  const headState = () => product.productOutbox.findUniqueOrThrow({ where: { id: leaseHead.id } });
  const firstAck = Promise.withResolvers();
  const returnFirstAck = Promise.withResolvers();
  const secondAck = Promise.withResolvers();
  const returnSecondAck = Promise.withResolvers();
  const startedLease = performance.now();
  const firstRelay = relay(product, 'product', async events => {
    assert.deepEqual(events.map(event => event.id), [leaseHead.id]);
    await publish(events);
    firstAck.resolve();
    await returnFirstAck.promise;
  });
  let secondRelay;
  try {
    await Promise.race([firstAck.promise, firstRelay.then(() => assert.fail('First publisher did not claim the head'))]);
    const firstLease = await headState();
    await eventually(() => inventory.stock.findUnique({ where: { productId: leaseItem.id } }), 'first lease delivery');
    await inventory.stock.update({ where: { productId: leaseItem.id }, data: { onHand: 7 } });
    assert.equal(await relay(other, 'product', () => assert.fail('active lease must block head and tail')), 0);
    const oldestDueMs = await eventually(async () => {
      const [row] = await product.$queryRaw`SELECT
        "leaseExpiresAt" <= clock_timestamp() AS expired,
        EXTRACT(epoch FROM clock_timestamp() - "nextAttempt")::float8 * 1000 AS "ageMs"
        FROM product.outbox_events WHERE id = ${leaseHead.id}::uuid`;
      return row.expired && row.ageMs;
    }, 'unmodified lease to expire');
    assert.ok(oldestDueMs >= 60_000);
    secondRelay = relay(other, 'product', async events => {
      assert.deepEqual(events.map(event => event.id), [leaseHead.id]);
      await publish(events);
      secondAck.resolve();
      await returnSecondAck.promise;
    });
    await Promise.race([secondAck.promise, secondRelay.then(() => assert.fail('Second publisher did not reclaim the head'))]);
    const secondLease = await headState();
    assert.notEqual(secondLease.leaseToken, firstLease.leaseToken);
    returnFirstAck.resolve();
    assert.equal(await firstRelay, 0, 'stale publisher must mark zero rows');
    const afterStale = await headState();
    assert.equal(afterStale.leaseToken, secondLease.leaseToken);
    assert.equal(afterStale.publishedAt, null);
    assert.equal(await relay(product, 'product', () => assert.fail('tail must still wait')), 0);
    returnSecondAck.resolve();
    assert.equal(await secondRelay, 1);
    assert.equal(await relay(product, 'product', async events => {
      assert.deepEqual(events.map(event => event.id), [leaseTail.id]);
      await publish(events);
    }), 1);
    const messages = await eventually(() => {
      const rows = observed.filter(event => event.aggregateId === leaseItem.id);
      return rows.length >= 3 && rows;
    }, 'both copies of the head followed by the tail');
    assert.deepEqual(messages.map(event => event.id), [leaseHead.id, leaseHead.id, leaseTail.id]);
    assert.equal(new Set(messages.map(event => event.partition)).size, 1);
    assert.ok(messages.every((message, index) => index === 0 || BigInt(message.offset) > BigInt(messages[index - 1].offset)));
    await eventually(() => inventory.processedEvent.findFirst({ where: { eventId: leaseTail.id } }), 'successor applied');
    assert.equal(await inventory.processedEvent.count({ where: { eventId: leaseHead.id } }), 1);
    assert.equal((await inventory.stock.findUniqueOrThrow({ where: { productId: leaseItem.id } })).onHand, 7);
    console.log(JSON.stringify({ scenario: 'lease_expiration_and_stale_completion',
      elapsedMs: Math.round(performance.now() - startedLease), oldestDueMs: Math.round(oldestDueMs),
      staleMarks: 0, duplicateReceipts: 1, partitionOrder: ['head', 'head', 'tail'] }));
  } finally {
    returnFirstAck.resolve();
    returnSecondAck.resolve();
    await Promise.allSettled([firstRelay, secondRelay]);
  }

  const expectedStates = { PAYMENT_SUCCESS: 'COMPLETED', PAYMENT_FAILED: 'PAYMENT_FAILED', PAYMENT_CANCELLED: 'PAYMENT_CANCELLED' };
  for (const outcome of [...Object.keys(expectedStates), 'EXPIRE', 'EDIT_CART']) {
    const userId = randomUUID(), id = randomUUID();
    const cart = await cartOperation(redis.client, userId, 'add', { productId: item.id, quantity: 1 });
    await checkout.$transaction(async tx => {
      await tx.order.create({ data: { id, userId, cartVersion: cart.version, requestDigest: randomUUID(),
        idempotencyKey: cart.version, total: '1', state: 'RESERVING_STOCK' } });
      await tx.outboxEvent.create({ data: { type: 'RESERVATION_REQUESTED', aggregateId: id, sequence: 1,
        payload: { items: [{ productId: item.id, quantity: 1 }] } } });
    });
    const state = async () => (await checkout.order.findUniqueOrThrow({ where: { id } })).state;
    await eventually(async () => await state() === 'AWAITING_PAYMENT', 'STOCK_RESERVED');
    if (outcome === 'EXPIRE') {
      await inventory.reservation.update({ where: { id }, data: { expiresAt: new Date(0) } });
      await eventually(async () => await state() === 'RESERVATION_EXPIRED', 'RESERVATION_EXPIRED');
      assert.equal((await confirm(id, { type: 'PAYMENT_SUCCESS', reference: randomUUID() })).status, 204);
      await eventually(async () => await state() === 'PAYMENT_REVIEW', 'late payment reconciliation');
      continue;
    }
    if (outcome === 'EDIT_CART') await cartOperation(redis.client, userId, 'add', { productId: item.id, quantity: 1 });
    const type = outcome === 'EDIT_CART' ? 'PAYMENT_SUCCESS' : outcome;
    const payment = { type, reference: randomUUID() };
    assert.equal((await confirm(id, payment, 'invalid')).status, 401);
    if (type === 'PAYMENT_FAILED') {
      process.env.RAZORPAY_KEY_ID = 'rzp_test_fixture';
      process.env.RAZORPAY_KEY_SECRET = randomUUID();
      process.env.RAZORPAY_WEBHOOK_SECRET = randomUUID();
      const providerOrderId = 'order_' + id.replaceAll('-', '');
      await checkout.payment.create({ data: { id, orderId: id, mode: 'razorpay', amount: '1', providerOrderId, status: 'PENDING' } });
      const body = JSON.stringify({ event: 'payment.failed', payload: { payment: { entity: { id: 'pay_' + id.replaceAll('-', ''),
        order_id: providerOrderId, amount: 100, currency: 'INR', status: 'failed' } } } });
      const signature = createHmac('sha256', process.env.RAZORPAY_WEBHOOK_SECRET).update(body).digest('hex');
      for (let delivery = 0; delivery < 2; delivery++) {
        const result = await fetch(checkoutUrl + '/webhooks/razorpay', { method: 'POST', body,
          headers: { 'content-type': 'application/json', 'x-razorpay-signature': signature } });
        assert.equal(result.status, 204);
      }
    } else {
      const responses = await Promise.all([confirm(id, payment), confirm(id, payment)]);
      assert.deepEqual(responses.map(r => r.status), [204, 204]);
    }
    assert.equal(await checkout.payment.count({ where: { orderId: id } }), 1);
    await eventually(async () => await state() === expectedStates[type], expectedStates[type]);
    if (type === 'PAYMENT_SUCCESS') {
      await eventually(() => redis.client.exists('paid-order:' + id), 'Cart receipt');
      assert.equal(await redis.client.exists('cart:' + userId), Number(outcome === 'EDIT_CART'));
      if (outcome === 'PAYMENT_SUCCESS') {
        const row = await checkout.outboxEvent.findUniqueOrThrow({ where: { aggregateId_sequence: { aggregateId: id, sequence: 2 } } });
        const event = { version: 1, id: row.id, type, aggregateId: id, source: 'checkout', payload: {} };
        const newId = randomUUID();
        await producer.send({ topic: prefix + '.checkout', messages: [event, { ...event, id: newId }]
          .map(copy => ({ key: id, value: JSON.stringify(copy) })) });
        await eventually(() => inventory.processedEvent.count({ where: { eventId: newId } }), 'duplicate payment replay');
      }
    } else {
      await eventually(async () => (await inventory.reservation.findUnique({ where: { id } })).state === 'CANCELLED', type);
      assert.equal(await redis.client.exists('cart:' + userId), 1);
    }
  }
  // Different customers compete for limited stock while duplicate requests
  // from each customer race through the existing authenticated Checkout APIs.
  const origin = 'http://127.0.0.1:5173';
  if (!process.env.DATABASE_URL) process.loadEnvFile('.env');
  const shop = await startShop(origin);
  t.after(() => shop.close());
  const contested = await product.product.create({ data: { categoryId: category.id, title: 'Checkout contention fixture', price: '5.25' } });
  await relay(product, 'product', publish);
  await eventually(() => inventory.stock.findUnique({ where: { productId: contested.id } }), 'contention stock');
  await inventory.stock.update({ where: { productId: contested.id }, data: { onHand: 4 } });
  const customers = await Promise.all(Array.from({ length: 12 }, () => shopper(shop.authUrl, origin)));
  const request = (url, path, customer, body) => fetch(url + '/api/v1' + path, {
    method: body ? 'POST' : 'GET', headers: { ...customer.headers, 'content-type': 'application/json' },
    body: body && JSON.stringify(body), signal: AbortSignal.timeout(15000)
  });
  const quotes = await Promise.all(customers.map(async customer => {
    assert.equal((await request(shop.cartUrl, '/cart/items', customer, { productId: contested.id, quantity: 1 })).status, 200);
    const response = await request(shop.checkoutUrl, '/checkout', customer);
    assert.equal(response.status, 200);
    const { quoteId, cartVersion } = await response.json();
    return { quoteId, cartVersion };
  }));
  const started = performance.now();
  const orders = await Promise.all(customers.map(async (customer, index) => {
    const responses = await Promise.all(Array.from({ length: 3 }, () =>
      request(shop.checkoutUrl, '/checkout', customer, quotes[index])));
    assert.deepEqual(responses.map(response => response.status).sort(), [200, 200, 201]);
    const results = await Promise.all(responses.map(response => response.json()));
    assert.ok(results.every(result => result.id === results[0].id));
    return results[0].id;
  }));
  const submissionMs = Math.round(performance.now() - started);
  assert.equal(new Set(orders).size, 12);
  const states = await eventually(async () => {
    const rows = await checkout.order.findMany({ where: { id: { in: orders } }, select: { state: true } });
    return rows.length === 12 && rows.every(row => ['AWAITING_PAYMENT', 'STOCK_REJECTED'].includes(row.state)) && rows;
  }, 'contention outcomes');
  assert.equal(states.filter(row => row.state === 'AWAITING_PAYMENT').length, 4);
  assert.equal(states.filter(row => row.state === 'STOCK_REJECTED').length, 8);
  assert.equal(await inventory.reservation.count({ where: { id: { in: orders }, state: 'HELD' } }), 4);
  assert.equal(await checkout.outboxEvent.count({ where: { aggregateId: { in: orders }, type: 'RESERVATION_REQUESTED' } }), 12);
  const lagAdmin = kafka.admin();
  await lagAdmin.connect();
  try {
    await eventually(async () => (await consumerLag(lagAdmin, prefix + '.inventory', [prefix + '.checkout']))
      .every(metric => metric.available === 0 && metric.truncated === 0), 'committed checkout offsets');
  } finally { await lagAdmin.disconnect(); }
  console.log(JSON.stringify({ scenario: 'checkout_contention', shoppers: 12, submissions: 36, submissionMs,
    settledMs: Math.round(performance.now() - started), orders: 12, held: 4, rejected: 8 }));

  await producer.send({ topic: prefix + '.product', messages: [{ key: 'invalid', value: 'malformed' }] });
  await eventually(() => letters.some(letter => letter.originalKey === 'invalid'), 'dead letter after retries');
  assert.equal((await inventory.stock.findUniqueOrThrow({ where: { productId: item.id } })).onHand, 10);
  assert.equal(await inventory.processedEvent.count({ where: { eventId: original.id } }), 1);
});

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import KafkaJS from 'kafkajs';
import { connectDatabase } from '../backend/database.js';
import { createTopics, kafkaClient, relay, startWorker } from '../backend/events/kafka.js';
import { consumerLag } from '../backend/events/lag.js';
import { inventoryDatabase } from '../backend/inventory/database.js';
import { kafkaAckProxy } from './kafka-ack-proxy.js';

async function eventually(read, description) {
  const deadline = Date.now() + 85_000;
  do {
    const value = await read();
    if (value) return value;
    await delay(100);
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for ' + description);
}

test('real Kafka responses across lease expiry preserve ownership and business ordering', { timeout: 240_000 }, async t => {
  assert.match(process.env.OUTBOX_AUDIT_PROJECT || '', /^flash-outbox-audit-[a-f0-9]{10}$/);
  assert.equal(process.env.KAFKA_BROKERS, 'kafka:9092');
  for (const service of ['checkout', 'inventory']) {
    const url = new URL(process.env[service.toUpperCase() + '_DATABASE_URL']);
    assert.equal(url.hostname, 'postgres');
    assert.equal(url.pathname, '/flash_' + service);
  }
  const prefix = 'flash.network.' + randomUUID();
  const aDb = connectDatabase(process.env.CHECKOUT_DATABASE_URL);
  const bDb = connectDatabase(process.env.CHECKOUT_DATABASE_URL);
  const inventory = inventoryDatabase(process.env.INVENTORY_DATABASE_URL);
  const proxy = await kafkaAckProxy('kafka', 9092);
  const kafka = kafkaClient('network-audit', process.env.KAFKA_BROKERS);
  // Only the gated test producer gets an extended network deadline. It keeps
  // Kafka's request promise open past the real 60-second database lease.
  const gatedKafka = new KafkaJS.Kafka({
    clientId: 'network-audit-gated', brokers: ['kafka:9092'],
    sasl: { mechanism: 'plain', username: process.env.KAFKA_USER, password: process.env.KAFKA_PASSWORD },
    requestTimeout: 85_000, retry: { retries: 0 }, socketFactory: proxy.socketFactory,
    logLevel: KafkaJS.logLevel.ERROR
  });
  const producerA = gatedKafka.producer({ idempotent: false, retry: { retries: 0 } });
  const producerB = kafka.producer({ idempotent: false, retry: { retries: 0 } });
  const observer = kafka.consumer({ groupId: prefix + '.observer' });
  const admin = kafka.admin();
  const records = [];
  let stopInventory;
  t.after(async () => {
    await proxy.close();
    await Promise.allSettled([observer.disconnect(), producerA.disconnect(), producerB.disconnect(), stopInventory?.()]);
    await admin.disconnect();
    await Promise.all([aDb.$disconnect(), bDb.$disconnect(), inventory.$disconnect()]);
  });
  await createTopics(kafka, prefix);
  await Promise.all([admin.connect(), producerA.connect(), producerB.connect(), observer.connect()]);
  await observer.subscribe({ topic: prefix + '.checkout', fromBeginning: true });
  await observer.run({ eachMessage: async ({ partition, message }) => {
    const event = JSON.parse(message.value.toString());
    records.push({ id: event.id, aggregateId: event.aggregateId, partition, offset: message.offset });
  } });
  stopInventory = await startWorker('inventory', inventory, { brokers: 'kafka:9092', prefix });

  const send = (producer, events, timeout) => producer.send({
    topic: prefix + '.checkout', acks: -1, timeout,
    messages: events.map(event => ({ key: event.aggregateId, value: JSON.stringify(event) }))
  });
  for (const direction of ['response', 'request']) {
    await t.test(direction === 'response' ? 'broker response held on the wire' : 'broker receives stale Produce after successor', async () => {
      const id = randomUUID();
      const productId = randomUUID();
      await inventory.stock.create({ data: { productId, onHand: 7 } });
      const head = await aDb.outboxEvent.create({ data: {
        aggregateId: id, sequence: 1, type: 'RESERVATION_REQUESTED',
        payload: { items: [{ productId, quantity: 1 }] }
      } });
      const tail = await aDb.outboxEvent.create({ data: {
        aggregateId: id, sequence: 2, type: 'PAYMENT_SUCCESS', payload: {}
      } });
      const headState = () => aDb.outboxEvent.findUniqueOrThrow({ where: { id: head.id } });
      const gate = proxy.arm(direction);
      const sendStarted = performance.now();
      let aSettled = false, aMetadata;
      const a = relay(aDb, 'checkout', async events => {
        assert.deepEqual(events.map(event => event.id), [head.id]);
        aMetadata = await send(producerA, events, 85_000);
      }).finally(() => { aSettled = true; });
      const bAck = Promise.withResolvers();
      const markB = Promise.withResolvers();
      let b, released = false;
      try {
        const blocked = await Promise.race([
          gate.blocked, a.then(() => assert.fail('A completed before the wire gate'))
        ]);
        const ownerA = await headState();
        assert.ok(ownerA.leaseToken);
        assert.equal(ownerA.publishedAt, null);
        assert.equal(await relay(bDb, 'checkout', () => assert.fail('An active lease was reclaimed')), 0);
        await eventually(async () => {
          const [row] = await bDb.$queryRaw`SELECT "leaseExpiresAt" <= clock_timestamp() AS expired
            FROM checkout.outbox_events WHERE id = ${head.id}::uuid`;
          return row.expired;
        }, 'natural lease expiry');
        assert.equal(aSettled, false);
        b = relay(bDb, 'checkout', async events => {
          assert.deepEqual(events.map(event => event.id), [head.id]);
          const result = await send(producerB, events, 6000);
          bAck.resolve(result);
          await markB.promise;
        });
        const bMetadata = await Promise.race([bAck.promise, b.then(() => assert.fail('B did not publish'))]);
        const ownerB = await headState();
        assert.ok(ownerB.leaseToken);
        assert.notEqual(ownerB.leaseToken, ownerA.leaseToken);
        assert.equal(ownerB.publishedAt, null);
        assert.equal(await relay(aDb, 'checkout', () => assert.fail('A successor bypassed an unmarked head')), 0);
        markB.resolve();
        assert.equal(await b, 1);
        let tailMetadata;
        assert.equal(await relay(bDb, 'checkout', async events => {
          assert.deepEqual(events.map(event => event.id), [tail.id]);
          tailMetadata = await send(producerB, events, 6000);
        }), 1);
        await eventually(async () => (await inventory.reservation.findUnique({ where: { id } }))?.state === 'COMMITTED',
          'successor effect before releasing A');
        const markedByB = await headState();
        assert.ok(markedByB.publishedAt);
        assert.equal(markedByB.leaseToken, null);
        assert.equal(aSettled, false);
        gate.release();
        released = true;
        assert.equal(await a, 0, 'stale publisher marked a row');
        assert.deepEqual(await headState(), markedByB);
        const response = await gate.brokerResponse;
        assert.equal(response.correlation, blocked.correlation);
        const acknowledgementMs = Math.round(performance.now() - sendStarted);
        assert.ok(acknowledgementMs >= 60_000);
        if (direction === 'request') assert.ok(response.at - sendStarted >= 60_000);
        const actual = await eventually(() => {
          const matching = records.filter(row => row.aggregateId === id);
          return matching.length >= 3 && matching;
        }, 'three broker records');
        const expected = direction === 'request'
          ? [[head.id, bMetadata], [tail.id, tailMetadata], [head.id, aMetadata]]
          : [[head.id, aMetadata], [head.id, bMetadata], [tail.id, tailMetadata]];
        assert.deepEqual(actual.map(({ id, partition, offset }) => [id, partition, offset]),
          expected.map(([eventId, metadata]) => [eventId, metadata[0].partition, metadata[0].baseOffset]));
        assert.equal(new Set(actual.map(row => row.partition)).size, 1);
        assert.ok(actual.every((row, index) => index === 0 || BigInt(row.offset) > BigInt(actual[index - 1].offset)));
        await eventually(async () => (await consumerLag(admin, prefix + '.inventory', [prefix + '.checkout']))
          .every(({ available, truncated }) => available === 0 && truncated === 0), 'inventory committed offsets');
        const stock = await inventory.stock.findUniqueOrThrow({ where: { productId } });
        assert.equal(stock.onHand, 6);
        assert.equal((await inventory.reservation.findUniqueOrThrow({ where: { id } })).state, 'COMMITTED');
        const receiptCount = await inventory.processedEvent.count({
          where: { source: 'checkout', eventId: { in: [head.id, tail.id] } }
        });
        assert.equal(receiptCount, 2);
        assert.equal(await aDb.outboxEvent.count({ where: { aggregateId: id, publishedAt: null } }), 0);
        const [commit] = await admin.fetchOffsets({ groupId: prefix + '.inventory', topics: [prefix + '.checkout'] });
        const nextOffset = commit.partitions.find(row => row.partition === actual[0].partition).offset;
        assert.equal(BigInt(nextOffset), BigInt(actual.at(-1).offset) + 1n);
        console.log(JSON.stringify({
          scenario: 'late_kafka_network_ack', gate: direction, acknowledgementMs,
          brokerResponseMs: Math.round(response.at - sendStarted), tokenChanged: true, staleMarks: 0,
          records: actual.map(row => ({ event: row.id === head.id ? 'head' : 'successor', partition: row.partition, offset: row.offset })),
          nextOffset, receiptCount, inventoryOnHand: stock.onHand, reservation: 'COMMITTED'
        }));
      } finally {
        markB.resolve();
        if (!released) {
          try { gate.release(); } catch { /* No frame was held. */ }
        }
        await Promise.allSettled([a, b]);
      }
    });
  }
  await eventually(async () => !(await aDb.outboxEvent.count({ where: { publishedAt: null } })) &&
    !(await inventory.outboxEvent.count({ where: { publishedAt: null } })), 'all audit outboxes to drain');
});

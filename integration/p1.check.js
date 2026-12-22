import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deliver } from '../backend/events/kafka.js';
import { createApp } from '../backend/app.js';
import { listen } from './fixtures.js';

test('storage failure leaves a valid Kafka delivery pending and a later attempt succeeds', async () => {
  const aggregateId = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
  const event = { version: 1, id: aggregateId, aggregateId, type: 'ORDER_PAID', source: 'checkout',
    payload: { userId: aggregateId, cartVersion: aggregateId } };
  const publications = [];
  const settings = { service: 'cart', prefix: 'test', store: { eval: async () => { throw Error('Redis unavailable'); } },
    producer: { send: async record => publications.push(record) } };
  const delivery = { topic: 'test.checkout', partition: 0, heartbeat: async () => {},
    message: { offset: '1', key: Buffer.from(aggregateId), value: Buffer.from(JSON.stringify(event)) } };
  await assert.rejects(deliver(settings, delivery), /Redis unavailable/);
  assert.equal(publications.length, 0);
  settings.store.eval = async () => 1;
  await deliver(settings, delivery);
  assert.deepEqual(publications.map(entry => entry.topic), ['test.cart']);
});

test('metrics expose readiness and bounded HTTP labels', async () => {
  const servers = [];
  const url = await listen(servers, createApp({ isReady: () => false }));
  try {
    assert.equal((await fetch(url + '/not-found')).status, 404);
    const body = await (await fetch(url + '/metrics')).text();
    assert.match(body, /flash_service_ready 0/);
    assert.match(body, /flash_http_requests_total\{status_class="4xx"\} 1/);
    assert.doesNotMatch(body, /not-found/);
  } finally {
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
  }
});

test('internal HTTP calls propagate a shared trace with the calling span as parent', async () => {
  const { requestContext, requests, internalFetch } = await import('../backend/context.js');
  const { default: express } = await import('express');
  const route = express.Router(), servers = [];
  route.get('/', (req, res) => res.json(requests.getStore()));
  const url = await listen(servers, createApp({ routes: route }));
  const parent = requestContext('aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa');
  try {
    const response = await requests.run(parent, () => internalFetch(url));
    const child = await response.json();
    assert.equal(child.traceId, parent.traceId);
    assert.equal(child.parentSpanId, parent.spanId);
    assert.equal(child.requestId, parent.requestId);
    assert.notEqual(child.spanId, parent.spanId);
  } finally {
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
  }
});

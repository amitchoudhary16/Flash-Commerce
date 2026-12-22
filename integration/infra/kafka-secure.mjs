// Run against a fresh, disposable project using the Kafka HA and TLS overlays.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const project = process.env.COMPOSE_PROJECT_NAME;
assert.ok(project && project.endsWith('-audit'), 'Use an isolated *-audit Compose project.');
const compose = (...args) => execFileSync('docker', ['compose', ...args], { encoding: 'utf8' }).trim();
const common = `
import assert from 'node:assert/strict';
import { kafkaClient } from './backend/events/kafka.js';
const kafka = kafkaClient('secure-drill', process.env.KAFKA_BROKERS);
const admin = kafka.admin();
`;
function probe(code, service = 'topics') {
  const command = service === 'topics'
    ? ['run', '--rm', '--no-deps', '-T', '--entrypoint', 'node', service]
    : ['exec', '-T', service, 'node'];
  return execFileSync('docker', ['compose', ...command, '--env-file=/run/private/env', '--input-type=module', '-'], {
    input: common + code, encoding: 'utf8', timeout: 90000
  }).trim().split('\n').at(-1);
}
function sql(database, statement) {
  return compose('exec', '-T', 'postgres', 'psql', '-XAt', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', database, '-c', statement);
}
async function until(check, description) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (check()) return;
    await delay(500);
  }
  assert.fail('Timed out waiting for ' + description);
}

for (const service of ['product', 'inventory', 'checkout', 'cart']) {
  assert.equal(probe(`
    assert.equal(process.env.KAFKA_TLS, 'true');
    assert.equal(process.env.KAFKA_USER, '${service}');
    await admin.connect();
    await admin.fetchTopicMetadata({ topics: ['flash.v1.${service}'] });
    await admin.disconnect();
    console.log('authenticated');
  `, service), 'authenticated');
}

assert.equal(probe(`
  import KafkaJS from 'kafkajs';
  import { readFileSync } from 'node:fs';
  const options = { brokers: ['kafka:9092'], retry: { retries: 0 }, connectionTimeout: 2000, logLevel: KafkaJS.logLevel.NOTHING };
  const ssl = { ca: [readFileSync(process.env.KAFKA_CA_FILE)] };
  const sasl = { mechanism: 'plain', username: process.env.KAFKA_USER, password: process.env.KAFKA_PASSWORD };
  for (const config of [
    { ssl, sasl: { ...sasl, password: 'invalid-fixture' } },
    { ssl },
    { ssl: true, sasl },
    { sasl }
  ]) {
    const denied = new KafkaJS.Kafka({ ...options, ...config }).admin();
    try {
      await assert.rejects(async () => {
        await denied.connect();
        await denied.fetchTopicMetadata({ topics: ['flash.v1.product'] });
      });
    } finally { await denied.disconnect(); }
  }
  console.log('rejected');
`), 'rejected');

assert.equal(probe(`
  const producer = kafka.producer({ retry: { retries: 0 }, allowAutoTopicCreation: false });
  await producer.connect();
  try {
    await assert.rejects(producer.send({ topic: 'flash.v1.cart', messages: [{ value: 'ACL fixture' }] }),
      error => (error.type || error.cause?.type) === 'TOPIC_AUTHORIZATION_FAILED');
  } finally { await producer.disconnect(); }
  console.log('acl-denied');
`, 'product'), 'acl-denied');

const category = randomUUID();
const before = randomUUID();
const during = randomUUID();
const after = randomUUID();
sql('flash_product', `INSERT INTO product.categories(id,slug,name) VALUES('${category}','${category}','TLS drill')`);
async function create(id) {
  sql('flash_product', `INSERT INTO product.products(id,"categoryId",title,price) VALUES('${id}','${category}','TLS drill',5)`);
  await until(() => sql('flash_inventory', `SELECT count(*) FROM "Stock" WHERE "productId"='${id}'`) === '1', 'inventory event');
  await until(() => sql('flash_product', `SELECT "publishedAt" IS NOT NULL FROM product.outbox_events WHERE "aggregateId"='${id}'`) === 't', 'outbox acknowledgement');
}
await create(before);
const leader = Number(probe(`
  await admin.connect();
  const { topics } = await admin.fetchTopicMetadata({ topics: [
    'flash.v1.product', 'flash.v1.cart', 'flash.v1.checkout', 'flash.v1.inventory', 'flash.v1.dead-letter'
  ] });
  assert.equal(topics.length, 5);
  assert.ok(topics.every(topic => topic.partitions.every(partition => partition.replicas.length === 3 && partition.isr.length === 3)));
  console.log(topics.find(topic => topic.name === 'flash.v1.product').partitions[0].leader);
  await admin.disconnect();
`));
const broker = { 1: 'kafka', 2: 'kafka-2', 3: 'kafka-3' }[leader];
assert.ok(broker);
compose('stop', broker);
try {
  await create(during);
} finally {
  compose('start', broker);
}
await create(after);
const event = sql('flash_product', `SELECT json_build_object('version',1,'id',id,'source','product','type',type,'aggregateId',"aggregateId",'payload',payload)
  FROM product.outbox_events WHERE "aggregateId"='${before}'`);
sql('flash_inventory', `UPDATE "Stock" SET "onHand"=9 WHERE "productId"='${before}'`);
const badKey = randomUUID();
assert.equal(probe(`
  import { execFileSync } from 'node:child_process';
  import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
  import { consumerLag } from './backend/events/lag.js';
  const scratch = mkdtempSync('/tmp/kafka-replay-audit-');
  const producer = kafka.producer();
  const reader = kafka.consumer({ groupId: 'secure-audit-${randomUUID()}' });
  await producer.connect();
  await reader.connect();
  await reader.subscribe({ topics: ['flash.v1.product', 'flash.v1.dead-letter'], fromBeginning: true });
  const expected = new Set(${JSON.stringify([before, during, after])});
  let deadLetter = false;
  let duplicate = 0;
  await reader.run({ eachMessage: async ({ topic, message }) => {
    if (topic.endsWith('.product')) {
      expected.delete(message.key.toString());
      if (message.key.toString() === '${before}') duplicate++;
    } else if (JSON.parse(message.value).originalKey === '${badKey}') {
      deadLetter = true;
    }
  } });
  try {
    const path = scratch + '/letter.json';
    writeFileSync(path, JSON.stringify({ topic: 'flash.v1.product', service: 'inventory',
      originalKey: '${before}', value: Buffer.from(${JSON.stringify(event)}).toString('base64') }));
    execFileSync(process.execPath, ['infra/kafka/replay.mjs', path, '--apply']);
    await producer.send({ topic: 'flash.v1.product', acks: -1,
      messages: [{ key: '${badKey}', value: 'malformed' }] });
    for (let attempt = 0; attempt < 120 && (expected.size || !deadLetter || duplicate < 2); attempt++) {
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    assert.equal(expected.size, 0);
    assert.equal(deadLetter, true);
    assert.ok(duplicate >= 2);
    await admin.connect();
    let recovered = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      const { topics } = await admin.fetchTopicMetadata({ topics: ['flash.v1.product'] });
      const lag = await consumerLag(admin, 'flash.v1.inventory', ['flash.v1.product']);
      if (topics[0].partitions.every(partition => partition.isr.length === 3) &&
          lag.every(partition => partition.available === 0 && partition.truncated === 0)) {
        recovered = true;
        break;
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    assert.ok(recovered, 'Broker returned to ISR and Inventory committed offsets');
    console.log('recovered');
  } finally {
    await admin.disconnect();
    await reader.disconnect();
    await producer.disconnect();
    rmSync(scratch, { recursive: true });
  }
`), 'recovered');
const eventId = JSON.parse(event).id;
assert.equal(sql('flash_inventory', `SELECT count(*) FROM processed_events WHERE "eventId"='${eventId}'`), '1');
assert.equal(sql('flash_inventory', `SELECT "onHand" FROM "Stock" WHERE "productId"='${before}'`), '9');
console.log('Verified Kafka TLS/SASL, ACLs, replicated events before/during/after leader restart, outbox delivery, duplicates and dead letters.');

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { kafkaClient } from '../../backend/events/kafka.js';

const brokers = process.env.KAFKA_BROKERS || '127.0.0.1:9092';
const prefix = 'flash.replay.test.' + randomUUID();
const topic = prefix + '.product';
const kafka = kafkaClient('replay-test', brokers);
const admin = kafka.admin();
const consumer = kafka.consumer({ groupId: prefix + '.verify' });
const dir = await mkdtemp(join(tmpdir(), 'flash-replay-'));
const file = join(dir, 'letter.json');
const id = randomUUID();
const value = JSON.stringify({ version: 1, source: 'product', type: 'PRODUCT_CREATED', id, aggregateId: id, payload: {} });
const replay = (...args) => promisify(execFile)(process.execPath, ['infra/kafka/replay.mjs', file, ...args],
  { env: { ...process.env, KAFKA_BROKERS: brokers, KAFKA_PREFIX: prefix }, timeout: 15000 });
try {
  await admin.connect();
  await admin.createTopics({ topics: [{ topic }] });
  const letter = { topic, service: 'inventory', originalKey: id, value: Buffer.from(value).toString('base64') };
  await writeFile(file, JSON.stringify(letter));
  await replay();
  assert.ok((await admin.fetchTopicOffsets(topic)).every(partition => partition.offset === '0'));
  await writeFile(file, JSON.stringify({ ...letter, originalKey: randomUUID() }));
  await assert.rejects(replay('--apply'), /Invalid event envelope/);
  await writeFile(file, JSON.stringify(letter));
  await replay('--apply');
  await consumer.connect();
  await consumer.subscribe({ topics: [topic], fromBeginning: true });
  const first = Promise.withResolvers();
  await consumer.run({ eachMessage: async ({ message }) => first.resolve(message) });
  let timer;
  const message = await Promise.race([first.promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(Error('Replayed event did not arrive')), 15000);
  })]).finally(() => clearTimeout(timer));
  assert.equal(message.key.toString(), id);
  assert.equal(message.value.toString(), value);
  console.log('Verified read-only preview, invalid-key rejection and broker replay preserving bytes and event ID.');
} finally {
  await consumer.disconnect();
  try { await admin.deleteTopics({ topics: [topic] }); }
  finally { await admin.disconnect(); await rm(dir, { recursive: true, force: true }); }
}

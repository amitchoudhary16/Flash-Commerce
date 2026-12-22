import { readFile } from 'node:fs/promises';
import { inputs } from '../../backend/events/handlers.js';
import { parseEvent } from '../../backend/events/envelope.js';
import { kafkaClient } from '../../backend/events/kafka.js';

const [file, flag, extra] = process.argv.slice(2);
if (!file || extra || (flag && flag !== '--apply')) throw new Error('Usage: node infra/kafka/replay.mjs LETTER.json [--apply]');
const prefix = process.env.KAFKA_PREFIX || 'flash.v1';
const letter = JSON.parse(await readFile(file, 'utf8'));
const source = typeof letter.topic === 'string' && letter.topic.slice(prefix.length + 1);
if (!source || !Object.hasOwn(inputs, source) || letter.topic !== prefix + '.' + source ||
    !Object.hasOwn(inputs, letter.service) || !Object.hasOwn(inputs[letter.service], source)) throw new Error('Invalid dead-letter route');
const value = Buffer.from(letter.value, 'base64');
const event = parseEvent(source, letter.originalKey, value);
if (!inputs[letter.service][source].includes(event.type)) throw new Error('Event type does not match dead-letter consumer');
console.info(JSON.stringify({ eventId: event.id, type: event.type, topic: letter.topic }));
if (flag === '--apply') {
  if (!process.env.KAFKA_BROKERS) throw new Error('Set KAFKA_BROKERS explicitly for replay');
  const producer = kafkaClient('dlq-replay', process.env.KAFKA_BROKERS).producer({ allowAutoTopicCreation: false });
  try {
    await producer.connect();
    await producer.send({ topic: letter.topic, acks: -1, messages: [{ key: letter.originalKey, value }] });
    console.info('Broker acknowledged replay');
  } finally { await producer.disconnect(); }
}

import { relay, kafkaClient } from '../backend/events/kafka.js';
import { testDatabase } from './fixtures.js';

const databaseUrl = new URL(process.env.PRODUCT_DATABASE_URL);
databaseUrl.searchParams.set('application_name', 'flash-relay-crash-fixture');
const db = testDatabase(databaseUrl.href);
const mode = process.argv[2];
const prefix = process.env.KAFKA_PREFIX;
const producer = kafkaClient('relay-crash', process.env.KAFKA_BROKERS).producer();
try {
  if (mode === 'after') await producer.connect();
  await relay(db, 'product', async events => {
    if (mode === 'after') {
      await producer.send({ topic: prefix + '.product', acks: -1,
        messages: events.map(event => ({ key: event.aggregateId, value: JSON.stringify(event) })) });
    }
    process.send({ ids: events.map(event => event.id) });
    await new Promise(resolve => process.once('disconnect', resolve));
    throw new Error('Crash fixture disconnected without SIGKILL');
  });
} finally {
  await producer.disconnect();
  await db.$disconnect();
}

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { consumerLag, topicRetention } from '../backend/events/lag.js';

test('Kafka lag separates readable records from expired offsets and preserves int64 precision', async () => {
  const topic = 'test.checkout';
  const admin = {
    fetchOffsets: async () => [{ topic, partitions: [
      { partition: 0, offset: '9223372036854775799' },
      { partition: 1, offset: '10' },
      { partition: 2, offset: '-1' }
    ] }],
    fetchTopicOffsets: async () => [
      { partition: 0, low: '9223372036854775790', high: '9223372036854775804' },
      { partition: 1, low: '13', high: '20' },
      { partition: 2, low: '30', high: '32' }
    ]
  };
  assert.deepEqual(await consumerLag(admin, 'inventory', [topic]), [{ topic, available: 14, truncated: 3 }]);
});

test('retention is independent for events and dead letters and defaults to unlimited', () => {
  const env = { KAFKA_EVENT_RETENTION_MS: '86400000', KAFKA_DLQ_RETENTION_BYTES: '1073741824' };
  assert.deepEqual(topicRetention('checkout', env), [
    { name: 'retention.ms', value: '86400000' }, { name: 'retention.bytes', value: '-1' }
  ]);
  assert.deepEqual(topicRetention('dead-letter', env), [
    { name: 'retention.ms', value: '-1' }, { name: 'retention.bytes', value: '1073741824' }
  ]);
  assert.throws(() => topicRetention('checkout', { KAFKA_EVENT_RETENTION_MS: '0' }), /KAFKA_EVENT_RETENTION_MS/);
});

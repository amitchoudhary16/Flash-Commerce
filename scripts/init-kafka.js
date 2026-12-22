import { createTopics, kafkaClient } from '../backend/events/kafka.js';
await createTopics(kafkaClient('setup', process.env.KAFKA_BROKERS || '127.0.0.1:9092'), process.env.KAFKA_PREFIX || 'flash.v1');

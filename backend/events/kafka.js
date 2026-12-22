import { incomingTrace, spanOperation, SpanKind, SpanStatusCode, startSpan, traced, traceParent, withSpan } from '../telemetry.js';
import { readFileSync } from 'node:fs';
import KafkaJS from "kafkajs";

import { setTimeout as delay } from 'node:timers/promises';
import { inputs, consume } from './handlers.js';
import { parseEvent } from './envelope.js';
import { InvalidEventError } from './errors.js';
import { consumerLag, topicRetention } from './lag.js';
import { gauge, increment } from '../metrics.js';
import { relay } from './relay.js';

export { relay } from './relay.js';

const { Kafka, Partitioners, logLevel, ConfigResourceTypes } = KafkaJS;


export function kafkaClient(service, brokers) {
  const tls = process.env.KAFKA_TLS === 'true';
  const ca = process.env.KAFKA_CA_FILE;
  if (process.env.KAFKA_REQUIRE_TLS === 'true' && !tls) throw new Error('This deployment requires Kafka TLS');
  if (ca && !tls) throw new Error('KAFKA_CA_FILE requires Kafka TLS');
  if (tls && (!process.env.KAFKA_USER || !process.env.KAFKA_PASSWORD)) {
    throw new Error('Kafka TLS requires SASL credentials');
  }
  const ssl = tls && (ca ? { ca: [readFileSync(ca)], rejectUnauthorized: true } : true);
  return new Kafka({ clientId: 'flash-' + service, brokers: brokers.split(','),
    sasl: process.env.KAFKA_USER ? { mechanism: 'plain', username: process.env.KAFKA_USER, password: process.env.KAFKA_PASSWORD } : undefined,
    ssl, logLevel: logLevel.ERROR, requestTimeout: 8000, retry: { retries: 4 } });
}

export async function createTopics(kafka, prefix) {
  const replicas = Number(process.env.KAFKA_REPLICATION_FACTOR || 1);
  const minIsr = Number(process.env.KAFKA_MIN_ISR || (replicas >= 3 ? 2 : 1));
  if (!Number.isInteger(replicas) || !Number.isInteger(minIsr) || minIsr < 1 || minIsr > replicas) {
    throw new Error('Invalid Kafka replication settings');
  }
  const admin = kafka.admin();
  try {
    await admin.connect();
    await admin.createTopics({ waitForLeaders: true, topics: ['product','inventory','checkout','cart','dead-letter'].map(name => ({
      topic: prefix + '.' + name, numPartitions: 3,
      replicationFactor: replicas,
      configEntries: [{ name: 'min.insync.replicas', value: String(minIsr) }, ...topicRetention(name)]
    })) });
    if (replicas > 1) {
      const topics = ['product','inventory','checkout','cart','dead-letter'].map(name => prefix + '.' + name);
      const metadata = await admin.fetchTopicMetadata({ topics });
      for (const topic of metadata.topics) {
        if (topic.partitions.some(partition => partition.replicas.length < replicas)) {
          throw new Error('Kafka topic requires replica reassignment: ' + topic.name);
        }
      }
      const configs = await admin.describeConfigs({ resources: topics.map(name => ({ type: ConfigResourceTypes.TOPIC, name, configNames: ['min.insync.replicas'] })) });
      for (const resource of configs.resources) {
        const setting = resource.configEntries.find(entry => entry.configName === 'min.insync.replicas');
        if (!(Number(setting?.configValue) >= minIsr)) {
          throw new Error('Kafka topic requires higher min.insync.replicas: ' + resource.resourceName);
        }
      }
    }
  } finally { await admin.disconnect(); }
}

function log(action, fields) {
  increment('flash_kafka_operations_total', { action });
  console.info(JSON.stringify({ action, ...fields }));
}

function publishEvent(producer, topic, key, value, parent) {
  return spanOperation('Kafka publish', () => {
    const header = traceParent() || parent;
    return producer.send({ topic, acks: -1, timeout: 6000,
      messages: [{ key, value, ...(header && { headers: { traceparent: header } }) }] });
  }, SpanKind.PRODUCER, incomingTrace(parent));
}

export async function deliver({ service, store, producer, prefix }, { topic, partition, message, heartbeat }) {
  const source = topic.slice(prefix.length + 1);
  let event, invalid;
  try {
    event = parseEvent(source, message.key, message.value);
  } catch (error) { invalid = error; }
  if (event && !inputs[service][source]?.includes(event.type)) return;
  for (let attempt = 1; attempt <= 4; attempt++) {
    try {
      if (invalid) throw invalid;
      const applied = await consume(service, store, event);
      if (service === 'cart') {
        // Redelivery retries the acknowledgement even if Redis already cleared the cart.
        const receipt = { ...event, source: 'cart', type: 'CART_PROCESSED', payload: {} };
        await publishEvent(producer, prefix + '.cart', event.aggregateId, JSON.stringify(receipt), traceParent());
      }
      if (applied && service === 'inventory') increment('flash_inventory_events_total', { event: event.type });
      if (applied && service === 'checkout') increment('flash_checkout_events_total', { event: event.type });
      log(applied ? 'consumed' : 'duplicate', { service, type: event.type, id: event.id, aggregateId: event.aggregateId });
      return;
    } catch (err) {
      log('delivery_failed', { service, topic, partition, offset: message.offset, attempt, error: err.name });
      if (attempt < 4) {
        await heartbeat();
        await delay(150 * 2 ** attempt);
        continue;
      }
      // Infrastructure failures must leave the source offset uncommitted.
      // KafkaJS retries the consumer or the service restarts in Compose.
      if (!invalid && !(err instanceof InvalidEventError)) throw err;
      // Kafka offsets advance only after the handler returns, including the DLQ ack.
      const key = [service, topic, partition, message.offset].join(':');
      await producer.send({ topic: prefix + '.dead-letter', acks: -1, messages: [{ key, value: JSON.stringify({
        service, topic, partition, offset: message.offset, originalKey: message.key?.toString(),
        value: message.value?.toString('base64'), error: err.name, reason: (invalid || err).message.slice(0, 400)
      }) }] });
      log('dead_lettered', { key });
    }
  }
}

export async function startWorker(service, store, { brokers, prefix = 'flash.v1' }) {
  const kafka = kafkaClient(service, brokers);
  const producer = kafka.producer({ retry: { retries: 0 }, createPartitioner: Partitioners.DefaultPartitioner, allowAutoTopicCreation: false });
  let consumer, stopped = false, polling;
  const sleep = new AbortController();
  async function close() {
    stopped = true;
    sleep.abort();
    await consumer?.disconnect();
    await polling;
    await producer.disconnect();
  }
  try {
    await producer.connect();
    const sources = Object.keys(inputs[service]);
    if (sources.length) {
      consumer = kafka.consumer({ groupId: prefix + '.' + service, allowAutoTopicCreation: false });
      await consumer.connect();
      await consumer.subscribe({ topics: sources.map(name => prefix + '.' + name), fromBeginning: true });
      consumer.on(consumer.events.CRASH, ({ payload }) => {
        if (!payload.restart && !stopped) {
          console.error('Kafka consumer stopped. Restarting service is required.');
          process.exit(1);
        }
      });
      await consumer.run({ eachMessage: ctx => spanOperation('Kafka consume', () =>
        deliver({ service, store, producer, prefix }, ctx), SpanKind.CONSUMER, incomingTrace(ctx.message.headers?.traceparent)) });
    }
    if (service !== 'cart') {
      const sweep = service === 'inventory' ? (await import('../inventory/events.js')).expireReservations : null;
      polling = (async () => {
        let failures = 0;
        while (!stopped) {
          try {
            if (sweep) await sweep(store);
            const count = await relay(store, service, async (events, parents) => {
              const topic = prefix + '.' + service;
              if (!traced) return producer.send({ topic, acks: -1, timeout: 6000,
                messages: events.map((event, index) => ({ key: event.aggregateId, value: JSON.stringify(event),
                  ...(parents[index] && { headers: { traceparent: parents[index] } }) })) });
              const messages = events.map((event, index) => {
                const parent = incomingTrace(parents[index]);
                const span = startSpan('Kafka publish', SpanKind.PRODUCER, parent);
                const header = withSpan(span, parent, traceParent);
                return { span, message: { key: event.aggregateId, value: JSON.stringify(event), headers: { traceparent: header } } };
              });
              try {
                return await producer.send({ topic, acks: -1, timeout: 6000, messages: messages.map(row => row.message) });
              } catch (error) {
                for (const { span } of messages) span.setStatus({ code: SpanStatusCode.ERROR });
                throw error;
              } finally {
                for (const { span } of messages) span.end();
              }
            });
            failures = 0;
            if (count) continue;
          } catch (err) {
            failures = Math.min(failures + 1, 5);
            log('relay_retry', { service, error: err.name, failures });
          }
          const backoff = failures ? Math.min(8000, 500 * 2 ** failures) + Math.floor(Math.random() * 250) : 500;
          await delay(backoff, undefined, { signal: sleep.signal }).catch(error => {
            if (error.name !== 'AbortError') throw error;
          });
        }
      })();
    }
    return close;
  } catch (err) {
    await close();
    throw err;
  }
}

export function runWorker(service, store) {
  const options = { brokers: process.env.KAFKA_BROKERS || '127.0.0.1:9092', prefix: process.env.KAFKA_PREFIX || 'flash.v1' };
  const monitor = kafkaClient(service + '-readiness', options.brokers).admin();
  let stop, closing = false, monitorConnected = false, checkedAt = 0, healthy = false, checking;
  const sources = Object.keys(inputs[service]).map(name => options.prefix + '.' + name);
  let sampling, lastSample = 0;
  if (sources.length) gauge('flash_kafka_lag_sample_timestamp_seconds', {}, 0);
  if (service !== 'cart') gauge('flash_outbox_sample_timestamp_seconds', {}, 0);
  function sample() {
    if (sampling || Date.now() - lastSample < 30_000) return;
    lastSample = Date.now();
    sampling = Promise.allSettled([
      (async () => {
        if (!sources.length) return;
        try {
          for (const { topic, available, truncated } of await consumerLag(monitor, options.prefix + '.' + service, sources)) {
            gauge('flash_kafka_lag_records', { topic }, available);
            gauge('flash_kafka_truncated_offsets', { topic }, truncated);
          }
          gauge('flash_kafka_lag_sample_timestamp_seconds', {}, Date.now() / 1000);
        } catch (err) { log('lag_sample_failed', { service, error: err.name }); }
      })(),
      (async () => {
        if (service === 'cart') return;
        try {
          // Compute the age in PostgreSQL so clock skew between hosts cannot
          // make a due row appear younger or older than it is.
          const rows = service === 'product'
            ? await store.$queryRaw`SELECT GREATEST(0, EXTRACT(EPOCH FROM now() - min("nextAttempt")))::float8 AS age, count(*)::float8 AS pending
                FROM product.outbox_events WHERE "publishedAt" IS NULL`
            : service === 'checkout'
              ? await store.$queryRaw`SELECT GREATEST(0, EXTRACT(EPOCH FROM now() - min("nextAttempt")))::float8 AS age, count(*)::float8 AS pending
                  FROM checkout.outbox_events WHERE "publishedAt" IS NULL`
              : await store.$queryRaw`SELECT GREATEST(0, EXTRACT(EPOCH FROM now() - min("nextAttempt")))::float8 AS age, count(*)::float8 AS pending
                  FROM outbox_events WHERE "publishedAt" IS NULL`;
          const { age, pending } = rows[0];
          gauge('flash_outbox_pending', {}, pending);
          gauge('flash_outbox_oldest_due_seconds', {}, age);
          gauge('flash_outbox_sample_timestamp_seconds', {}, Date.now() / 1000);
        } catch (err) { log('outbox_sample_failed', { service, error: err.name }); }
      })()
    ]).finally(() => { sampling = undefined; });
  }
  async function ready() {
    if (!stop || closing) return false;
    if (Date.now() - checkedAt < 5000) return healthy;
    checking ??= (async () => {
      try {
        if (!monitorConnected) { await monitor.connect(); monitorConnected = true; }
        sample();
        const topics = [...new Set([service, ...Object.keys(inputs[service])])].map(name => options.prefix + '.' + name);
        const metadata = await monitor.fetchTopicMetadata({ topics });
        const minIsr = Number(process.env.KAFKA_MIN_ISR || 1);
        healthy = metadata.topics.length === topics.length && metadata.topics.every(topic =>
          topic.partitions.length > 0 && topic.partitions.every(partition => partition.leader >= 0 && partition.isr.length >= minIsr));
      } catch { healthy = false; }
      checkedAt = Date.now();
      return healthy;
    })().finally(() => { checking = null; });
    return checking;
  }
  async function connect() {
    while (!closing) {
      try {
        stop = await startWorker(service, store, options);
        return;
      } catch (err) {
        log('connection_retry', { service, error: err.name });
        await delay(3000);
      }
    }
  }
  const connecting = connect();
  return { ready, async close() { closing = true; await connecting; await stop?.(); await checking; await sampling; await monitor.disconnect(); } };
}

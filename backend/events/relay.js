import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { increment } from '../metrics.js';
import { spanOperation } from '../telemetry.js';

const tables = {
  product: Prisma.sql`product.outbox_events`,
  inventory: Prisma.sql`public.outbox_events`,
  checkout: Prisma.sql`checkout.outbox_events`
};
const phaseBuckets = [5, 10, 25, 50, 100, 250, 500, 1000, 2000, 5000, 10000];

async function measure(phase, work) {
  const start = performance.now();
  try {
    return await spanOperation('Outbox ' + phase, work);
  } finally {
    const ms = performance.now() - start;
    for (const bound of phaseBuckets) {
      if (ms <= bound) increment('flash_outbox_phase_ms_bucket', { phase, le: String(bound) });
    }
    increment('flash_outbox_phase_ms_bucket', { phase, le: '+Inf' });
  }
}

export async function relay(db, service, send) {
  if (!Object.hasOwn(tables, service)) throw new Error('Unsupported outbox service');
  const table = tables[service];
  const lease = randomUUID();
  // Only the head of each aggregate may be claimed. A locked or leased head
  // also blocks successors, while other aggregates can progress independently.
  const rows = await measure('claim', () => db.$queryRaw`
    WITH candidates AS (
      SELECT item.id
      FROM ${table} item
      WHERE item."publishedAt" IS NULL
        AND item."nextAttempt" <= statement_timestamp()
        AND (item."leaseExpiresAt" IS NULL OR item."leaseExpiresAt" <= statement_timestamp())
        AND NOT EXISTS (
          SELECT 1 FROM ${table} earlier
          WHERE earlier."aggregateId" = item."aggregateId"
            AND earlier.sequence < item.sequence AND earlier."publishedAt" IS NULL
        )
      ORDER BY item."nextAttempt", item.sequence, item.id
      FOR UPDATE OF item SKIP LOCKED
      LIMIT 32
    )
    UPDATE ${table} item
      SET "leaseToken" = ${lease}::uuid,
          "leaseExpiresAt" = statement_timestamp() + interval '60 seconds'
    FROM candidates
    WHERE item.id = candidates.id
    RETURNING item.id, item.type, item."aggregateId", item.payload`);
  if (!rows.length) return 0;

  const events = rows.map(({ id, type, aggregateId, payload }) => {
    const { _flashTraceparent, ...data } = payload;
    return { version: 1, id, type, source: service, aggregateId, payload: data };
  });
  try {
    await measure('publish', () => send(events, rows.map(row => row.payload._flashTraceparent)));
  } catch (error) {
    try {
      // A partially acknowledged batch is safe to replay with its original IDs.
      await measure('retry', () => db.$executeRaw`
        UPDATE ${table}
        SET "leaseToken" = NULL, "leaseExpiresAt" = NULL,
            "relayFailures" = LEAST("relayFailures" + 1, 5),
            "nextAttempt" = statement_timestamp() + (
              LEAST(8000, 500 * power(2, "relayFailures" + 1)) + ${Math.floor(Math.random() * 250)}
            ) * interval '1 millisecond'
        WHERE "leaseToken" = ${lease}::uuid AND "publishedAt" IS NULL`);
    } catch {
      increment('flash_outbox_retry_update_failed_total', {});
      // The lease is durable, so a failed retry update is recoverable on expiry.
    }
    throw error;
  }

  // A crash here leaves the claim eligible for recovery on expiry. A previous
  // owner cannot mark rows that have since been claimed under another token.
  const published = await measure('mark', () => db.$executeRaw`
    UPDATE ${table}
    SET "publishedAt" = statement_timestamp(), "leaseToken" = NULL, "leaseExpiresAt" = NULL
    WHERE "leaseToken" = ${lease}::uuid AND "publishedAt" IS NULL`);
  increment('flash_outbox_published_total', {}, published);
  if (published !== rows.length) increment('flash_outbox_ownership_lost_total', {}, rows.length - published);
  if (published) {
    increment('flash_kafka_operations_total', { action: 'published' });
    console.info(JSON.stringify({ action: 'published', service, count: published }));
  }
  return published;
}

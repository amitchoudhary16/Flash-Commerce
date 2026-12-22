import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { increment, gauge } from './metrics.js';
import { spanOperation, SpanKind } from './telemetry.js';

import { measuredPool } from './pool-telemetry.js';

const pools = new Map();

export function instrumentedAdapter(config, role = 'primary', measurePool = false) {
  const pool = measurePool ? measuredPool(config, role) : new pg.Pool(config);
  pools.set(role, { pool, max: config.max });
  return new PrismaPg(pool, { disposeExternalPool: true });
}

export function sampleDatabasePools() {
  for (const [role, { pool, max }] of pools) {
    gauge('flash_db_pool_connections', { role, state: 'total' }, pool.totalCount);
    gauge('flash_db_pool_connections', { role, state: 'active' }, pool.totalCount - pool.idleCount);
    gauge('flash_db_pool_connections', { role, state: 'idle' }, pool.idleCount);
    gauge('flash_db_pool_connections', { role, state: 'waiting' }, pool.waitingCount);
    gauge('flash_db_pool_limit', { role }, max);
  }
}

export function traceDatabase(client) {
  return client.$extends({
    query: {
      async $allOperations({ operation, args, query }) {
        return spanOperation('PostgreSQL ' + operation, () => query(args), SpanKind.CLIENT);
      }
    }
  });
}

export async function redisOperation(operation, run) {
  try {
    const result = await spanOperation('Redis ' + operation, run, SpanKind.CLIENT);
    increment('flash_redis_operations_total', { operation, result: 'success' });
    return result;
  } catch (error) {
    increment('flash_redis_operations_total', { operation, result: 'failure' });
    throw error;
  }
}

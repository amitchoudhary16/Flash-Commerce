import { redisOperation } from '../storage-telemetry.js';
import { createHash } from 'node:crypto';

export async function cached(db, redis, path, load, replica) {
  if (!redis?.isReady && !replica) return load(db);
  const [{ version }] = await db.$queryRaw`SELECT version FROM product.cache_version WHERE id=1`;
  const key = 'catalogue:' + version + ':' + createHash('sha256').update(path).digest('hex');
  try {
    const hit = await redisOperation('catalogue_get', () => redis.get(key));
    if (hit) return JSON.parse(hit);
  } catch { /* Redis is optional for reads. */ }
  let result;
  if (replica) {
    try {
      result = await replica.$transaction(async tx => {
        const [row] = await tx.$queryRaw`SELECT version FROM product.cache_version WHERE id=1`;
        return row.version === version ? load(tx) : undefined;
      }, { isolationLevel: 'RepeatableRead' });
    } catch { /* A recovering replica can be unavailable. */ }
  }
  result ??= await load(db);
  try { await redisOperation('catalogue_set', () => redis.set(key, JSON.stringify(result), { EX: 120 })); } catch { /* Serve the database result. */ }
  return result;
}

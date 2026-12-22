import assert from 'node:assert/strict';
import { connectDatabase } from '../../backend/database.js';
import { cached } from '../../backend/product/cache.js';

const primaryUrl = new URL('postgresql://127.0.0.1:15546/flash_product');
primaryUrl.username = process.env.PGUSER;
primaryUrl.password = process.env.PGPASSWORD;
const replicaUrl = new URL(primaryUrl);
replicaUrl.port = '15547';
const primary = connectDatabase(primaryUrl.href);
const replica = connectDatabase(replicaUrl.href);
try {
  const result = await cached(primary, null, '/test/catalogue', db =>
    db.$queryRaw`SELECT pg_is_in_recovery() AS replica`, replica);
  assert.equal(result[0].replica, process.argv[2] === 'replica');
} finally { await Promise.all([primary.$disconnect(), replica.$disconnect()]); }

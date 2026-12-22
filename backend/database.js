import { PrismaClient } from '@prisma/client';
import { instrumentedAdapter, traceDatabase } from './storage-telemetry.js';

export function connectDatabase(url, role = 'primary', max = 5, measurePool = false) {
  if (!url) throw new Error('Database connection URL is missing.');
  const adapter = instrumentedAdapter({
    connectionString: url,
    max,
    ...(measurePool && { application_name: 'checkout-' + role }),
    connectionTimeoutMillis: 2000,
    statement_timeout: 2000,
    query_timeout: 3000
  }, role, measurePool);
  return traceDatabase(new PrismaClient({ adapter }));
}

export async function databaseReady(db) {
  try {
    await db.user.findFirst({ select: { id: true } });
    return true;
  } catch {
    return false;
  }
}

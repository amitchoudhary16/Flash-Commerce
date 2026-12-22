import { PrismaClient } from './generated/index.js';
import { instrumentedAdapter, traceDatabase } from '../storage-telemetry.js';

export function inventoryDatabase(url) {
  if (!url) throw new Error('INVENTORY_DATABASE_URL is required.');
  return traceDatabase(new PrismaClient({ adapter: instrumentedAdapter({ connectionString: url, max: 8 }) }));
}

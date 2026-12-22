// Child process for the crash/restart integration test. Only a test DB is allowed.
import { startWorker } from '../backend/events/kafka.js';
import { inventoryDatabase } from '../backend/inventory/database.js';
const url = process.env.INVENTORY_DATABASE_URL;
if (new URL(url).pathname !== '/flash_inventory_test') throw new Error('Inventory test database required');
const db = inventoryDatabase(url);
await startWorker('inventory', db, { brokers: process.env.KAFKA_BROKERS, prefix: process.env.KAFKA_PREFIX });
process.send('ready');

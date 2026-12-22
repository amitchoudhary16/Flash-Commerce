import { serve } from '../runtime.js';
import { createClient } from 'redis';
import { resolve } from 'node:path';
import { runWorker } from '../events/kafka.js';
import { createApp } from '../app.js';
import { connectDatabase } from '../database.js';
import { readPort } from '../config.js';
import { productRouter } from './router.js';

const db = connectDatabase(process.env.PRODUCT_DATABASE_URL);
const port = readPort(process.env.PRODUCT_PORT ?? '3001');
const redis = createClient({ ...(process.env.REDIS_URL ? { url: process.env.REDIS_URL } : { socket: { path: resolve(process.env.CATALOGUE_REDIS_SOCKET || '.local-redis/cart.sock') } }), disableOfflineQueue: true });
const replica = process.env.PRODUCT_READ_URL ? connectDatabase(process.env.PRODUCT_READ_URL, 'replica') : null;
redis.on('error', () => {});
redis.connect().catch(() => {});
const routes = productRouter({ db, redis, replica, authUrl: process.env.AUTH_URL ?? 'http://127.0.0.1:3000',
  serviceToken: process.env.PRODUCT_SERVICE_TOKEN });
async function isReady() {
  try {
    await db.product.findFirst({ select: { id: true } });
    return true;
  } catch {
    return false;
  }
}

const worker = runWorker('product', db);
serve(createApp({ routes, isReady: async () => await worker.ready() && isReady() }), port, worker, () => Promise.all([db.$disconnect(), replica?.$disconnect(), redis.destroy()]));

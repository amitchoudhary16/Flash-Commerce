import { runReconciliation } from './reconciliation.js';
import { serve } from '../runtime.js';
import { runWorker } from '../events/kafka.js';
import { createApp } from '../app.js';
import { readPort } from '../config.js';
import { connectDatabase } from '../database.js';
import { checkoutRouter } from './router.js';

const db = connectDatabase(process.env.CHECKOUT_DATABASE_URL, 'primary', 5, true);
const backgroundDb = connectDatabase(process.env.CHECKOUT_DATABASE_URL, 'background', 3, true);
const port = readPort(process.env.CHECKOUT_PORT ?? '3003');
const routes = checkoutRouter({
  db,
  paymentToken: process.env.PAYMENT_SERVICE_TOKEN,
  authUrl: process.env.AUTH_URL || 'http://127.0.0.1:3000',
  productUrl: process.env.PRODUCT_URL || 'http://127.0.0.1:3001',
  cartUrl: process.env.CART_URL || 'http://127.0.0.1:3002',
  serviceToken: process.env.PRODUCT_SERVICE_TOKEN
});

async function isReady() {
  try {
    await db.order.findFirst({ select: { id: true } });
    return true;
  } catch {
    return false;
  }
}

const worker = runWorker('checkout', backgroundDb);
const reconciliation = runReconciliation(backgroundDb);
const lifecycle = { close: () => Promise.all([worker.close(), reconciliation.close()]) };
serve(createApp({ routes, isReady: async () => await worker.ready() && isReady() }), port, lifecycle, () => Promise.all([db.$disconnect(), backgroundDb.$disconnect()]));

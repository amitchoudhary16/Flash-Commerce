import { serve } from '../runtime.js';
import { runWorker } from '../events/kafka.js';
import { createApp } from '../app.js';
import { readPort } from '../config.js';
import { cartClient } from './store.js';
import { cartRouter } from './router.js';

const client = cartClient();
client.connect().catch(() => console.error('Cart storage connection failed.'));
const routes = cartRouter({ client,
  authUrl: process.env.AUTH_URL || 'http://127.0.0.1:3000',
  productUrl: process.env.PRODUCT_URL || 'http://127.0.0.1:3001'
});
const port = readPort(process.env.CART_PORT ?? '3002');
const isReady = () => client.isReady;
const worker = runWorker('cart', client);
serve(createApp({ routes, isReady: async () => await worker.ready() && isReady() }), port, worker, () => client.destroy());

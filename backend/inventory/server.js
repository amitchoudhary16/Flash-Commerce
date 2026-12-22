import { serve } from '../runtime.js';
import { runWorker } from '../events/kafka.js';
import { createApp } from '../app.js';
import { readPort } from '../config.js';
import { inventoryDatabase } from './database.js';
import { inventoryRouter } from './router.js';

const db = inventoryDatabase(process.env.INVENTORY_DATABASE_URL);
const routes = inventoryRouter(db, process.env);
const isReady = () => db.stock.findFirst({ select: { productId: true } }).then(() => true, () => false);
const port = readPort(process.env.INVENTORY_PORT ?? '3004');
const worker = runWorker('inventory', db);
serve(createApp({ routes, isReady: async () => await worker.ready() && isReady() }), port, worker, () => db.$disconnect());

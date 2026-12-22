import express from 'express';
import cookieParser from 'cookie-parser';
import { timingSafeEqual } from 'node:crypto';
import { requireAdmin } from '../admin.js';
import { sendError } from '../errors.js';
import { readStock, uuid, getStock, InventoryError, lowStock, reserve, setStock, settle, validateStock } from './service.js';

export function inventoryRouter(db, env) {
  const token = env.INVENTORY_SERVICE_TOKEN;
  if (!token || token.length < 32) throw new Error('Inventory service credential required.');
  const router = express.Router();
  const admin = express.Router();
  const internal = express.Router();
  const json = express.json({ limit: '16kb' });
  router.use('/api/v1/admin/inventory', cookieParser(), requireAdmin(env.AUTH_URL || 'http://127.0.0.1:3000'), json, admin);
  router.get('/api/v1/inventory/by-id', async (req, res) => {
    const ids = typeof req.query.ids === 'string' ? req.query.ids.split(',') : [];
    if (!ids.length || ids.length > 50) throw new InventoryError(400, 'Supply 1–50 product IDs.');
    const rows = await readStock(db, ids.map(uuid));
    res.json({ items: rows.map(({ productId, available }) => ({ productId, available })) });
  });
  router.get('/api/v1/inventory/:id', async (req, res) => {
    try {
      const { available } = await getStock(db, req.params.id);
      res.json({ available });
    } catch (err) {
      if (err instanceof InventoryError && err.status === 404) return res.json({ available: 0 });
      throw err;
    }
  });
  admin.get('/', async (req, res) => res.json({ items: await lowStock(db, 2147483647) }));
  admin.get('/reservations', async (req, res) => {
    const items = await db.reservation.findMany({ orderBy: [{ expiresAt: 'desc' }, { id: 'asc' }],
      take: 100, include: { lines: true } });
    res.json({ items: items.map(row => ({ ...row,
      state: row.state === 'HELD' && row.expiresAt <= new Date() ? 'EXPIRED' : row.state })) });
  });
  admin.get('/low-stock', async (req, res) => {
    const threshold = req.query.threshold ?? '5';
    if (typeof threshold !== 'string' || !/^\d+$/.test(threshold)) throw new InventoryError(400, 'Invalid threshold.');
    res.json({ items: await lowStock(db, Number(threshold)) });
  });
  admin.get('/:id', async (req, res) => res.json(await getStock(db, req.params.id)));
  admin.post('/', async (req, res) => res.status(201).json(await setStock(db, req.body?.productId, req.body?.onHand, true)));
  admin.patch('/:id', async (req, res) => res.json(await setStock(db, req.params.id, req.body?.onHand, false)));

  const expected = Buffer.from('Bearer ' + token);
  router.use('/internal/inventory', (req, res, next) => {
    const actual = Buffer.from(req.get('authorization') || '');
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      return sendError(res, 401, 'UNAUTHORIZED', 'Inventory credential required.');
    }
    next();
  }, json, internal);
  internal.post('/validate', async (req, res) => {
    await validateStock(db, req.body?.items);
    res.sendStatus(204);
  });
  internal.post('/reservations', async (req, res) => res.json(await reserve(db, req.body?.reservationId, req.body?.items)));
  internal.post('/reservations/:id/commit', async (req, res) => res.json(await settle(db, req.params.id, 'COMMITTED')));
  internal.post('/reservations/:id/cancel', async (req, res) => res.json(await settle(db, req.params.id, 'CANCELLED')));
  router.use((err, req, res, next) => {
    if (err instanceof InventoryError) return sendError(res, err.status, 'INVENTORY_ERROR', err.message);
    if (err.code === 'P2002') return sendError(res, 409, 'STOCK_EXISTS', 'Stock already exists.');
    next(err);
  });
  return router;
}

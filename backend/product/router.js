import { cached } from './cache.js';
import { uploadImage } from './images.js';
import { requireAdmin } from '../admin.js';
import express from 'express';
import cookieParser from 'cookie-parser';
import { timingSafeEqual } from 'node:crypto';
import { CatalogueError, fields, id, invalid } from './input.js';
import { activeProductSummaries, listProducts, quote, retireCategory, saveProduct } from './catalogue.js';
import { sendError } from '../errors.js';

export function productRouter({ db, redis, replica, authUrl, serviceToken }) {
  if (!serviceToken || serviceToken.length < 32) throw new Error('Product service credential required.');
  const router = express.Router();
  const api = express.Router();
  router.use('/api/v1', api);
  const json = express.json({ limit: '16kb' });

  api.get('/products', async (req, res) => res.json(await cached(db, redis, req.originalUrl, reader => listProducts(reader, req.query), replica)));
  api.get('/products/by-id', async (req, res) => {
    const ids = typeof req.query.ids === 'string' ? req.query.ids.split(',') : [];
    if (!ids.length || ids.length > 50) invalid('Supply 1–50 product IDs.');
    const items = await activeProductSummaries(db, ids.map(id));
    res.json({ items });
  });
  api.get('/products/:id', async (req, res) => {
    const item = await cached(db, redis, req.originalUrl, reader => reader.product.findFirstOrThrow({ where: {
      id: id(req.params.id), retiredAt: null, category: { active: true }
    }, include: { category: true } }), replica);
    res.json(item);
  });
  api.get('/categories', async (req, res) => {
    const items = await db.category.findMany({ where: { active: true }, orderBy: [{ name: 'asc' }, { id: 'asc' }] });
    res.json({ items });
  });

  api.use('/admin', cookieParser(), requireAdmin(authUrl), json);

  api.post('/admin/images', express.raw({ type: ['image/jpeg','image/png','image/webp'], limit: '5mb' }), uploadImage);

  api.post('/admin/categories', async (req, res) => {
    const data = fields(req.body, 'category', false);
    res.status(201).json(await db.category.create({ data }));
  });
  api.patch('/admin/categories/:id', async (req, res) => {
    const where = { id: id(req.params.id), active: true };
    res.json(await db.category.update({ where, data: fields(req.body, 'category', true) }));
  });
  api.delete('/admin/categories/:id', async (req, res) => {
    await retireCategory(db, id(req.params.id));
    res.sendStatus(204);
  });

  api.post('/admin/products', async (req, res) => {
    res.status(201).json(await saveProduct(db, fields(req.body, 'product', false)));
  });
  api.patch('/admin/products/:id', async (req, res) => {
    res.json(await saveProduct(db, fields(req.body, 'product', true), id(req.params.id)));
  });
  api.delete('/admin/products/:id', async (req, res) => {
    await db.product.update({ where: { id: id(req.params.id), retiredAt: null }, data: { retiredAt: new Date() } });
    res.sendStatus(204);
  });

  router.post('/internal/products/quote', (req, res, next) => {
    const provided = Buffer.from(req.get('authorization') ?? '');
    const expected = Buffer.from('Bearer ' + serviceToken);
    if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
      return sendError(res, 401, 'UNAUTHORIZED', 'Service credential required.');
    }
    next();
  }, json, async (req, res) => {
    if (!req.body || Object.keys(req.body).length !== 1) invalid('Supply only productIds.');
    res.json({ items: await quote(db, req.body.productIds) });
  });

  router.use((err, req, res, next) => {
    if (err instanceof CatalogueError) return sendError(res, err.status, err.code, err.message);
    if (err.code === 'P2025') return sendError(res, 404, 'NOT_FOUND', 'Catalogue entry not found.');
    if (err.code === 'P2002') return sendError(res, 409, 'SLUG_TAKEN', 'Category slug already exists.');
    next(err);
  });
  return router;
}

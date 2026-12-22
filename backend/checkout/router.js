import cookieParser from 'cookie-parser';
import { requireAdmin } from '../admin.js';
import { razorpayRoutes } from './razorpay.js';
import { paymentRoute } from './payment.js';
import express from 'express';
import { requireCustomer } from '../customer.js';
import { sendError } from '../errors.js';
import { CheckoutError, orderDetails, placeOrder, recentOrders, reviewCart } from './service.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function checkoutRouter(services) {
  const { db, authUrl, serviceToken } = services;
  if (!serviceToken || serviceToken.length < 32) throw new Error('Product service credential required.');
  const router = express.Router();
  if (process.env.NODE_ENV === 'test' && process.env.ENABLE_TEST_PAYMENTS === '1') paymentRoute(router, db, services.paymentToken);
  router.get('/api/v1/admin/orders', cookieParser(), requireAdmin(authUrl), async (req, res) => {
    res.json({ items: await db.order.findMany({ take: 100, orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      select: { id: true, state: true, total: true, createdAt: true,
        payments: { select: { status: true, providerPaymentId: true, refundId: true, reconcileAttempts: true, reconcileAt: true } }, items: { select: { title: true, quantity: true } } } }) });
  });
  router.use('/api/v1', requireCustomer(authUrl));

  razorpayRoutes(router, db);

  router.get('/api/v1/checkout', async (req, res) => {
    res.json(await reviewCart(services, req.customerHeaders));
  });

  router.post('/api/v1/checkout', express.json({ limit: '1kb' }), async (req, res) => {
    const { cartVersion, quoteId } = req.body || {};
    if (typeof cartVersion !== 'string' || !uuid.test(cartVersion) ||
        typeof quoteId !== 'string' || !/^[a-f0-9]{64}$/.test(quoteId) || Object.keys(req.body).length !== 2) {
      return sendError(res, 400, 'INVALID_INPUT', 'Supply only the cart version and quote ID.');
    }
    const { created, id, cartCleared } = await placeOrder(services, req.customerId, req.customerHeaders, req.body);
    res.status(created ? 201 : 200).json({ id, cartCleared });
  });

  router.get('/api/v1/orders', async (req, res) => {
    res.json({ items: await recentOrders(db, req.customerId) });
  });

  router.get('/api/v1/orders/:id', async (req, res) => {
    const { id } = req.params;
    const order = uuid.test(id) && await orderDetails(db, req.customerId, id);
    if (!order) return sendError(res, 404, 'ORDER_NOT_FOUND', 'Order not found.');
    res.json(order);
  });

  router.use((error, req, res, next) => {
    if (error instanceof CheckoutError) return sendError(res, error.status, error.code, error.message);
    next(error);
  });
  return router;
}

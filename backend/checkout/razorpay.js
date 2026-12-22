import { increment } from '../metrics.js';
import { tracedTransaction } from '../telemetry.js';
import express from 'express';
import { randomUUID, createHmac, timingSafeEqual } from 'node:crypto';
import { CheckoutError } from './service.js';
import { isUuid } from '../events/handlers.js';

function fail(status, message) {
  throw new CheckoutError(status, 'PAYMENT_ERROR', message);
}

function signature(secret, bytes, supplied) {
  if (!secret || typeof supplied !== 'string' || !/^[a-f0-9]{64}$/i.test(supplied) ||
      !timingSafeEqual(createHmac('sha256', secret).update(bytes).digest(), Buffer.from(supplied, 'hex'))) {
    fail(400, 'Invalid payment signature.');
  }
}

function config() {
  const { RAZORPAY_KEY_ID: key, RAZORPAY_KEY_SECRET: secret, RAZORPAY_WEBHOOK_SECRET: webhook } = process.env;
  const testing = process.env.NODE_ENV === 'test' && process.env.ENABLE_TEST_PAYMENTS === '1';
  if (!secret || !webhook || !(key?.startsWith('rzp_live_') || (testing && key?.startsWith('rzp_test_')))) {
    fail(503, 'Razorpay is not configured.');
  }
  return { key, secret, webhook };
}

export async function api(path, body, headers = {}) {
  const { key, secret } = config();
  try {
    const response = await fetch('https://api.razorpay.com/v1/' + path, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(4500),
      headers: { authorization: 'Basic ' + Buffer.from(key + ':' + secret).toString('base64'), 'content-type': 'application/json', ...headers },
      body: body && JSON.stringify(body)
    });
    if (response.ok) return await response.json();
  } catch { /* An uncertain creation is reconciled by receipt on retry. */ }
  fail(503, 'Payment provider unavailable. Retry this order.');
}

async function owned(tx, id, userId) {
  if (!isUuid(id)) fail(404, 'Unknown order.');
  await tx.$queryRaw`SELECT id FROM checkout.orders WHERE id=${id}::uuid FOR UPDATE`;
  const order = await tx.order.findFirst({ where: { id, userId } });
  if (!order) fail(404, 'Unknown order.');
  return order;
}

async function intent(db, id, userId) {
  const { key } = config();
  // Persist intent before contacting Razorpay. A timeout or process death leaves
  // a recoverable receipt; the network request never holds an order row lock.
  for (let attempt = 0; attempt < 60; attempt++) {
    const lease = randomUUID();
    const result = await tracedTransaction(db, async tx => {
      const order = await owned(tx, id, userId);
      const reservation = await tx.outboxEvent.findFirst({ where: { aggregateId: id, type: 'RESERVATION_REQUESTED' } });
      if (order.state !== 'AWAITING_PAYMENT' || !reservation) fail(409, 'An active stock reservation is required.');
      const amount = order.total.times(100).toNumber();
      if (!Number.isSafeInteger(amount) || amount < 100) fail(422, 'Razorpay requires an order of at least one rupee.');
      const payment = await tx.payment.findUnique({ where: { id } });
      if (payment?.providerOrderId) return { key, order_id: payment.providerOrderId, amount, currency: 'INR' };
      const [active] = await tx.$queryRaw`SELECT id FROM checkout.payments WHERE id=${id}::uuid
        AND "reconcileLease" IS NOT NULL AND "reconcileAt">now()`;
      if (active) return null;
      await tx.payment.upsert({ where: { id }, create: { id, orderId: id, mode: 'razorpay', amount: order.total, status: 'PENDING',
        reconcileLease: lease, reconcileAt: new Date(0) },
        update: { reconcileLease: lease, reconcileAt: new Date(0) } });
      await tx.$executeRaw`UPDATE checkout.payments SET "reconcileAt"=now()+interval '2 minutes' WHERE id=${id}::uuid`;
      return { amount, created: !payment };
    });
    if (!result) { await new Promise(resolve => setTimeout(resolve, 100)); continue; }
    if (result.order_id) return result;
    if (result.created) increment('flash_payment_transitions_total', { state: 'PENDING' });
    try {
      const list = await api('orders?receipt=' + encodeURIComponent(id));
      const remote = list.items.find(item => item.receipt === id) || await api('orders', { receipt: id, amount: result.amount, currency: 'INR' });
      if (!/^order_[a-zA-Z0-9]+$/.test(remote.id) || remote.amount !== result.amount || remote.currency !== 'INR' || remote.receipt !== id) fail(502, 'Provider order mismatch.');
      await db.payment.updateMany({ where: { id, reconcileLease: lease }, data: { providerOrderId: remote.id, reconcileLease: null, reconcileAt: new Date(0) } });
      // Recheck ownership/state after the network call: cancellation may have won.
      const order = await db.order.findUniqueOrThrow({ where: { id } });
      if (order.state !== 'AWAITING_PAYMENT') fail(409, 'Order is no longer payable.');
      return { key, order_id: remote.id, amount: result.amount, currency: 'INR' };
    } catch (error) {
      await db.payment.updateMany({ where: { id, reconcileLease: lease }, data: { reconcileLease: null, reconcileAt: new Date(0) } });
      throw error;
    }
  }
  fail(409, 'Payment order is being prepared. Retry shortly.');
}

export async function finish(db, entity, outcome) {
  if (!/^pay_[a-zA-Z0-9]+$/.test(entity?.id) || typeof entity.order_id !== 'string') fail(400, 'Invalid payment identity.');
  const linked = await db.payment.findUnique({ where: { mode_providerOrderId: { mode: 'razorpay', providerOrderId: entity.order_id } } });
  if (!linked) fail(404, 'Unknown provider order.');
  const changed = await tracedTransaction(db, async tx => {
    const order = await owned(tx, linked.orderId);
    const payment = await tx.payment.findUniqueOrThrow({ where: { id: linked.id } });
    if (entity.currency !== 'INR' || entity.amount !== order.total.times(100).toNumber()) fail(409, 'Payment amount mismatch.');
    if (['REFUNDED', 'REFUND_PENDING'].includes(payment.status)) return;
    if (payment.status === outcome && payment.providerPaymentId === entity.id) return;
    if (outcome === 'FAILED' && payment.status !== 'PENDING') return;
    if (payment.status === 'CAPTURED') fail(409, 'Conflicting captured payment.');
    await tx.payment.update({ where: { id: payment.id }, data: { providerPaymentId: entity.id, status: outcome } });
    if (payment.status !== 'PENDING') {
      // A late capture after cancellation or failure requires financial reconciliation.
      await tx.order.update({ where: { id: order.id }, data: { state: 'PAYMENT_REVIEW' } });
      return 'PAYMENT_REVIEW';
    }
    const success = outcome === 'CAPTURED';
    await tx.order.update({ where: { id: order.id }, data: { state: success ? 'CONFIRMING_STOCK' : 'PAYMENT_FAILED' } });
    await tx.outboxEvent.create({ data: { aggregateId: order.id, sequence: 2, type: success ? 'PAYMENT_SUCCESS' : 'PAYMENT_FAILED', payload: {} } });
    return outcome;
  });
  if (changed) increment('flash_payment_transitions_total', { state: changed });
}

export function razorpayRoutes(router, db) {
  const json = express.json({ limit: '4kb' });
  router.post('/webhooks/razorpay', express.raw({ type: 'application/json', limit: '256kb' }), async (req, res) => {
    if (!Buffer.isBuffer(req.body)) fail(400, 'Expected a JSON webhook.');
    signature(config().webhook, req.body, req.get('x-razorpay-signature'));
    let event;
    try { event = JSON.parse(req.body); } catch { fail(400, 'Invalid webhook.'); }
    const status = { 'payment.captured': 'captured', 'payment.failed': 'failed' }[event.event];
    if (typeof status === 'string') {
      const entity = event.payload?.payment?.entity;
      if (entity?.status !== status) fail(400, 'Unexpected payment status.');
      await finish(db, entity, status.toUpperCase());
    }
    res.sendStatus(204);
  });
  router.post('/api/v1/orders/:id/payment', async (req, res) => res.json(await intent(db, req.params.id, req.customerId)));
  router.post('/api/v1/orders/:id/payment/verify', json, async (req, res) => {
    const id = req.params.id;
    if (!isUuid(id)) fail(404, 'Unknown order.');
    const payment = await db.payment.findFirst({ where: { orderId: id, mode: 'razorpay', order: { userId: req.customerId } } });
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body || {};
    if (!payment || payment.providerOrderId !== razorpay_order_id || !/^pay_[a-zA-Z0-9]+$/.test(razorpay_payment_id)) fail(400, 'Invalid payment reference.');
    signature(config().secret, payment.providerOrderId + '|' + razorpay_payment_id, razorpay_signature);
    const entity = await api('payments/' + razorpay_payment_id);
    if (entity.id !== razorpay_payment_id || entity.order_id !== payment.providerOrderId) fail(409, 'Provider payment mismatch.');
    if (entity.status === 'captured' || entity.status === 'failed') await finish(db, entity, entity.status.toUpperCase());
    res.json({ status: entity.status });
  });
  router.post('/api/v1/orders/:id/payment/cancel', async (req, res) => {
    const cancelled = await tracedTransaction(db, async tx => {
      const order = await owned(tx, req.params.id, req.customerId);
      if (order.state === 'PAYMENT_CANCELLED') return;
      if (order.state !== 'AWAITING_PAYMENT') fail(409, 'Order cannot be cancelled now.');
      const reservation = await tx.outboxEvent.findFirst({ where: { aggregateId: order.id, type: 'RESERVATION_REQUESTED' } });
      if (!reservation) fail(409, 'This order predates stock reservations.');
      await tx.payment.upsert({ where: { id: order.id }, create: { id: order.id, orderId: order.id, mode: 'razorpay', amount: order.total, status: 'CANCELLED' },
        update: { status: 'CANCELLED' } });
      await tx.order.update({ where: { id: order.id }, data: { state: 'PAYMENT_CANCELLED' } });
      await tx.outboxEvent.create({ data: { aggregateId: order.id, sequence: 2, type: 'PAYMENT_CANCELLED', payload: {} } });
      return true;
    });
    if (cancelled) increment('flash_payment_transitions_total', { state: 'CANCELLED' });
    res.sendStatus(204);
  });
}

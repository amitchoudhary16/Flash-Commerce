import { tracedTransaction } from '../telemetry.js';
import { timingSafeEqual } from 'node:crypto';
import express from 'express';
import { CheckoutError } from './service.js';

const states = { PAYMENT_SUCCESS: 'CONFIRMING_STOCK', PAYMENT_FAILED: 'PAYMENT_FAILED', PAYMENT_CANCELLED: 'PAYMENT_CANCELLED' };

export async function recordPayment(db, orderId, body) {
  if (typeof body?.type !== 'string' || !Object.hasOwn(states, body.type) || typeof body.reference !== 'string' ||
      !body.reference.trim() || body.reference.length > 200 || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(orderId)) {
    throw new CheckoutError(400, 'INVALID_PAYMENT', 'Supply the order, payment outcome and provider reference.');
  }
  orderId = orderId.toLowerCase();
  return tracedTransaction(db, async tx => {
    await tx.$queryRaw`SELECT id FROM checkout.orders WHERE id = ${orderId}::uuid FOR UPDATE`;
    const order = await tx.order.findUnique({ where: { id: orderId } });
    if (!order) throw new CheckoutError(404, 'NOT_FOUND', 'Unknown order.');
    const existing = await tx.payment.findUnique({ where: { mode_providerPaymentId: { mode: 'gateway', providerPaymentId: body.reference } } });
    if (existing?.orderId === orderId && existing.status === body.type) return;
    if (existing || !['AWAITING_PAYMENT', 'RESERVATION_EXPIRED'].includes(order.state)) {
      throw new CheckoutError(409, 'PAYMENT_CONFLICT', 'Payment conflicts with the order state.');
    }
    const reservation = await tx.outboxEvent.findUnique({ where: { aggregateId_sequence: { aggregateId: orderId, sequence: 1 } } });
    if (reservation?.type !== 'RESERVATION_REQUESTED') {
      throw new CheckoutError(409, 'LEGACY_ORDER', 'This order predates stock reservation.');
    }
    await tx.payment.create({ data: { orderId, mode: 'gateway', providerPaymentId: body.reference,
      amount: order.total, status: body.type } });
    await tx.order.update({ where: { id: orderId }, data: { state: states[body.type] } });
    await tx.outboxEvent.create({ data: { aggregateId: orderId, sequence: 2, type: body.type, payload: {} } });
  }).catch(err => {
    if (err.code === 'P2002') throw new CheckoutError(409, 'PAYMENT_CONFLICT', 'Payment reference already recorded.');
    throw err;
  });
}

export function paymentRoute(router, db, token) {
  router.post('/internal/orders/:id/payment', express.json({ limit: '2kb' }), async (req, res) => {
    const actual = Buffer.from(req.get('authorization') || '');
    const expected = Buffer.from('Bearer ' + token);
    if (!token || token.length < 32 || actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
      throw new CheckoutError(401, 'UNAUTHORIZED', 'Payment service credential required.');
    }
    await recordPayment(db, req.params.id, req.body);
    res.sendStatus(204);
  });
}

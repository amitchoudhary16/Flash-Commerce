import { increment } from '../metrics.js';
import { randomUUID } from 'node:crypto';
import { api, finish } from './razorpay.js';

// A database lease survives crashes and prevents replicas polling the same payment.
// No provider call runs inside a database transaction.
export async function reconcileOne(db) {
  const lease = randomUUID();
  const rows = await db.$queryRaw`
    UPDATE checkout.payments SET "reconcileLease"=${lease}::uuid,
      "reconcileAt"=now()+interval '2 minutes', "reconcileAttempts"="reconcileAttempts"+1
    WHERE id=(SELECT p.id FROM checkout.payments p JOIN checkout.orders o ON o.id=p."orderId"
      WHERE p.mode='razorpay' 
        AND p."reconcileAt"<=now() AND p.status<>'REFUNDED'
        AND o.state NOT IN ('PAID','COMPLETED')
      ORDER BY p."reconcileAt" FOR UPDATE OF p SKIP LOCKED LIMIT 1)
    RETURNING id, "orderId", "providerOrderId", "reconcileAttempts"`;
  const claim = rows[0];
  if (!claim) return false;
  try {
    let payment = await db.payment.findUniqueOrThrow({ where: { id: claim.id }, include: { order: true } });
    if (!payment.providerOrderId) {
      const list = await api('orders?receipt=' + encodeURIComponent(payment.orderId));
      const remote = list.items?.find(item => item.receipt === payment.orderId);
      if (remote) {
        if (!/^order_[a-zA-Z0-9]+$/.test(remote.id) || remote.amount !== payment.amount.times(100).toNumber() || remote.currency !== 'INR') throw Error('PROVIDER_MISMATCH');
        payment = await db.payment.update({ where: { id: payment.id }, data: { providerOrderId: remote.id }, include: { order: true } });
      }
    }
    if (payment.order.state === 'PAYMENT_REVIEW' && ['CAPTURED', 'REFUND_PENDING'].includes(payment.status)) {
      // PAYMENT_REVIEW is terminal for fulfilment: Inventory has rejected commit,
      // or payment arrived after a terminal failure/cancellation. Never refund PAID.
      const entity = await api('payments/' + payment.providerPaymentId);
      if (entity.id !== payment.providerPaymentId || entity.order_id !== payment.providerOrderId ||
          entity.amount !== payment.amount.times(100).toNumber() || entity.currency !== payment.currency) throw Error('PROVIDER_MISMATCH');
      const refund = payment.refundId ? await api('refunds/' + payment.refundId) :
        await api('payments/' + payment.providerPaymentId + '/refund',
          { amount: payment.amount.times(100).toNumber(), speed: 'normal' }, { 'X-Refund-Idempotency': payment.id });
      if (!/^rfnd_[a-zA-Z0-9]+$/.test(refund.id) || refund.payment_id !== payment.providerPaymentId ||
          refund.amount !== payment.amount.times(100).toNumber() || refund.currency !== payment.currency) throw Error('REFUND_MISMATCH');
      if (refund.status === 'failed') throw Error('REFUND_FAILED');
      const nextStatus = refund.status === 'processed' ? 'REFUNDED' : 'REFUND_PENDING';
      const changed = await db.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM checkout.orders WHERE id=${payment.orderId}::uuid FOR UPDATE`;
        const order = await tx.order.findUniqueOrThrow({ where: { id: payment.orderId } });
        if (order.state !== 'PAYMENT_REVIEW') throw Error('ORDER_STATE_CHANGED');
        const current = await tx.payment.update({ where: { id: payment.id }, data: { refundId: refund.id, status: nextStatus } });
        if (refund.status === 'processed') await tx.order.update({ where: { id: order.id }, data: { state: 'REFUNDED' } });
        return current.status !== payment.status;
      });
      if (changed) increment('flash_payment_transitions_total', { state: nextStatus });
    } else if (payment.providerOrderId && payment.status !== 'CAPTURED') {
      const result = await api('orders/' + payment.providerOrderId + '/payments');
      if (!Array.isArray(result.items)) throw Error('PROVIDER_MISMATCH');
      // Captures win over earlier failed attempts belonging to the same order.
      const entity = result.items.find(item => item.status === 'captured') || result.items.find(item => item.status === 'failed');
      if (entity) {
        if (entity.order_id !== payment.providerOrderId) throw Error('PROVIDER_MISMATCH');
        await finish(db, entity, entity.status.toUpperCase());
      }
    }
    await db.$executeRaw`UPDATE checkout.payments SET "reconcileAt"=now()+interval '1 minute',
      "reconcileLease"=NULL, "reconcileAttempts"=0 WHERE id=${claim.id}::uuid AND "reconcileLease"=${lease}::uuid`;
    console.info(JSON.stringify({ event: 'payment_reconciled', orderId: claim.orderId }));
  } catch {
    const delay = Math.min(3600, 30 * 2 ** Math.min(claim.reconcileAttempts, 7));
    await db.$executeRaw`UPDATE checkout.payments SET "reconcileAt"=now()+${delay}*interval '1 second',
      "reconcileLease"=NULL WHERE id=${claim.id}::uuid AND "reconcileLease"=${lease}::uuid`;
    if (claim.reconcileAttempts >= 5) increment('flash_payment_reconciliation_alerts_total', {});
    console.error(JSON.stringify({ event: 'payment_reconciliation_failed', orderId: claim.orderId,
      attempts: claim.reconcileAttempts, retrySeconds: delay, alert: claim.reconcileAttempts >= 5 }));
  }
  return true;
}

export function runReconciliation(db) {
  let stopped = false, timer, wake;
  const done = (async () => {
    while (!stopped) {
      try { for (let n = 0; n < 20 && !stopped && await reconcileOne(db); n++); }
      catch { console.error(JSON.stringify({ event: 'payment_reconciliation_unavailable' })); }
      if (!stopped) await new Promise(resolve => { wake = resolve; timer = setTimeout(resolve, 5000); });
    }
  })();
  return { async close() { stopped = true; clearTimeout(timer); wake?.(); await done; } };
}

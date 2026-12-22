import { emit } from '../events/outbox.js';

export async function checkout(tx, { aggregateId: id, type }) {
  const transitions = {
    CART_PROCESSED: ['PAID','COMPLETED'],
    STOCK_RESERVED: ['RESERVING_STOCK','AWAITING_PAYMENT'],
    STOCK_REJECTED: ['RESERVING_STOCK','STOCK_REJECTED'],
    STOCK_COMMITTED: ['CONFIRMING_STOCK','PAID'],
    COMMIT_REJECTED: ['CONFIRMING_STOCK','PAYMENT_REVIEW'],
    RESERVATION_EXPIRED: ['AWAITING_PAYMENT','RESERVATION_EXPIRED']
  };
  const [before, after] = transitions[type];
  // Expiry remains authoritative if a previously dead-lettered reservation
  // notification reaches Checkout after the hold has already expired.
  const eligible = type === 'RESERVATION_EXPIRED' ? { in: ['RESERVING_STOCK', before] } : before;
  const changes = await tx.order.updateMany({ where: { id, state: eligible }, data: { state: after } });
  if (changes.count && after === 'PAID') {
    const { userId, cartVersion } = await tx.order.findUniqueOrThrow({ where: { id } });
    await emit(tx, id, 3, 'ORDER_PAID', { userId, cartVersion });
  }
}

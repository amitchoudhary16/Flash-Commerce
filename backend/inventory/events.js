import { InvalidEventError } from '../events/errors.js';
import { emit } from '../events/outbox.js';
import { InventoryError, productCreated, reserveIn, settleIn } from './service.js';

export async function inventory(tx, event) {
  const { aggregateId: id, type, payload } = event;
  if (type === 'PRODUCT_CREATED') {
    return productCreated(tx, { type: 'ProductCreated', version: 1, data: { productId: id } });
  }
  if (type === 'RESERVATION_REQUESTED') {
    const prior = await tx.outboxEvent.findUnique({ where: { aggregateId_sequence: { aggregateId: id, sequence: 1 } } });
    if (prior?.type === 'STOCK_REJECTED') return;
    try {
      await reserveIn(tx, id, payload.items);
    } catch (err) {
      if (!(err instanceof InventoryError) || ![404, 409].includes(err.status)) throw err;
      await emit(tx, id, 1, 'STOCK_REJECTED');
    }
    return;
  }
  const paid = type === 'PAYMENT_SUCCESS';
  try {
    await settleIn(tx, id, paid ? 'COMMITTED' : 'CANCELLED');
  } catch (err) {
    if (!(err instanceof InventoryError)) throw err;
    if (err.status === 404) throw new InvalidEventError('Unknown reservation.');
    if (err.status !== 409) throw err;
    if (paid) await emit(tx, id, 3, 'COMMIT_REJECTED');
  }
}

export function expireReservations(db) {
  return db.$executeRaw`UPDATE "Reservation" SET state='EXPIRED' WHERE id IN (
    SELECT id FROM "Reservation" WHERE state='HELD' AND "expiresAt" <= clock_timestamp()
    ORDER BY "expiresAt" LIMIT 100 FOR UPDATE SKIP LOCKED)`;
}

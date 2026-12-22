import { tracedTransaction } from '../telemetry.js';
export const inputs = {
  inventory: { product: ['PRODUCT_CREATED'], checkout: ['RESERVATION_REQUESTED', 'PAYMENT_SUCCESS', 'PAYMENT_FAILED', 'PAYMENT_CANCELLED'] },
  checkout: { cart: ['CART_PROCESSED'], inventory: ['STOCK_RESERVED', 'STOCK_REJECTED', 'RESERVATION_EXPIRED', 'STOCK_COMMITTED', 'COMMIT_REJECTED'] },
  cart: { checkout: ['ORDER_PAID'] }, product: {}
};

export async function consume(service, store, event) {
  if (service === 'cart') {
    const { clearCart } = await import('../cart/events.js');
    return clearCart(store, event);
  }
  return tracedTransaction(store, async tx => {
    const inserted = await tx.processedEvent.createMany({ data: [{ source: event.source, eventId: event.id }], skipDuplicates: true });
    if (!inserted.count) return false;
    if (service === 'inventory') {
      const { inventory } = await import('../inventory/events.js');
      await inventory(tx, event);
    } else {
      const { checkout } = await import('../checkout/events.js');
      await checkout(tx, event);
    }
    return true;
  }, 'kafka_consume');
}

export function isUuid(value) {
  return typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
}

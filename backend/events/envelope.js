import { isUuid } from './handlers.js';

export function parseEvent(source, key, value) {
  const event = JSON.parse(value.toString());
  if (event?.version !== 1 || event.source !== source || !isUuid(event.id) || !isUuid(event.aggregateId) ||
      event.aggregateId !== key?.toString() || typeof event.type !== 'string' ||
      !event.payload || typeof event.payload !== 'object' || Array.isArray(event.payload)) {
    throw new Error('Invalid event envelope');
  }
  if (event.type === 'ORDER_PAID' && (!isUuid(event.payload.userId) || !isUuid(event.payload.cartVersion))) {
    throw new Error('Invalid paid cart identity');
  }
  if (event.type === 'RESERVATION_REQUESTED') {
    const { items } = event.payload;
    if (!Array.isArray(items) || items.length < 1 || items.length > 50 ||
        items.some(item => !isUuid(item?.productId) || !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 2147483647) ||
        new Set(items.map(item => item.productId.toLowerCase())).size !== items.length) {
      throw new Error('Invalid reservation items');
    }
  }
  return event;
}

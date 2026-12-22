import { redisOperation } from '../storage-telemetry.js';
import { isUuid } from '../events/handlers.js';

// The version comparison and delivery receipt survive a worker restart together.
const clearPaidCart = `
if redis.call('EXISTS',KEYS[2],KEYS[3]) > 0 then return 0 end
if redis.call('HGET',KEYS[1],'version') == ARGV[1] then redis.call('DEL',KEYS[1]) end
redis.call('MSET',KEYS[2],'1',KEYS[3],'1')
return 1`;

export function clearCart(store, event) {
  const { userId, cartVersion } = event.payload;
  if (!isUuid(userId) || !isUuid(cartVersion)) throw new Error('Invalid paid cart identity');
  return redisOperation('cart_payment', () => store.eval(clearPaidCart, { keys: ['cart:' + userId, 'paid-order:' + event.aggregateId, 'checkout-event:' + event.id], arguments: [cartVersion] }));
}

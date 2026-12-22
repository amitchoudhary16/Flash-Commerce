import { redisOperation } from '../storage-telemetry.js';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { createClient } from 'redis';

export const cartTTL = 7 * 24 * 60 * 60;
const cartSocket = resolve(process.env.CART_REDIS_SOCKET || '.local-redis/cart.sock');

export function cartClient(path) {
  const client = createClient({ ...(process.env.REDIS_URL && !path ? { url: process.env.REDIS_URL } : { socket: { path: path || cartSocket, connectTimeout: 2000 } }), disableOfflineQueue: true });
  client.on('error', () => {}); // Requests report unavailable storage as 503.
  return client;
}

// Redis runs the entire script before accepting another cart operation.
const update = `
local key = KEYS[1]
local action, product, quantity, version, ttl, ifMatch = unpack(ARGV)
if action == 'add' or action == 'set' then
  local current = redis.call('HGET', key, product)
  if action == 'set' and not current then return 'MISSING_ITEM' end
  if action == 'add' then quantity = tonumber(current or 0) + tonumber(quantity) end
  if tonumber(quantity) > 99 then return 'QUANTITY_LIMIT' end
  if not current and redis.call('HLEN', key) >= 51 then return 'CART_FULL' end
  redis.call('HSET', key, product, quantity, 'version', version)
elseif action == 'remove' then
  if redis.call('HDEL', key, product) == 1 then redis.call('HSET', key, 'version', version) end
elseif action == 'clear' then
  local current = redis.call('HGET', key, 'version')
  if ifMatch ~= '' and current and ifMatch ~= '"' .. current .. '"' then return 'CART_CHANGED' end
  redis.call('DEL', key)
end
redis.call('EXPIRE', key, ttl)
return redis.call('HGETALL', key)
`;

export async function cartOperation(client, userId, action, { productId = '', quantity = 0, ifMatch = '' } = {}) {
  const result = await redisOperation('cart', () => client.eval(update, {
    keys: ['cart:' + userId], arguments: [action, productId, String(quantity), randomUUID(), String(cartTTL), ifMatch]
  }));
  if (typeof result === 'string') return { conflict: result };
  let version = null;
  const items = [];
  for (let i = 0; i < result.length; i += 2) {
    if (result[i] === 'version') version = result[i + 1];
    else items.push({ productId: result[i], quantity: Number(result[i + 1]) });
  }
  items.sort((a, b) => a.productId.localeCompare(b.productId));
  return { items, version };
}

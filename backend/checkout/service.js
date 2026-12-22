import { spanOperation, traceParent } from '../telemetry.js';
import { internalFetch, upstreamFailure } from '../context.js';
import { createHash } from 'node:crypto';
import { randomUUID } from 'node:crypto';
import { Prisma } from '@prisma/client';

export class CheckoutError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function readJson(dependency, url, options) {
  let status;
  try {
    const response = await internalFetch(url, { ...options, signal: AbortSignal.timeout(5000), redirect: 'error' }, dependency === 'cart' ? 'Checkout cart retrieval' : 'Checkout product validation');
    status = response.status;
    if (response.status === 409) {
      throw new CheckoutError(409, 'UNAVAILABLE_PRODUCT', 'An item is unavailable. Update your cart to continue.');
    }
    if (!response.ok) throw new Error();
    return await response.json();
  } catch (error) {
    if (error instanceof CheckoutError) throw error;
    upstreamFailure(dependency, error, status);
    throw new CheckoutError(503, 'CHECKOUT_UNAVAILABLE', 'Could not check your cart and prices. Please try again.');
  }
}

export async function reviewCart({ cartUrl, productUrl, serviceToken }, headers) {
  const cart = await readJson('cart', new URL('/api/v1/cart', cartUrl), { headers });
  if (!cart.items.length) throw new CheckoutError(409, 'EMPTY_CART', 'Your cart is empty.');

  const quote = await readJson('product', new URL('/internal/products/quote', productUrl), {
    method: 'POST',
    headers: { authorization: 'Bearer ' + serviceToken, 'content-type': 'application/json' },
    body: JSON.stringify({ productIds: cart.items.map(item => item.productId) })
  });
  const products = new Map(quote.items.map(product => [product.id, product]));
  let total = new Prisma.Decimal(0);
  const items = cart.items.map(({ productId, quantity }) => {
    const product = products.get(productId);
    if (!product || product.currency !== 'INR') {
      throw new CheckoutError(409, 'UNAVAILABLE_PRODUCT', 'An item is unavailable. Update your cart to continue.');
    }
    const unitPrice = new Prisma.Decimal(product.price);
    total = total.plus(unitPrice.times(quantity));
    return { productId, quantity, title: product.title, unitPrice };
  });
  if (total.greaterThan('999999999999.99')) {
    throw new CheckoutError(409, 'TOTAL_TOO_LARGE', 'Order total is too high. Please reduce the quantity.');
  }
  const quoteId = createHash('sha256').update(JSON.stringify([cart.version, items])).digest('hex');
  return { cartVersion: cart.version, quoteId, items, total };
}

const summary = { id: true, state: true, createdAt: true, total: true };
export function recentOrders(db, userId) {
  return db.order.findMany({
    where: { userId }, select: summary, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], take: 10
  });
}

export function orderDetails(db, userId, id) {
  return db.order.findFirst({
    where: { userId, id },
    select: { ...summary, payments: { select: { status: true, amount: true, currency: true, providerPaymentId: true, refundId: true } }, items: { orderBy: { productId: 'asc' },
      select: { productId: true, title: true, quantity: true, unitPrice: true } } }
  });
}

function changed() {
  return new CheckoutError(409, 'QUOTE_CHANGED', 'Your cart or prices changed. Review the updated order.');
}

async function saveOrder(services, userId, headers, { cartVersion, quoteId }) {
  const { db } = services;
  // A cart version is unique to one set of edits, even across tabs and retries.
  const key = { userId, idempotencyKey: cartVersion };
  const lookup = () => spanOperation('Checkout idempotency lookup', () => db.order.findUnique({
    where: { userId_idempotencyKey: key }, select: { id: true, requestDigest: true }
  }));
  let order = await lookup();
  if (!order) {
    try {
      const review = await reviewCart(services, headers);
      if (review.cartVersion !== cartVersion || review.quoteId !== quoteId) throw changed();
      const id = randomUUID();
      const payload = { items: review.items.map(({ productId, quantity }) => ({ productId, quantity })) };
      const parent = traceParent();
      if (parent) payload._flashTraceparent = parent;
      // The order, lines and reservation event share one PostgreSQL statement and commit.
      // The conflict path writes nothing and looks up the winning request in a new snapshot.
      [order] = await spanOperation('Checkout atomic write', () => db.$queryRaw`
        WITH saved AS (
          INSERT INTO checkout.orders (id, "userId", "cartVersion", "requestDigest", "idempotencyKey", state, total, "updatedAt")
          VALUES (${id}::uuid, ${userId}::uuid, ${cartVersion}, ${quoteId}, ${cartVersion}, 'RESERVING_STOCK',
            ${review.total}, now())
          ON CONFLICT ("userId", "idempotencyKey") DO NOTHING
          RETURNING id
        ), lines AS (
          INSERT INTO checkout.order_items ("orderId", "productId", title, quantity, "unitPrice")
          SELECT saved.id, item."productId", item.title, item.quantity, item."unitPrice"
          FROM saved CROSS JOIN jsonb_to_recordset(${JSON.stringify(review.items)}::jsonb)
            AS item("productId" uuid, title text, quantity integer, "unitPrice" numeric)
        ), event AS (
          INSERT INTO checkout.outbox_events (id, "aggregateId", sequence, type, payload)
          SELECT ${randomUUID()}::uuid, id, 1, 'RESERVATION_REQUESTED', ${JSON.stringify(payload)}::jsonb
          FROM saved
        )
        SELECT id FROM saved`);
      if (order) return { order, created: true };
      order = await lookup();
      if (!order) throw changed();
    } catch (error) {
      // A concurrent request may already have persisted this cart version.
      if (error.status !== 409) throw error;
      order = await lookup();
      if (!order) throw error;
    }
  }
  if (order.requestDigest !== quoteId) throw changed();
  return { order, created: false };
}

export async function placeOrder(services, userId, headers, body) {
  const { order, created } = await saveOrder(services, userId, headers, body);
  return { created, id: order.id, cartCleared: false };
}

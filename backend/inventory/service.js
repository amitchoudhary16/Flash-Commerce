import { tracedTransaction } from '../telemetry.js';
import { Prisma } from './generated/index.js';

export class InventoryError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function uuid(value) {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value)) {
    throw new InventoryError(400, 'Expected a UUID.');
  }
  return value.toLowerCase();
}

export function quantity(value, minimum = 0) {
  if (!Number.isInteger(value) || value < minimum || value > 2147483647) {
    throw new InventoryError(400, 'Invalid stock quantity.');
  }
  return value;
}

function normalize(items) {
  if (!Array.isArray(items) || !items.length || items.length > 50) {
    throw new InventoryError(400, 'Supply 1–50 stock lines.');
  }
  const lines = items.map(item => ({
    productId: uuid(item?.productId), quantity: quantity(item?.quantity, 1)
  })).sort((a, b) => a.productId.localeCompare(b.productId));
  if (new Set(lines.map(line => line.productId)).size !== lines.length) {
    throw new InventoryError(400, 'Duplicate product.');
  }
  return lines;
}

// A held line stops consuming stock at its persisted database deadline,
// including while every Inventory process is offline.
async function balances(db, filter, threshold = 2147483647) {
  return db.$queryRaw`
    WITH balances AS (
      SELECT s.*, COALESCE(SUM(l.quantity) FILTER (
        WHERE r.state = 'HELD' AND r."expiresAt" > statement_timestamp()), 0)::int AS reserved
      FROM "Stock" s LEFT JOIN "ReservationLine" l USING ("productId")
      LEFT JOIN "Reservation" r ON r.id = l."reservationId"
      ${filter}
      GROUP BY s."productId"
    )
    SELECT *, "onHand" - reserved AS available FROM balances
    WHERE "onHand" - reserved <= ${threshold} ORDER BY "productId"`;
}

export function lowStock(db, threshold) {
  return balances(db, Prisma.empty, quantity(threshold));
}

function uuidList(ids) {
  return Prisma.join(ids.map(id => Prisma.sql`${id}::uuid`));
}

export async function readStock(db, ids) {
  return balances(db, Prisma.sql`WHERE s."productId" IN (${uuidList(ids)})`);
}

export async function getStock(db, productId) {
  const [row] = await readStock(db, [uuid(productId)]);
  if (!row) throw new InventoryError(404, 'Stock does not exist.');
  return row;
}

async function lockStock(tx, ids) {
  // All writers acquire the same product locks in UUID order. Read balances
  // in a subsequent READ COMMITTED statement to see the previous lock holder.
  const locked = await tx.$queryRaw`SELECT "productId" FROM "Stock" WHERE "productId" IN
    (${uuidList(ids)}) ORDER BY "productId" FOR UPDATE`;
  if (locked.length !== ids.length) throw new InventoryError(404, 'Stock does not exist.');
}

export async function setStock(db, id, count, create) {
  const productId = uuid(id);
  const onHand = quantity(count);
  return tracedTransaction(db, async tx => {
    if (create) {
      await tx.stock.create({ data: { productId, onHand } });
    } else {
      await lockStock(tx, [productId]);
      const row = await getStock(tx, productId);
      if (onHand < row.reserved) throw new InventoryError(409, 'Stock is already reserved.');
      await tx.stock.update({ where: { productId }, data: { onHand } });
    }
    return getStock(tx, productId);
  });
}

async function checkLines(db, lines) {
  const rows = await readStock(db, lines.map(line => line.productId));
  const byId = new Map(rows.map(row => [row.productId, row.available]));
  if (lines.some(line => (byId.get(line.productId) ?? 0) < line.quantity)) {
    throw new InventoryError(409, 'Insufficient stock.');
  }
}

export function validateStock(db, items) {
  return checkLines(db, normalize(items));
}

async function reservationLock(tx, id) {
  await tx.$queryRaw`SELECT 1::int AS locked FROM pg_advisory_xact_lock(hashtextextended(${id}, 0))`;
}

async function effective(tx, row) {
  const [{ expired }] = await tx.$queryRaw`SELECT clock_timestamp() >= ${row.expiresAt} AS expired`;
  return row.state === 'HELD' && expired ? { ...row, state: 'EXPIRED' } : row;
}

const lines = { orderBy: { productId: 'asc' }, select: { productId: true, quantity: true } };

export function reserve(db, key, items) {
  return tracedTransaction(db, tx => reserveIn(tx, key, items));
}

export async function reserveIn(tx, key, items) {
  const id = uuid(key);
  const requested = normalize(items);
  await reservationLock(tx, id);
  const existing = await tx.reservation.findUnique({ where: { id }, include: { lines } });
  if (existing) {
    const matches = existing.lines.length === requested.length && existing.lines.every((line, index) =>
      line.productId === requested[index].productId && line.quantity === requested[index].quantity);
    if (!matches) {
      throw new InventoryError(409, 'Reservation ID already used for different items.');
    }
    return effective(tx, existing);
  }
  await lockStock(tx, requested.map(item => item.productId));
  await checkLines(tx, requested);
  const [{ deadline }] = await tx.$queryRaw`SELECT clock_timestamp() + interval '15 minutes' AS deadline`;
  return tx.reservation.create({ data: { id, expiresAt: deadline, lines: { create: requested } }, include: { lines } });
}

export function settle(db, key, target) {
  return tracedTransaction(db, tx => settleIn(tx, key, target));
}

export async function settleIn(tx, key, target) {
  const id = uuid(key);
  if (!['COMMITTED', 'CANCELLED'].includes(target)) throw new InventoryError(400, 'Invalid transition.');
  await reservationLock(tx, id);
  await tx.$queryRaw`SELECT id FROM "Reservation" WHERE id = ${id}::uuid FOR UPDATE`;
  const row = await tx.reservation.findUnique({ where: { id }, include: { lines } });
  if (!row) throw new InventoryError(404, 'Unknown reservation.');
  if (row.state === target) return row;
  await lockStock(tx, row.lines.map(line => line.productId));
  const current = await effective(tx, row);
  if (current.state !== 'HELD') throw new InventoryError(409, 'Reservation is ' + current.state + '.');
  if (target === 'COMMITTED') {
    for (const line of row.lines) {
      await tx.stock.update({ where: { productId: line.productId }, data: { onHand: { decrement: line.quantity } } });
    }
  }
  return tx.reservation.update({ where: { id }, data: { state: target }, include: { lines } });
}

// Transport-independent ProductCreated v1 consumer. A replay must never reset stock.
export async function productCreated(db, event) {
  if (event?.type !== 'ProductCreated' || event.version !== 1) throw new InventoryError(400, 'Unsupported event.');
  const productId = uuid(event.data?.productId);
  await db.stock.createMany({ data: [{ productId, onHand: 0 }], skipDuplicates: true });
}

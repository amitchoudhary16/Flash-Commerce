import { tracedTransaction } from '../telemetry.js';
import { createHash } from 'node:crypto';
import { CatalogueError, id, invalid, price, text } from './input.js';

const active = { retiredAt: null, category: { active: true } };
const sortOptions = {
  'price-asc': ['price', 'asc'], 'price-desc': ['price', 'desc'],
  'name-asc': ['title', 'asc'], 'name-desc': ['title', 'desc']
};

export async function listProducts(db, query) {
  const { q, category, minPrice, maxPrice, sort = 'name-asc', limit = '20', cursor } = query;
  const allowed = ['q', 'category', 'minPrice', 'maxPrice', 'sort', 'limit', 'cursor'];
  if (Object.keys(query).some(key => !allowed.includes(key)) ||
      Object.values(query).some(value => typeof value !== 'string')) invalid('Invalid query parameter.');
  if (!Object.hasOwn(sortOptions, sort)) invalid('Unknown sort order.');
  if (!/^\d{1,2}$/.test(limit) || +limit < 1 || +limit > 50) invalid('Limit must be 1–50.');
  const where = { ...active };
  if (q !== undefined) {
    const contains = text(q, 100).replace(/[\\%_]/g, '\\$&');
    where.OR = ['title', 'description'].map(field => ({ [field]: { contains, mode: 'insensitive' } }));
  }
  if (category !== undefined) where.category = { active: true, slug: text(category, 100) };
  const range = {};
  if (minPrice !== undefined) range.gte = price(minPrice);
  if (maxPrice !== undefined) range.lte = price(maxPrice);
  if (Number(range.gte) > Number(range.lte)) invalid('Minimum price exceeds maximum.');
  if (Object.keys(range).length) where.price = range;

  const [field, direction] = sortOptions[sort];
  const scope = createHash('sha256').update(JSON.stringify([sort, where])).digest('base64url');
  if (cursor !== undefined) {
    try {
      if (cursor.length > 4096) invalid('Cursor too long.');
      const [key, value, lastId] = JSON.parse(Buffer.from(cursor, 'base64url').toString());
      if (key !== scope) invalid('Query changed.');
      id(lastId);
      if (field === 'price') price(value);
      else text(value, 200);
      where.AND = [{ OR: [
        { [field]: { [direction === 'asc' ? 'gt' : 'lt']: value } },
        { [field]: value, id: { gt: lastId } }
      ] }];
    } catch {
      invalid('Invalid cursor for these filters and sort.');
    }
  }

  const items = await db.product.findMany({
    where, orderBy: [{ [field]: direction }, { id: 'asc' }], take: Number(limit) + 1, include: { category: true }
  });
  let nextCursor = null;
  if (items.length > Number(limit)) {
    items.pop();
    const last = items.at(-1);
    nextCursor = Buffer.from(JSON.stringify([scope, last[field], last.id])).toString('base64url');
  }
  return { items, nextCursor };
}

async function lockCategory(tx, categoryId) {
  const [row] = await tx.$queryRaw`SELECT active FROM product.categories WHERE id = ${categoryId}::uuid FOR UPDATE`;
  if (!row?.active) throw new CatalogueError(409, 'CATEGORY_UNAVAILABLE', 'An active category is required.');
}

export function saveProduct(db, data, productId) {
  return tracedTransaction(db, async tx => {
    if (data.categoryId) await lockCategory(tx, data.categoryId);
    if (productId) return tx.product.update({ where: { id: productId, retiredAt: null }, data });
    return tx.product.create({ data });
  });
}

export function retireCategory(db, categoryId) {
  return tracedTransaction(db, async tx => {
    await lockCategory(tx, categoryId);
    const count = await tx.product.count({ where: { categoryId, retiredAt: null } });
    if (count) throw new CatalogueError(409, 'CATEGORY_IN_USE', 'Move or retire the active products first.');
    return tx.category.update({ where: { id: categoryId }, data: { active: false } });
  });
}

export function activeProductSummaries(db, ids) {
  return db.product.findMany({
    where: { ...active, id: { in: ids } },
    select: { id: true, title: true, price: true, currency: true }
  });
}

export async function quote(db, ids) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 50) invalid('Supply 1–50 product IDs.');
  const requested = [...new Set(ids.map(value => id(value).toLowerCase()))];
  const items = await activeProductSummaries(db, requested);
  if (items.length !== requested.length) throw new CatalogueError(409, 'PRODUCT_UNAVAILABLE', 'One or more products are unavailable.');
  return items;
}

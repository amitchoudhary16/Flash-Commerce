import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { databaseReady } from '../backend/database.js';
import { inventoryDatabase } from '../backend/inventory/database.js';
import { testDatabase } from './fixtures.js';
import pg from 'pg';

function client(t, key) {
  const db = testDatabase(process.env[key]);
  t.after(() => db.$disconnect());
  return db;
}

test('readiness can read the migrated auth table with the runtime login', async t => {
  const db = client(t, 'DATABASE_URL');
  assert.equal(await databaseReady(db), true);
  const [identity] = await db.$queryRaw`SELECT current_database() AS name, current_user AS login`;
  assert.deepEqual(identity, { name: 'flash_auth_test', login: 'fc_auth' });
});

test('runtime roles can connect only to their own service database', async () => {
  const targets = ['DATABASE_URL', 'PRODUCT_DATABASE_URL', 'CHECKOUT_DATABASE_URL', 'INVENTORY_DATABASE_URL']
    .map(key => new URL(process.env[key]));
  for (const url of targets) {
    if (!url.pathname.endsWith('_test')) url.pathname = '/flash_' + url.username.slice(3) + '_test';
  }
  for (const url of targets) {
    for (const target of targets) {
      const attempt = new URL(url);
      attempt.pathname = target.pathname;
      if (url.port !== target.port) {
        attempt.hostname = target.hostname;
        attempt.port = target.port;
      }
      const db = new pg.Client({ connectionString: attempt.href, connectionTimeoutMillis: 2000 });
      try {
        if (url === target) {
          await db.connect();
          const { rows } = await db.query('SELECT current_database() AS name');
          assert.equal(rows[0].name, target.pathname.slice(1));
        } else {
          await assert.rejects(db.connect(), { code: url.port === target.port ? '42501' : '28P01' });
        }
      } finally {
        await db.end();
      }
    }
  }
});

test('price keeps exact paise and a failed transaction rolls back both rows', async t => {
  const db = client(t, 'PRODUCT_DATABASE_URL');
  const slug = randomUUID();
  const rollback = new Error('end test transaction');
  await assert.rejects(db.$transaction(async tx => {
    const category = await tx.category.create({ data: { name: 'Fixture', slug } });
    const product = await tx.product.create({ data: {
      title: 'Headset', categoryId: category.id, price: '1999.95'
    } });
    const saved = await tx.product.findUniqueOrThrow({ where: { id: product.id } });
    assert.equal(saved.price.toFixed(2), '1999.95');
    throw rollback;
  }), error => error === rollback);
  assert.equal(await db.category.count({ where: { slug } }), 0);
});

test('a missing category violates the foreign key', async t => {
  const db = client(t, 'PRODUCT_DATABASE_URL');
  await assert.rejects(db.$transaction(tx => tx.product.create({ data: {
    title: 'Fixture', categoryId: randomUUID(), price: '1.00'
  } })), { code: 'P2003' });
});

test('duplicate slugs violate uniqueness and roll back', async t => {
  const db = client(t, 'PRODUCT_DATABASE_URL');
  const data = { slug: randomUUID(), name: 'Fixture' };
  await assert.rejects(db.$transaction(async tx => {
    await tx.category.create({ data });
    await tx.category.create({ data });
  }), { code: 'P2002' });
});

test('stock cannot be negative', async t => {
  assert.equal(new URL(process.env.INVENTORY_DATABASE_URL).pathname, '/flash_inventory_test');
  const db = inventoryDatabase(process.env.INVENTORY_DATABASE_URL);
  t.after(() => db.$disconnect());
  await assert.rejects(db.$executeRaw`
    INSERT INTO "Stock" ("productId","onHand")
    VALUES (${randomUUID()}::uuid, -1)`, /Code: `23514`/);
});

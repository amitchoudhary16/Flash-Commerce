import { nginxFixture } from './nginx-fixture.js';
import { reserve } from '../backend/inventory/service.js';
import { inventoryDatabase } from '../backend/inventory/database.js';
import { inventoryRouter } from '../backend/inventory/router.js';
import { createApp } from '../backend/app.js';
import { gateway } from '../backend/gateway/app.js';
import { listen } from './fixtures.js';
import { startWorker, createTopics, kafkaClient } from '../backend/events/kafka.js';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID, createHmac, createHash } from 'node:crypto';
import { chromium } from 'playwright-core';
import { createServer } from 'vite';
import { startShop } from './shop.js';

const origin = 'http://127.0.0.1:15173';
const label = 'Studio ' + randomUUID().slice(0, 8);
let browser, web, shop, productId, inventory, nginx;
const servers = [];

before(async () => {
  shop = await startShop(origin);
  const { authUrl, productUrl, productDb, cartUrl, checkoutUrl } = shop;
  assert.equal(new URL(process.env.INVENTORY_DATABASE_URL).pathname, '/flash_inventory_test');
  inventory = inventoryDatabase(process.env.INVENTORY_DATABASE_URL);
  const inventoryUrl = await listen(servers, createApp({ routes: inventoryRouter(inventory, {
    AUTH_URL: authUrl, INVENTORY_SERVICE_TOKEN: randomUUID()
  }) }));
  if (process.env.TEST_NGINX === '1') nginx = await nginxFixture({
    auth: authUrl, product: productUrl, cart: cartUrl, inventory: inventoryUrl, checkout: checkoutUrl
  });
  const gatewayUrl = nginx?.url || await listen(servers, gateway({ AUTH_URL: authUrl, PRODUCT_URL: productUrl,
    CHECKOUT_URL: checkoutUrl, CART_URL: cartUrl, INVENTORY_URL: inventoryUrl }));
  web = await createServer({ configFile: 'storefront/vite.config.js', logLevel: 'error', server: {
    port: 15173, proxy: { '/api/': gatewayUrl }
  } });
  await web.listen();
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const category = await productDb.category.create({ data: { name: label, slug: randomUUID() } });
  productId = (await productDb.product.create({ data: { categoryId: category.id, title: label, price: '125.50', description: 'Linen notebook' } })).id;
  await inventory.stock.create({ data: { productId, onHand: 60 } });
});

after(async () => {
  await browser?.close();
  await web?.close();
  await nginx?.close();
  await Promise.all(servers.map(server => new Promise(done => server.close(done))));
  await inventory?.$disconnect();
  await shop?.close();
});

test('shopper searches, opens a product, registers, renews a session and signs out', async t => {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  t.after(() => page.close());
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(origin);
  await page.getByLabel('Search', { exact: true }).fill(label);
  await page.getByRole('button', { name: 'Apply' }).click();
  await page.getByRole('link').filter({ has: page.getByRole('heading', { name: label }) }).click();
  await page.waitForURL(origin + '/products/' + productId);
  await page.getByRole('heading', { level: 1, name: label }).waitFor();
  await page.getByText('₹125.50', { exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  await page.getByRole('link', { name: 'Sign in', exact: true }).click();
  await page.getByRole('link', { name: 'Create an account' }).click();
  const email = randomUUID() + '@example.test';
  const password = randomUUID();
  await page.getByLabel('Name', { exact: true }).fill('Storefront shopper');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Create account' }).click();
  await page.getByText(email).waitFor();
  await page.context().clearCookies({ name: 'fc_access' });
  await page.reload();
  await page.getByText(email).waitFor();
  assert.ok((await page.context().cookies()).some(c => c.name === 'fc_access'));
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByRole('link', { name: 'Sign in', exact: true }).click();
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByText(email).waitFor();
  assert.deepEqual(errors, []);
});

test('administrator manages categories and products through the storefront', async t => {
  const page = await browser.newPage();
  t.after(() => page.close());
  const email = randomUUID() + '@example.test';
  await page.goto(origin + '/register');
  await page.getByLabel('Name', { exact: true }).fill('Storefront admin');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(randomUUID());
  await page.getByRole('button', { name: 'Create account' }).click();
  await page.getByText(email).waitFor();
  await page.goto(origin + '/admin');
  await page.waitForURL('**/account');
  for (const path of ['/admin/orders','/admin/inventory/reservations']) {
    assert.equal((await page.request.get(origin + '/api/v1' + path)).status(), 403);
  }
  await shop.authDb.user.update({ where: { email }, data: { role: 'ADMIN' } });
  await page.reload();
  await page.getByRole('link', { name: 'Manage' }).click();
  await page.getByRole('button', { name: 'Categories', exact: true }).click();
  await page.getByRole('button', { name: 'New category' }).click();
  const category = 'Textiles ' + randomUUID().slice(0, 8);
  await page.getByLabel('Name', { exact: true }).fill(category);
  await page.getByLabel('Slug').fill(randomUUID());
  await page.getByRole('button', { name: 'Save category' }).click();
  const categoryRow = page.getByRole('listitem').filter({ hasText: category });
  await categoryRow.getByRole('button', { name: 'Edit' }).click();
  await page.getByLabel('Name', { exact: true }).fill(category + ' collection');
  await page.getByRole('button', { name: 'Save category' }).click();
  await page.getByText('Category saved.').waitFor();
  await page.getByRole('button', { name: 'Products', exact: true }).click();
  await page.getByRole('button', { name: 'New product' }).click();
  const title = 'Napkin ' + randomUUID().slice(0, 8);
  const realFetch = globalThis.fetch;
  const imageUrl = 'https://res.cloudinary.com/fixture/image/upload/catalogue.png';
  Object.assign(process.env, { CLOUDINARY_CLOUD_NAME: 'fixture', CLOUDINARY_API_KEY: 'fixture', CLOUDINARY_API_SECRET: randomUUID() });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (String(url) !== 'https://api.cloudinary.com/v1_1/fixture/image/upload') return realFetch(url, options);
    assert.ok(options.body.get('file').size);
    const signed = 'allowed_formats=jpg,jpeg,png,webp&timestamp=' + options.body.get('timestamp') + process.env.CLOUDINARY_API_SECRET;
    assert.equal(options.body.get('signature'), createHash('sha256').update(signed).digest('hex'));
    return Response.json({ secure_url: imageUrl });
  });
  await page.getByLabel('Upload product image').setInputFiles({ name: 'catalogue.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j1xkAAAAASUVORK5CYII=', 'base64') });
  await page.getByLabel('Title').fill(title);
  await page.getByLabel('Price').fill('199.99');
  await page.getByLabel('Category', { exact: true }).selectOption({ label: category + ' collection' });
  await page.getByRole('button', { name: 'Save product' }).click();
  await page.getByText('Product saved.').waitFor();
  await page.getByLabel('Search catalogue').fill(title);
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  const row = page.getByRole('listitem').filter({ hasText: title });
  await row.getByRole('button', { name: 'Edit' }).click();
  await page.getByLabel('Price').fill('249.95');
  await page.getByRole('button', { name: 'Save product' }).click();
  await row.getByText(/249.95/).waitFor();
  assert.equal((await shop.productDb.product.findFirstOrThrow({ where: { title } })).imageUrl, imageUrl);
  await page.getByRole('button', { name: 'Inventory', exact: true }).click();
  await page.getByLabel('Find product').fill(title);
  await page.getByLabel('Stock product').selectOption({ label: title });
  await page.getByLabel('On hand').fill('4');
  await page.getByRole('button', { name: 'Update stock' }).click();
  await page.getByText('Stock updated.').waitFor();
  await page.getByLabel(/Show low stock/).check();
  await page.getByRole('listitem').filter({ hasText: title }).getByText('4 on hand · 0 reserved · 4 available').waitFor();
  const reservationId = randomUUID();
  await reserve(inventory, reservationId, [{ productId, quantity: 1 }]);
  const order = await shop.checkoutDb.order.create({ data: { userId: randomUUID(), cartVersion: randomUUID(),
    requestDigest: randomUUID(), idempotencyKey: randomUUID(), total: '5', state: 'COMPLETED' } });
  await page.getByRole('button', { name: 'Reservations', exact: true }).click();
  await page.getByRole('listitem').filter({ hasText: reservationId }).getByText(/HELD/).waitFor();
  await page.getByRole('button', { name: 'Orders', exact: true }).click();
  await page.getByRole('listitem').filter({ hasText: order.id }).getByText(/COMPLETED/).waitFor();
  await page.getByRole('button', { name: 'Products', exact: true }).click();
  await page.getByLabel('Search catalogue').fill(title);
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await row.getByRole('button', { name: 'Retire' }).click();
  await page.getByRole('button', { name: 'Confirm retirement' }).click();
  await page.getByText('No products found.').waitFor();
  await page.getByRole('button', { name: 'Categories', exact: true }).click();
  await categoryRow.getByRole('button', { name: 'Retire' }).click();
  await page.getByRole('button', { name: 'Confirm retirement' }).click();
  await page.getByText('Category retired.').waitFor();
  await categoryRow.waitFor({ state: 'detached' });
});

async function fillCart(t) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  t.after(() => page.close());
  await page.goto(origin + '/products/' + productId);
  await page.getByRole('link', { name: 'Sign in to add to cart' }).click();
  await page.getByRole('link', { name: 'Create an account' }).click();
  await page.getByLabel('Name', { exact: true }).fill('Cart shopper');
  await page.getByLabel('Email').fill(randomUUID() + '@example.test');
  await page.getByLabel('Password').fill(randomUUID());
  await page.getByRole('button', { name: 'Create account' }).click();
  await page.getByRole('button', { name: 'Add to cart' }).click();
  await page.getByRole('link', { name: 'View cart' }).click();
  await page.getByRole('heading', { name: label }).waitFor();
  assert.equal(await page.getByLabel('Quantity').inputValue(), '1');
  await page.getByLabel('Quantity').fill('3');
  await page.getByText('Update your quantities before checkout.').waitFor();
  assert.equal(await page.getByRole('link', { name: 'Checkout' }).count(), 0);
  await page.getByRole('button', { name: 'Update', exact: true }).click();
  await page.getByText('Quantity updated.').waitFor();
  return page;
}

test('shopper returns to product after signup, adds, edits, reloads and removes a cart line', async t => {
  const page = await fillCart(t);
  await page.reload();
  await page.getByRole('heading', { name: label }).waitFor();
  assert.equal(await page.getByLabel('Quantity').inputValue(), '3');
  await page.getByText('Subtotal').getByText('₹376.50').waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.getByRole('button', { name: 'Remove', exact: true }).click();
  await page.getByRole('heading', { name: 'Your cart is empty' }).waitFor();
  await page.reload();
  await page.getByRole('heading', { name: 'Your cart is empty' }).waitFor();
});

test('shopper reviews a changed price, orders once, and reopens the saved receipt', async t => {
  const page = await fillCart(t);
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.getByRole('link', { name: 'Checkout' }).click();
  await page.getByRole('heading', { name: 'Review your order' }).waitFor();
  await page.getByText('3 × ₹125.50').waitFor();
  await page.getByRole('complementary').getByText('₹376.50').waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  await shop.productDb.product.update({ where: { id: productId }, data: { price: '126.25' } });
  await page.getByRole('button', { name: 'Place order' }).click();
  await page.getByRole('alert').getByText(/prices changed/).waitFor();
  await page.getByRole('button', { name: 'Review changes' }).click();
  await page.getByRole('complementary').getByText('₹378.75').waitFor();
  await page.context().clearCookies({ name: 'fc_access' });
  await page.getByRole('button', { name: 'Place order' }).click();
  await page.waitForURL('**/orders/*');
  const receipt = page.url();
  const id = receipt.split('/').at(-1);
  await page.getByRole('heading', { name: 'Order placed' }).waitFor();
  await page.getByText('Order #' + id).waitFor();
  await page.getByText('Reserving stock').waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.reload();
  await page.getByText('3 × ₹126.25').waitFor();
  await page.getByRole('link', { name: 'Cart', exact: true }).click();
  await page.getByRole('link', { name: 'Checkout' }).waitFor();
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByRole('link', { name: 'My account' }).click();
  await page.getByRole('link', { name: /Order #/ }).click();
  await page.waitForURL(receipt);
  await page.getByRole('complementary').getByText('₹378.75').waitFor();
  assert.deepEqual(errors, []);
});

test('customer pays through the gateway and receives a completed order and cleared cart', async t => {
  const options = { brokers: process.env.KAFKA_BROKERS || '127.0.0.1:9092', prefix: 'flash.browser.' + randomUUID() };
  const kafka = kafkaClient('browser', options.brokers);
  await createTopics(kafka, options.prefix);
  const workers = [];
  t.after(async () => {
    await Promise.all(workers.map(stop => stop()));
    const admin = kafka.admin();
    await admin.connect();
    try { await admin.deleteTopics({ topics: ['product','cart','inventory','checkout','dead-letter'].map(k => options.prefix + '.' + k) }); }
    finally { await admin.disconnect(); }
  });
  for (const [name, store] of [['inventory', inventory], ['checkout', shop.checkoutDb], ['cart', shop.redis.client]]) {
    workers.push(await startWorker(name, store, options));
  }
  const secret = randomUUID();
  Object.assign(process.env, { RAZORPAY_KEY_ID: 'rzp_test_browser', RAZORPAY_KEY_SECRET: secret, RAZORPAY_WEBHOOK_SECRET: randomUUID() });
  const providerId = 'order_' + randomUUID().replaceAll('-', '');
  const paymentId = 'pay_' + randomUUID().replaceAll('-', '');
  let amount;
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (!String(url).startsWith('https://api.razorpay.com/v1/')) return realFetch(url, options);
    if (String(url).includes('?receipt=')) return Response.json({ items: [] });
    if (options.method === 'POST') {
      const body = JSON.parse(options.body); amount = body.amount;
      return Response.json({ ...body, id: providerId });
    }
    return Response.json({ id: paymentId, order_id: providerId, amount, currency: 'INR', status: 'captured' });
  });
  const page = await fillCart(t);
  const signature = createHmac('sha256', secret).update(providerId + '|' + paymentId).digest('hex');
  await page.route('https://checkout.razorpay.com/v1/checkout.js', route => route.fulfill({
    contentType: 'application/javascript', body: 'window.Razorpay = class { constructor(options){this.options=options} open(){this.options.handler(' +
      JSON.stringify({ razorpay_order_id: providerId, razorpay_payment_id: paymentId, razorpay_signature: signature }) + ')} }'
  }));
  await page.getByRole('link', { name: 'Checkout' }).click();
  await page.getByRole('button', { name: 'Place order' }).click();
  await page.getByRole('button', { name: 'Pay with Razorpay' }).click();
  await page.getByText('Completed', { exact: true }).waitFor();
  await page.getByText('CAPTURED ' + paymentId).waitFor();
  await page.getByRole('link', { name: 'Cart', exact: true }).click();
  await page.getByRole('heading', { name: 'Your cart is empty' }).waitFor();
});

test('Redis serves catalogue reads and database changes invalidate lists and details', async () => {
  const category = await shop.productDb.category.create({ data: { name: label, slug: randomUUID() } });
  const title = randomUUID();
  const item = await shop.productDb.product.create({ data: { title, categoryId: category.id, price: '11' } });
  const paths = ['/api/v1/products?q=' + title, '/api/v1/products/' + item.id];
  const read = async path => (await fetch(origin + path)).json();
  for (const path of paths) {
    const first = await read(path);
    const [{ version }] = await shop.productDb.$queryRaw`SELECT version FROM product.cache_version WHERE id=1`;
    const key = 'catalogue:' + version + ':' + createHash('sha256').update(path).digest('hex');
    assert.deepEqual(JSON.parse(await shop.redis.client.get(key)), first);
    assert.deepEqual(await read(path), first);
  }
  await shop.productDb.category.update({ where: { id: category.id }, data: { name: 'Renamed' } });
  assert.equal((await read(paths[0])).items[0].category.name, 'Renamed');
  assert.equal((await read(paths[1])).category.name, 'Renamed');
  await shop.productDb.product.update({ where: { id: item.id }, data: { retiredAt: new Date() } });
  assert.equal((await read(paths[0])).items.length, 0);
  assert.equal((await fetch(origin + paths[1])).status, 404);
});

import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { createApp } from '../backend/app.js';
import { authRouter } from '../backend/auth/router.js';
import { cartRouter } from '../backend/cart/router.js';
import { checkoutRouter } from '../backend/checkout/router.js';
import { productRouter } from '../backend/product/router.js';
import { listen, testDatabase } from './fixtures.js';
import { redisFixture } from './redis-fixture.js';

export async function startShop(origin) {
  const authDb = testDatabase(process.env.DATABASE_URL);
  const productDb = testDatabase(process.env.PRODUCT_DATABASE_URL);
  const checkoutDb = testDatabase(process.env.CHECKOUT_DATABASE_URL);
  const servers = [];
  const serve = routes => listen(servers, createApp({ routes, trustedProxies: process.env.TEST_NGINX === '1' ? '127.0.0.1' : '' }));
  const redis = await redisFixture();
  const { privateKey } = generateKeyPairSync('ed25519');
  const serviceToken = randomUUID();
  const authUrl = await serve(authRouter({ db: authDb, privateKey, origin, redis: redis.client }));
  const productUrl = await serve(productRouter({ db: productDb, redis: redis.client, authUrl, serviceToken }));
  const cartUrl = await serve(cartRouter({ client: redis.client, authUrl, productUrl }));
  const checkoutUrl = await serve(checkoutRouter({ db: checkoutDb, authUrl, productUrl, cartUrl, serviceToken }));

  async function close() {
    await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
    await redis.close();
    await Promise.all([authDb.$disconnect(), productDb.$disconnect(), checkoutDb.$disconnect()]);
  }
  return { authDb, productDb, checkoutDb, redis, authUrl, productUrl, cartUrl, checkoutUrl, close };
}

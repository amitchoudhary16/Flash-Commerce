import { readFileSync, writeFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

const roles = parseEnv(readFileSync('.local-postgres/roles.env', 'utf8'));
const product = parseEnv(readFileSync('.env.product', 'utf8'));
if (!roles.CHECKOUT_DATABASE_URL || !product.PRODUCT_SERVICE_TOKEN) {
  throw new Error('Missing checkout database role or product credential.');
}
writeFileSync('.env.checkout', [
  'CHECKOUT_DATABASE_URL=' + roles.CHECKOUT_DATABASE_URL,
  'PRODUCT_SERVICE_TOKEN=' + product.PRODUCT_SERVICE_TOKEN, ''
].join('\n'), { mode: 0o600, flag: 'wx' });

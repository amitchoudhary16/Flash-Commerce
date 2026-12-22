import { readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { parseEnv } from 'node:util';

const config = parseEnv(readFileSync('.local-postgres/roles.env', 'utf8'));
if (!config.PRODUCT_DATABASE_URL) throw new Error('Missing local Product database role.');
writeFileSync('.env.product', [
  'PRODUCT_DATABASE_URL=' + config.PRODUCT_DATABASE_URL,
  'PRODUCT_SERVICE_TOKEN=' + randomBytes(32).toString('hex'), ''
].join('\n'), { mode: 0o600, flag: 'wx' });

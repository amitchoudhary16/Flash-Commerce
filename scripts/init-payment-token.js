import { appendFileSync, readFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { parseEnv } from 'node:util';

const file = '.env.checkout';
const env = parseEnv(readFileSync(file, 'utf8'));
if (!env.PAYMENT_SERVICE_TOKEN) {
  appendFileSync(file, '\nPAYMENT_SERVICE_TOKEN=' + randomBytes(32).toString('hex') + '\n');
}

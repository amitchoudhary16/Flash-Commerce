import { generateKeyPairSync } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const { privateKey } = generateKeyPairSync('ed25519');
writeFileSync('.local-postgres/auth-signing.pem', privateKey.export({ format: 'pem', type: 'pkcs8' }), {
  flag: 'wx', mode: 0o600
});

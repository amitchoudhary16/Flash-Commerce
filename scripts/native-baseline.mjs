import { execFileSync } from 'node:child_process';

const [action, owner] = process.argv.slice(2);
const source = process.env.LEGACY_SOURCE;
const url = new URL(process.env.MIGRATION_DATABASE_URL);
if (url.hostname !== '127.0.0.1' || url.port !== (process.env.FLASH_NATIVE_DB_PORT || '55432') ||
    !['auth', 'product', 'checkout'].includes(owner) ||
    !['flash_commerce', 'flash_commerce_auth_test', 'flash_' + owner, 'flash_' + owner + '_test'].includes(source)) {
  throw new Error('Expected a project-local migration target.');
}
url.pathname = '/' + source;
const args = action === 'deploy' ? ['deploy', '--config', 'prisma.config.js'] :
  ['resolve', '--applied', '202612230001_service_baseline', '--config', 'backend/' + owner + '/prisma.config.js'];
if (action === 'resolve') url.searchParams.set('schema', owner);
else if (action !== 'deploy') throw new Error('Unsupported migration action.');
execFileSync('node_modules/.bin/prisma', ['migrate', ...args], {
  stdio: 'inherit', env: { ...process.env, MIGRATION_DATABASE_URL: url.href }
});

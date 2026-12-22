import { existsSync } from 'node:fs';
import { spawn } from 'node:child_process';

const children = [];
let stopping = false;
function stop(code) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  for (const child of children) child.kill('SIGTERM');
}

function start(args, env = {}) {
  const child = spawn(process.execPath, args, { stdio: 'inherit', env: { ...process.env, ...env } });
  children.push(child);
  child.on('error', error => { console.error(error.message); stop(1); });
  child.on('exit', code => stop(code ?? 1));
}

process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));
start(['backend/gateway/server.js']);
const authUrl = 'http://127.0.0.1:3000';
start(['--env-file=.env', 'backend/server.js'], { APP_ORIGIN: 'http://127.0.0.1:5173', PORT: '3000' });
start(['--env-file=.env.product', 'backend/product/server.js'], { AUTH_URL: authUrl, PRODUCT_PORT: '3001' });
start(['backend/cart/server.js'], { AUTH_URL: authUrl, PRODUCT_URL: 'http://127.0.0.1:3001', CART_PORT: '3002' });
start(['--env-file=.env.checkout', 'backend/checkout/server.js'], {
  AUTH_URL: authUrl, PRODUCT_URL: 'http://127.0.0.1:3001', CART_URL: 'http://127.0.0.1:3002', CHECKOUT_PORT: '3003'
});
if (existsSync('.env.inventory')) {
  start(['--env-file=.env.inventory', 'backend/inventory/server.js'], { AUTH_URL: authUrl });
}
start(['node_modules/vite/bin/vite.js', '--config', 'storefront/vite.config.js'], {
  AUTH_URL: authUrl, PRODUCT_URL: 'http://127.0.0.1:3001', CART_URL: 'http://127.0.0.1:3002',
  CHECKOUT_URL: 'http://127.0.0.1:3003'
});

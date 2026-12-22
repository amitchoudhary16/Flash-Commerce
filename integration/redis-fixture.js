import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { cartClient } from '../backend/cart/store.js';

// Isolate each run on a private Unix socket and keep its AOF across restart tests.
export async function redisFixture() {
  const dir = await mkdtemp('/tmp/flash-cart-');
  const path = join(dir, 'cart.sock');
  let server;
  async function start() {
    server = spawn('redis-server', ['--port', '0', '--unixsocket', path, '--dir', dir,
      '--appendonly', 'yes', '--appendfsync', 'everysec'], { stdio: ['ignore', 'pipe', 'inherit'] });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.once('exit', code => reject(new Error('Redis exited: ' + code)));
      server.stdout.on('data', data => {
        if (/ready to accept connections/i.test(data.toString())) resolve();
      });
    });
  }
  async function stop() {
    if (server.exitCode !== null || server.signalCode !== null) return;
    const done = once(server, 'exit');
    server.kill('SIGTERM');
    await done;
  }
  await start();
  const client = cartClient(path);
  await client.connect();
  return { client, stop, start, async close() {
    if (client.isOpen) client.destroy();
    await stop();
    await rm(dir, { recursive: true });
  } };
}

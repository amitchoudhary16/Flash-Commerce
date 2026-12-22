// Disposable fixture. Its delay is controlled with a local container file.
import http from 'node:http';
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

http.createServer(async (req, res) => {
  if (req.url === '/internal/products/quote' && existsSync('/tmp/delay-product-quote')) {
    await delay(6500);
    if (res.destroyed) return;
  }
  const headers = { ...req.headers, host: 'product:3001' };
  const upstream = http.request({ hostname: 'product', port: 3001, path: req.url, method: req.method, headers }, incoming => {
    res.writeHead(incoming.statusCode, incoming.headers);
    incoming.pipe(res);
  });
  upstream.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end(); });
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
}).listen(3080, '0.0.0.0');

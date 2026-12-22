import http from 'node:http';
import express from 'express';

const routes = [
  [/^\/api\/v1\/(?:auth|admin\/me)(?:\/|$)/, 'AUTH', 3000],
  [/^\/api\/v1\/(?:products|categories|admin\/(?:products|categories|images))(?:\/|$)/, 'PRODUCT', 3001],
  [/^\/api\/v1\/cart(?:\/|$)/, 'CART', 3002],
  [/^(?:\/webhooks\/razorpay$|\/api\/v1\/(?:checkout|orders|admin\/orders)(?:\/|$))/, 'CHECKOUT', 3003],
  [/^\/api\/v1\/(?:admin\/)?inventory(?:\/|$)/, 'INVENTORY', 3004]
];

export function gateway(env) {
  const app = express();
  app.use((req, res) => {
    const path = req.url.split('?')[0];
    const route = routes.find(([pattern]) => pattern.test(path));
    if (!route || !/^\/[a-zA-Z0-9/_-]+$/.test(path)) return res.sendStatus(404);
    const [, name, port] = route;
    const target = new URL(env[name + '_URL'] || 'http://127.0.0.1:' + port);
    const headers = { ...req.headers, host: target.host, connection: 'close' };
    delete headers['proxy-authorization'];
    headers['x-forwarded-for'] = req.socket.remoteAddress;
    headers['x-forwarded-proto'] = req.socket.encrypted ? 'https' : 'http';
    const upstream = http.request(target, { method: req.method, path: req.url, headers }, response => {
      res.writeHead(response.statusCode, response.headers);
      response.on('error', () => res.destroy());
      response.pipe(res);
    });
    upstream.setTimeout(30000, () => upstream.destroy());
    upstream.on('error', () => {
      if (!res.headersSent) res.status(502).json({ message: 'Service temporarily unavailable.' });
      else res.destroy();
    });
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });
  return app;
}

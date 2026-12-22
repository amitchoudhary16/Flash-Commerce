import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import { createApp } from '../backend/app.js';
import { listen } from './fixtures.js';

test('explicit proxy trust separates clients and ignores forged headers from untrusted peers', async () => {
  for (const [trustedProxies, expected] of [['127.0.0.1', [200, 429, 200]], ['', [200, 429, 429]]]) {
    const servers = [], routes = express.Router();
    routes.use(rateLimit({ windowMs: 60000, limit: 1, validate: false }));
    routes.get('/', (req, res) => res.json({ ip: req.ip, secure: req.secure }));
    const url = await listen(servers, createApp({ routes, trustedProxies }));
    try {
      for (const [index, ip] of ['198.51.100.1', '198.51.100.1', '198.51.100.2'].entries()) {
        const res = await fetch(url, { headers: { 'x-forwarded-for': ip, 'x-forwarded-proto': 'https' } });
        assert.equal(res.status, expected[index]);
        if (res.ok) assert.deepEqual(await res.json(), { ip: trustedProxies ? ip : '127.0.0.1', secure: !!trustedProxies });
      }
    } finally { await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve)))); }
  }
});

import { sampleDatabasePools } from './storage-telemetry.js';
import { incomingTrace, SpanKind, SpanStatusCode, startSpan, traced, withSpan } from './telemetry.js';
import { increment, metrics } from './metrics.js';
import { randomUUID } from 'node:crypto';
import { failureKind, requests, requestContext } from './context.js';
import express from 'express';

import { sendError } from './errors.js';

export function createApp({ isReady = () => true, routes, trustedProxies = process.env.TRUSTED_PROXIES || '' } = {}) {
  const app = express();
  app.disable('x-powered-by');
  // Trust explicit peer addresses only; never trust a client-supplied hop count.
  app.set('trust proxy', trustedProxies ? trustedProxies.split(',').map(value => value.trim()) : false);

  app.get('/metrics', async (req, res) => {
    const ready = !app.locals.draining && await Promise.resolve().then(isReady).catch(() => false);
    sampleDatabasePools();
    metrics(res, ready);
  });

  app.use((req, res, next) => {
    const incoming = req.get('x-request-id');
    res.locals.requestId = /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(incoming || '') ? incoming : randomUUID();
    const incomingParent = req.get('traceparent');
    const context = requestContext(res.locals.requestId, incomingParent);
    const operational = !['/health/live', '/health/ready'].includes(req.path);
    const parent = operational && traced ? incomingTrace(incomingParent) : null;
    const span = parent && startSpan('HTTP ' + req.method, SpanKind.SERVER, parent, { 'http.request.method': req.method });
    if (span) Object.assign(context, { traceId: span.spanContext().traceId, spanId: span.spanContext().spanId });
    const start = Date.now();
    res.once('close', () => {
      if (span && !res.writableFinished) {
        span.setStatus({ code: SpanStatusCode.ERROR });
        span.end();
      }
    });
    res.once('finish', () => {
      if (span) {
        span.setAttribute('http.response.status_code', res.statusCode);
        if (res.statusCode >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
        span.end();
      }
      const durationMs = Date.now() - start;
      if (operational) {
        const labels = { status_class: Math.floor(res.statusCode / 100) + 'xx' };
        increment('flash_http_requests_total', labels);
        increment('flash_http_request_duration_seconds_total', labels, durationMs / 1000);
        const auth = /^\/api\/v1\/auth\/(login|register)\/?$/.exec(req.path);
        if (auth) increment('flash_auth_requests_total', { operation: auth[1], status: String(res.statusCode) });
        if (req.path === '/api/v1/checkout' && res.statusCode >= 400) increment('flash_checkout_failures_total', labels);
      }
      console.info(JSON.stringify({ event: 'http_request', service: process.env.SERVICE_NAME,
        ...context, method: req.method, status: res.statusCode, durationMs }));
    });
    res.set('X-Request-Id', res.locals.requestId);
    res.set('Cache-Control', 'no-store');
    if (span) withSpan(span, parent, () => requests.run(context, next));
    else requests.run(context, next);
  });

  app.get('/health/live', (req, res) => {
    res.json({ status: 'live' });
  });

  app.get('/health/ready', async (req, res) => {
    if (!app.locals.draining && await isReady()) {
      return res.json({ status: 'ready' });
    }
    sendError(res, 503, 'NOT_READY', 'Service temporarily unavailable.');
  });

  if (routes) app.use(routes);

  app.use((req, res) => {
    sendError(res, 404, 'NOT_FOUND', 'Route not found.');
  });

  app.use((error, req, res, next) => {
    if (res.headersSent) {
      return next(error);
    }
    if (error.type === 'entity.parse.failed') return sendError(res, 400, 'INVALID_JSON', 'Invalid JSON.');
    if (error.type === 'entity.too.large') return sendError(res, 413, 'BODY_TOO_LARGE', 'Request too large.');
    const code = typeof error.code === 'string' && /^P\d{4}$/.test(error.code) ? error.code : undefined;
    console.error(JSON.stringify({ event: 'request_failed', requestId: res.locals.requestId, code, kind: failureKind(error) }));
    sendError(res, 500, 'INTERNAL_ERROR', 'Internal server error.');
  });

  return app;
}

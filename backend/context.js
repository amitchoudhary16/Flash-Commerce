import { traceParent, spanOperation, SpanKind } from './telemetry.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';

export const requests = new AsyncLocalStorage();

export function requestContext(requestId, traceparent) {
  const parent = /^00-([a-f0-9]{32})-([a-f0-9]{16})-([a-f0-9]{2})$/.exec(traceparent || '');
  const valid = parent && !/^0+$/.test(parent[1]) && !/^0+$/.test(parent[2]);
  return {
    requestId,
    traceId: valid ? parent[1] : randomBytes(16).toString('hex'),
    parentSpanId: valid ? parent[2] : undefined,
    spanId: randomBytes(8).toString('hex')
  };
}

export function internalFetch(url, options = {}, operation = 'HTTP upstream') {
  const context = requests.getStore();
  if (!context) return fetch(url, options);
  const headers = new Headers(options.headers);
  headers.set('x-request-id', context.requestId);
  return spanOperation(operation, () => {
    headers.set('traceparent', traceParent() || '00-' + context.traceId + '-' + context.spanId + '-00');
    return fetch(url, { ...options, headers });
  }, SpanKind.CLIENT);
}


export function failureKind(error) {
  const code = error?.cause?.code || error?.code;
  if (error?.name === 'TimeoutError' || code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') return 'timeout';
  if (code === 'ECONNREFUSED') return 'connection_refused';
  if (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET') return 'connection_reset';
  if (/^P[0-9]{4}$/.test(code || '')) return code;
  if (error?.message === 'timeout exceeded when trying to connect') return 'db_pool_timeout';
  if (error?.message === 'Query read timeout') return 'db_query_timeout';
  return 'unclassified';
}

export function upstreamFailure(dependency, error, status) {
  const context = requests.getStore();
  if (!context) return;
  console.warn(JSON.stringify({ event: 'upstream_failed', requestId: context.requestId,
    traceId: context.traceId, dependency, kind: status >= 400 ? 'http_status' : failureKind(error), status }));
}

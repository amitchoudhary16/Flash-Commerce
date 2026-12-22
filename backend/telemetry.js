import { context, propagation, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { NodeTracerProvider, BatchSpanProcessor } from '@opentelemetry/sdk-trace-node';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { increment, gauge } from './metrics.js';

const endpoint = process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT;
const provider = endpoint && new NodeTracerProvider({
  resource: resourceFromAttributes({ 'service.name': process.env.SERVICE_NAME || 'flash-commerce' }),
  spanProcessors: [new BatchSpanProcessor(new OTLPTraceExporter({ url: endpoint, timeoutMillis: 3000 }), {
    maxQueueSize: 1024, maxExportBatchSize: 128, exportTimeoutMillis: 4000
  })]
});
if (provider) provider.register({ contextManager: new AsyncLocalStorageContextManager() });
const tracer = trace.getTracer('flash-commerce');
export const traced = Boolean(provider);
export { context, SpanKind, SpanStatusCode };

export function traceParent() {
  const headers = {};
  propagation.inject(context.active(), headers);
  return headers.traceparent;
}

export function incomingTrace(traceparent) {
  const value = Buffer.isBuffer(traceparent) ? traceparent.toString() : traceparent;
  return propagation.extract(context.active(), typeof value === 'string' ? { traceparent: value } : {});
}

export function startSpan(name, kind, parent, attributes = {}) {
  return tracer.startSpan(name, { kind, attributes }, parent);
}

export function withSpan(span, parent, run) {
  return context.with(trace.setSpan(parent, span), run);
}

export async function spanOperation(name, run, kind = SpanKind.INTERNAL, parent = context.active()) {
  if (!traced) return run();
  const span = startSpan(name, kind, parent);
  try {
    return await withSpan(span, parent, run);
  } catch (error) {
    span.setStatus({ code: SpanStatusCode.ERROR });
    throw error;
  } finally {
    span.end();
  }
}

export async function shutdownTelemetry() {
  if (!provider) return;
  const timeout = AbortSignal.timeout(4500);
  await Promise.race([provider.shutdown(), new Promise(resolve => timeout.addEventListener('abort', resolve, { once: true }))]);
}

// Preserve the producing span until the transaction's outbox row is relayed.
export async function tracedTransaction(db, run, operation) {
  const started = performance.now();
  let entered;
  const parent = traceParent();
  try {
    const result = await db.$transaction(async tx => {
      entered = performance.now();
      observeTransaction('acquire', entered - started);
      if (parent) await tx.$queryRaw`SELECT set_config('flash.traceparent', ${parent}, true)`;
      return run(tx);
    });
    observeTransaction('execute', performance.now() - entered);
    increment('flash_db_transactions_total', { result: 'success' });
    return result;
  } catch (error) {
    if (entered !== undefined) observeTransaction('execute', performance.now() - entered);
    else observeTransaction('acquire', performance.now() - started);
    const code = typeof error?.code === 'string' && /^P\d{4}$/.test(error.code) ? error.code : 'other';
    increment('flash_db_transactions_total', { result: code });
    if (code === 'P2028') {
      const message = typeof error.message === 'string' ? error.message : '';
      const reason = /timeout|expired/i.test(message) ? 'timeout' : /acquir|wait|start/i.test(message) ? 'acquisition' : 'other';
      increment('flash_db_transaction_p2028_total', { reason });
      console.error(JSON.stringify({ event: 'db_transaction_failed', code, reason, operation,
        message: message.slice(0, 240), metaCode: typeof error.meta?.code === 'string' ? error.meta.code.slice(0, 40) : undefined }));
    }
    throw error;
  }
}

function observeTransaction(phase, durationMs) {
  const buckets = [10, 25, 50, 100, 250, 500, 1000, 2000, 5000];
  for (const bound of buckets) if (durationMs <= bound) increment('flash_db_transaction_duration_ms_bucket', { phase, le: String(bound) });
  increment('flash_db_transaction_duration_ms_bucket', { phase, le: '+Inf' });
  gauge('flash_db_transaction_duration_ms_last', { phase }, Math.round(durationMs * 10) / 10);
}

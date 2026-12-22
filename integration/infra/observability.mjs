// Use only a disposable *-audit Compose project. This restarts services and writes fixture data.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

assert.ok(process.env.COMPOSE_PROJECT_NAME?.endsWith('-audit'));
const origin = process.env.PUBLIC_ORIGIN;
const grafana = 'http://127.0.0.1:' + process.env.GRAFANA_PORT;
const prom = 'http://127.0.0.1:' + process.env.PROMETHEUS_PORT;
const password = readFileSync(process.env.GRAFANA_ADMIN_PASSWORD_FILE, 'utf8').trim();
const auth = { authorization: 'Basic ' + Buffer.from('admin:' + password).toString('base64') };
const sentinel = randomUUID();
const compose = (...args) => execFileSync('docker', ['compose', ...args], { encoding: 'utf8' }).trim();

async function until(check, description, attempts = 100) {
  for (let n = 0; n < attempts; n++) {
    try {
      const result = await check();
      if (result) return result;
    } catch (error) {
      if (error instanceof assert.AssertionError) throw error;
    }
    await delay(1000);
  }
  assert.fail('Timed out waiting for ' + description);
}

async function json(url, headers = {}) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(5000) });
  return response.ok ? response.json() : undefined;
}

async function api(path, method, body, credentials = {}, expected = 200) {
  const response = await fetch(origin + '/api/v1' + path, {
    method, body: body && JSON.stringify(body),
    headers: { origin, 'content-type': 'application/json', ...credentials }
  });
  assert.equal(response.status, expected, method + ' ' + path);
  return { response, data: await response.json() };
}

const { response, data } = await api('/auth/register', 'POST',
  { name: 'Observability fixture', email: sentinel + '@example.test', password: randomUUID() }, {}, 201);
const cookies = Object.fromEntries(response.headers.getSetCookie().map(cookie => cookie.split(';')[0].split('=')));
const credentials = { cookie: 'fc_access=' + cookies.fc_access, 'x-csrf-token': cookies.fc_csrf };
compose('exec', '-T', 'postgres', 'psql', '-U', 'postgres', '-d', 'flash_auth', '-v', 'ON_ERROR_STOP=1', '-c',
  `UPDATE auth.users SET role='ADMIN' WHERE id='${data.user.id}'`);
const category = await api('/admin/categories', 'POST', { name: 'Tracing fixture', slug: sentinel }, credentials, 201);
const product = await api('/admin/products', 'POST', { title: 'Tracing fixture', categoryId: category.data.id, price: '25.50' }, credentials, 201);
const id = product.data.id;
await until(async () => (await fetch(origin + '/api/v1/admin/inventory/' + id, { headers: credentials })).status === 200, 'inventory initialization');
await api('/admin/inventory/' + id, 'PATCH', { onHand: 3 }, credentials);
await api('/cart/items', 'POST', { productId: id, quantity: 1 }, credentials);
const review = await api('/checkout', 'GET', null, credentials);
const order = await api('/checkout', 'POST', {
  quoteId: review.data.quoteId, cartVersion: review.data.cartVersion
}, credentials, 201);

function gatewayTrace(requestId) {
  const lines = compose('logs', '--no-log-prefix', '--no-color', 'gateway').split('\n');
  for (const line of lines) {
    if (!line.includes(requestId)) continue;
    const log = JSON.parse(line);
    if (log.requestId === requestId) return log.traceId;
  }
}
async function checkTrace(request, services, spans) {
  const traceId = await until(() => gatewayTrace(request.headers.get('x-request-id')), 'gateway trace ID');
  const url = grafana + '/api/datasources/proxy/uid/flash-tempo/api/traces/' + traceId;
  await until(async () => {
    const trace = await json(url, auth);
    const batches = trace?.batches || trace?.resourceSpans || [];
    const names = batches.flatMap(batch => batch.resource.attributes
      .filter(attribute => attribute.key === 'service.name').map(attribute => attribute.value.stringValue));
    const seenSpans = batches.flatMap(batch => batch.scopeSpans.flatMap(scope => scope.spans.map(span => span.name)));
    if (!services.every(name => names.includes(name)) || !spans.every(name => seenSpans.includes(name))) return false;
    const serialized = JSON.stringify(trace);
    for (const secret of [sentinel, cookies.fc_access, cookies.fc_csrf, id, order.data.id, 'http.target', 'net.sock.peer.addr']) {
      assert.ok(!serialized.includes(secret), 'Unexpected sensitive trace content');
    }
    return true;
  }, 'correlated and sanitized trace ' + services.join(', '));
  return url;
}
const search = await api('/products?q=' + sentinel, 'GET');
await checkTrace(search.response, ['gateway', 'product'], ['PostgreSQL findMany']);
await checkTrace(product.response, ['gateway', 'product', 'auth', 'inventory'], ['Kafka publish', 'Kafka consume']);
await checkTrace(review.response, ['gateway', 'checkout', 'cart', 'auth', 'product'], ['Redis cart']);
const traceUrl = await checkTrace(order.response, ['gateway', 'checkout', 'inventory', 'auth'],
  ['Kafka publish', 'Kafka consume']);

console.log('Verified gateway, service, storage and Kafka spans with sensitive attributes removed.');
await until(async () => (await api('/orders/' + order.data.id, 'GET', null, credentials)).data.state === 'AWAITING_PAYMENT',
  'reserved order');
const cancelled = await fetch(origin + '/api/v1/orders/' + order.data.id + '/payment/cancel', {
  method: 'POST', headers: { origin, ...credentials }
});
assert.equal(cancelled.status, 204);

const dashboard = await until(() => json(grafana + '/api/dashboards/uid/flash-commerce', auth), 'provisioned dashboard');
const query = dashboard.dashboard.panels[0].targets[0].expr;
const queryUrl = grafana + '/api/datasources/proxy/uid/flash-prometheus/api/v1/query?query=' + encodeURIComponent(query);
await until(async () => {
  await api('/products', 'GET');
  return (await json(queryUrl, auth))?.data.result.some(row => Number(row.value[1]) > 0);
}, 'dashboard live HTTP series');
for (const metric of ['flash_db_pool_connections', 'flash_redis_operations_total', 'flash_kafka_lag_records',
  'flash_outbox_pending', 'flash_inventory_events_total', 'flash_checkout_events_total', 'flash_storage_disk_used_percent', 'flash_payment_transitions_total']) {
  await until(async () => (await json(prom + '/api/v1/query?query=' + metric))?.data.result.length, metric);
}

if (process.env.BACKUP_DIRECTORY) {
  await until(async () => (await json(prom + '/api/v1/query?query=flash_backup_healthy'))?.data.result.length === 2,
    'backup monitoring');
}
console.log('Verified the provisioned dashboard is querying live metrics.');

compose('stop', 'redis');
try {
  await until(async () => (await json(prom + '/api/v1/alerts'))?.data.alerts.some(alert =>
    alert.labels.alertname === 'CommerceRedisUnavailable' && alert.state === 'firing'), 'Redis outage alert', 150);
  await until(() => compose('exec', '-T', 'product', 'node', '-e', `
    fetch('http://alertmanager:9093/api/v2/alerts').then(r=>r.json()).then(rows=>console.log(rows.some(r=>r.labels.alertname==='CommerceRedisUnavailable')))
  `) === 'true', 'Alertmanager receipt');
} finally {
  compose('start', 'redis');
}
await until(async () => (await json(prom + '/api/v1/alerts'))?.data.alerts.every(alert =>
  alert.labels.alertname !== 'CommerceRedisUnavailable'), 'alert resolution');
console.log('Verified the Redis alert fired, reached Alertmanager and resolved.');
compose('restart', 'grafana', 'prometheus', 'tempo', 'collector', 'alertmanager');
await until(() => json(traceUrl, auth), 'stored trace after restart');
await until(async () => (await json(queryUrl, auth))?.data.result.length, 'dashboard after restart');
console.log('Verified HTTP and Kafka trace correlation, data sanitization, Prometheus metrics, Grafana data, outage alert delivery and recovery after restart.');

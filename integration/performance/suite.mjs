import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';

const project = process.env.COMPOSE_PROJECT_NAME;
const origin = process.env.PUBLIC_ORIGIN;
const run = process.env.PERF_FIXTURE_ID;
assert.match(project || '', /^flash-perf-[a-f0-9]{10}$/);
assert.match(run || '', /^[a-f0-9]{32}$/);
assert.match(origin || '', /^http:\/\/localhost:\d+$/);
assert.ok(process.env.PERF_RESULTS);

const execute = (args, input) => execFileSync('docker', args, { input, encoding: 'utf8', timeout: 90_000 }).trim();
const compose = (...args) => execute(['compose', ...args]);
assert.equal(compose('port', 'gateway', '8080'), '127.0.0.1:' + new URL(origin).port);
const node = (service, code, ...args) => execute(
  ['compose', 'exec', '-T', service, 'node', '--env-file=/run/private/env', '--input-type=module', '-', ...args], code
);
assert.equal(node('checkout', `
  if (process.env.NODE_ENV !== 'test' || process.env.ENABLE_TEST_PAYMENTS !== '1' ||
      process.env.RAZORPAY_KEY_ID || process.env.RAZORPAY_KEY_SECRET) process.exit(1);
  console.log(process.env.PERF_FIXTURE_ID);
`), run);

const sql = (service, statement) => compose('exec', '-T', 'postgres', 'psql', '-XAt', '-v', 'ON_ERROR_STOP=1',
  '-U', 'postgres', '-d', 'flash_' + service, '-c', statement);
const outboxes = { product: 'product.outbox_events', inventory: 'public.outbox_events', checkout: 'checkout.outbox_events' };
function outboxQuery(table) {
  return `SELECT json_build_object('service', current_database(), 'pending', count(*), 'oldestDueMs',
    coalesce(round(greatest(0, extract(epoch FROM clock_timestamp() - min("nextAttempt"))) * 1000), 0))
    FROM ${table} WHERE "publishedAt" IS NULL`;
}

const outboxSnapshotArgs = ['compose', 'exec', '-T', 'postgres', 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1',
  '-U', 'postgres', '-d', 'flash_product', '-c', outboxQuery(outboxes.product),
  '-c', '\\connect flash_inventory', '-c', outboxQuery(outboxes.inventory),
  '-c', '\\connect flash_checkout', '-c', outboxQuery(outboxes.checkout)];
function parseOutboxSnapshot(output) {
  const records = output.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(records.length, 3);
  return Object.fromEntries(records.map(({ service, pending, oldestDueMs }) =>
    [service.replace(/^flash_/, ''), { pending, oldestDueMs }]));
}
function outboxAge() {
  return parseOutboxSnapshot(execute(outboxSnapshotArgs));
}

async function drainOutbox() {
  const started = Date.now();
  const samples = [];
  await eventually(() => {
    const services = outboxAge();
    samples.push({ elapsedMs: Date.now() - started, services });
    return Object.values(services).every(row => row.pending === 0);
  }, 'all three outboxes to drain');
  return samples;
}

const postgresCapacity = sql('checkout', 'SHOW max_connections');
const statementStatistics = sql('checkout', "SELECT EXISTS (SELECT FROM pg_extension WHERE extname = 'pg_stat_statements')");
const postgresSessions = () => JSON.parse(sql('checkout', `
  SELECT coalesce(json_agg(counts), '[]') FROM (
    SELECT datname, usename, state, count(*) FROM pg_stat_activity
    WHERE backend_type = 'client backend' GROUP BY datname, usename, state
  ) counts`));
const generatedId = value => {
  assert.match(value, /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/);
  return value;
};
const redisVersion = /\bv=(\d+\.\d+\.\d+)/.exec(compose('exec', '-T', 'redis', 'redis-server', '--version'))?.[1];
assert.ok(redisVersion, 'Redis version must be measurable');
const [major, minor, patch] = redisVersion.split('.').map(Number);
assert.ok(major > 8 || (major === 8 && (minor > 4 || (minor === 4 && patch >= 4))), 'Redis must include the upstream AOF replay fix');
assert.match(compose('exec', '-T', 'redis', 'redis-cli', 'PING'), /NOAUTH/, 'Redis default user stays inaccessible');

const result = {
  redisVersion, postgresCapacity, statementStatistics,
  environment: JSON.parse(execute(['info', '--format', '{"cpu":{{.NCPU}},"memoryBytes":{{.MemTotal}},"version":{{json .ServerVersion}},"architecture":{{json .Architecture}}}'])),
  scenario: 'single-pass waves with tracing and 3 brokers, login batches of 8, cart/history batches of 16, unpaced checkout, 12 units per tier',
  tiers: [], faults: []
};

async function persist() {
  await writeFile(join(process.env.PERF_RESULTS, 'results.json'), JSON.stringify(result, null, 2) + '\n');
}

async function eventually(check, description, timeout = 70_000) {
  const end = Date.now() + timeout;
  do {
    const value = await check();
    if (value) return value;
    await delay(500);
  } while (Date.now() < end);
  throw Error('Timed out waiting for ' + description);
}

let activeSamples;
async function request(label, path, method = 'GET', body, credentials, expected = [200]) {
  const start = performance.now();
  let status = 0, data, cookies, requestId;
  try {
    const response = await fetch(origin + '/api/v1' + path, {
      method, signal: AbortSignal.timeout(15_000),
      headers: { origin, 'content-type': 'application/json', ...credentials },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    status = response.status;
    requestId = response.headers.get('x-request-id');
    cookies = response.headers.getSetCookie();
    if (status !== 204) data = await response.json().catch(() => undefined);
  } catch {
    status = 0;
  }
  const end = performance.now();
  const code = typeof data?.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(data.code) ? data.code : undefined;
  activeSamples?.push({ label, status, code, requestId, start, end, ms: end - start, ok: expected.includes(status) });
  return { status, data, cookies };
}

function verify(response, status, message) {
  assert.equal(response.status, status, message);
  return response.data;
}

function summary(rows, seconds) {
  const sorted = rows.map(row => row.ms).sort((a, b) => a - b);
  const percentile = fraction => Math.round(sorted[Math.ceil(sorted.length * fraction) - 1] * 10) / 10;
  const statusCounts = {};
  const errorCodes = {};
  for (const { status, code, ok } of rows) {
    statusCounts[status] = (statusCounts[status] || 0) + 1;
    if (!ok && code) errorCodes[code] = (errorCodes[code] || 0) + 1;
  }
  return {
    requests: rows.length, ...(seconds && { rps: Math.round(rows.length / seconds * 10) / 10 }),
    p50: percentile(0.50), p95: percentile(0.95), p99: percentile(0.99),
    errorPercent: Math.round(10000 * rows.filter(row => !row.ok).length / rows.length) / 100, statusCounts, errorCodes
  };
}

const dockerAsync = promisify(execFile);
const ids = compose('ps', '-q').split('\n').filter(Boolean);
const metrics = 'flash_db_transaction_duration_ms_bucket|flash_db_transaction_p2028_total|flash_db_pool_connections|flash_kafka_lag_records|flash_outbox_pending|flash_outbox_oldest_due_seconds|flash_inventory_events_total|flash_checkout_events_total';
async function telemetry() {
  const [prom, os, activity, outbox] = await Promise.allSettled([
    fetch('http://127.0.0.1:' + process.env.PROMETHEUS_PORT + '/api/v1/query?query=' +
      encodeURIComponent('{__name__=~"' + metrics + '"}'), { signal: AbortSignal.timeout(5000) })
      .then(response => response.json()).then(payload => payload.data.result.map(item => ({ ...item.metric, value: Number(item.value[1]) }))),
    dockerAsync('docker', ['stats', '--no-stream', '--format', '{{json .}}', ...ids], { timeout: 10_000 })
      .then(({ stdout }) => stdout.trim().split('\n').map(line => {
        const { Name, CPUPerc, MemUsage } = JSON.parse(line);
        return { service: Name.replace(project + '-', ''), cpu: CPUPerc, memory: MemUsage.split(' / ')[0] };
      })),
    dockerAsync('docker', ['compose', 'exec', '-T', 'postgres', 'psql', '-XAt', '-U', 'postgres',
      '-d', 'flash_checkout', '-c', `SELECT coalesce(json_agg(s), '[]') FROM (
        SELECT application_name AS role, state, wait_event_type AS wait, count(*)::int,
          round(max(EXTRACT(epoch FROM clock_timestamp()-query_start) * 1000)
            FILTER (WHERE state='active'))::int AS active_ms
        FROM pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()
        GROUP BY application_name,state,wait_event_type
      ) s`],
    { timeout: 5000 }).then(({ stdout }) => JSON.parse(stdout)),
    dockerAsync('docker', outboxSnapshotArgs, { timeout: 5000 }).then(({ stdout }) => parseOutboxSnapshot(stdout))
  ]);
  return { at: Date.now(), outbox: outbox.value, databaseActivity: activity.value, lockWaiters: activity.status === 'fulfilled' ? activity.value.filter(row => row.wait === 'Lock').reduce((n, row) => n + row.count, 0) : null, prom: prom.status === 'fulfilled' ? prom.value : [], os: os.status === 'fulfilled' ? os.value : [] };
}

function redisLatency() {
  const output = node('cart', `
    import { cartClient } from './backend/cart/store.js';
    const client = cartClient();
    await client.connect();
    const values = [];
    try {
      for (let i = 0; i < 20; i++) {
        const start = performance.now();
        await client.ping();
        values.push(performance.now() - start);
      }
    } finally { client.destroy(); }
    console.log(JSON.stringify(values));
  `);
  return summary(JSON.parse(output).map(ms => ({ ms, status: 200, ok: true })));
}

const shoppers = JSON.parse(node('auth', `
  import { createPrivateKey, randomUUID } from 'node:crypto';
  import { readFileSync } from 'node:fs';
  import argon2 from 'argon2';
  import { connectDatabase } from './backend/database.js';
  import { accessTokens, csrfFor, digest, newRefresh } from './backend/auth/tokens.js';
  const db = connectDatabase(process.env.DATABASE_URL);
  const signer = accessTokens(createPrivateKey(readFileSync(process.env.AUTH_SIGNING_KEY_FILE)));
  const run = process.argv[2];
  const password = randomUUID();
  const passwordHash = await argon2.hash(password, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 });
  const users = Array.from({ length: 201 }, (_, i) => ({
    id: randomUUID(), email: run + '-' + i + '@example.test',
    name: 'Performance fixture', passwordHash, role: i === 0 ? 'ADMIN' : 'CUSTOMER'
  }));
  const sessions = users.map(user => {
    const id = randomUUID();
    const refresh = newRefresh();
    return { id, familyId: id, userId: user.id, digest: digest(refresh), expiresAt: new Date(Date.now() + 3600000), csrf: csrfFor(refresh) };
  });
  await db.$transaction([
    db.user.createMany({ data: users }),
    db.refreshSession.createMany({ data: sessions.map(({ csrf, ...row }) => row) })
  ]);
  const output = await Promise.all(users.map(async (user, i) => ({
    id: user.id, familyId: sessions[i].familyId, email: user.email, password,
    headers: { cookie: 'fc_access=' + await signer.sign(user, sessions[i].id, sessions[i].csrf), 'x-csrf-token': sessions[i].csrf }
  })));
  console.log(JSON.stringify(output));
  await db.$disconnect();
`, run));
shoppers.shift();
const category = randomUUID();
sql('product', `INSERT INTO product.categories (id, slug, name)
  VALUES ('${category}', 'perf-${run}', 'Performance fixture')`);

async function product(stock) {
  assert.ok(Number.isSafeInteger(stock) && stock >= 0);
  const id = randomUUID();
  const title = 'Performance ' + id;
  // The database trigger still creates the real Product outbox event.
  sql('product', `INSERT INTO product.products (id, "categoryId", title, price)
    VALUES ('${id}', '${category}', '${title}', 1.00)`);
  await eventually(() => sql('inventory', `SELECT count(*) FROM "Stock" WHERE "productId"='${id}'`) === '1',
    'ProductCreated');
  sql('inventory', `UPDATE "Stock" SET "onHand"=${stock} WHERE "productId"='${id}'`);
  return { id, title };
}
const order = (id, headers) => request('history', '/orders/' + id, 'GET', undefined, headers);
async function state(row, wanted) {
  return eventually(async () => {
    const response = await order(row.id, row.shopper.headers);
    return response.status === 200 && wanted.includes(response.data.state) && response.data.state;
  }, 'order state ' + wanted.join('/'));
}

function payments(batch) {
  return JSON.parse(node('checkout', `
    const batch = JSON.parse(process.argv[2]);
    const statuses = await Promise.all(batch.map(async row => {
      const res = await fetch('http://127.0.0.1:3003/internal/orders/' + row.id + '/payment', {
        method: 'POST', signal: AbortSignal.timeout(10000),
        headers: { authorization: 'Bearer ' + process.env.PAYMENT_SERVICE_TOKEN, 'content-type': 'application/json' },
        body: JSON.stringify({ type: row.type, reference: row.reference })
      });
      await res.arrayBuffer();
      return res.status;
    }));
    console.log(JSON.stringify(statuses));
  `, JSON.stringify(batch)));
}

function checkoutTransactionCounters() {
  const output = node('checkout', `
    const response = await fetch('http://127.0.0.1:3003/metrics', { signal: AbortSignal.timeout(5000) });
    if (!response.ok) throw new Error('Checkout metrics unavailable');
    console.log(await response.text());
  `);
  return Object.fromEntries(output.split('\n').filter(line => /^(flash_db_(transaction|pool_)|flash_outbox_phase)/.test(line))
    .map(line => {
      const separator = line.lastIndexOf(' ');
      return [line.slice(0, separator), Number(line.slice(separator + 1))];
    }).filter(([key]) => !key.startsWith('flash_db_transaction_duration_ms_last')));
}

async function sampleCheckoutQueries(logs) {
  const posts = logs.filter(log => log.event === 'http_request' && log.method === 'POST' &&
    /^[a-f0-9]{32}$/.test(log.traceId || ''));
  const selected = [posts.find(log => log.status === 201), posts.findLast(log => log.status === 201),
    posts.find(log => log.status === 500)].filter(Boolean);
  const password = (await readFile(process.env.GRAFANA_ADMIN_PASSWORD_FILE, 'utf8')).trim();
  const authorization = 'Basic ' + Buffer.from('admin:' + password).toString('base64');
  return Promise.all(selected.map(async log => {
    try {
      const url = 'http://127.0.0.1:' + process.env.GRAFANA_PORT +
        '/api/datasources/proxy/uid/flash-tempo/api/traces/' + log.traceId;
      const response = await fetch(url, { headers: { authorization }, signal: AbortSignal.timeout(3500) });
      if (!response.ok) return { status: log.status, traceAvailable: false };
      const trace = await response.json();
      const spans = (trace.batches || trace.resourceSpans || []).flatMap(batch => {
        const service = batch.resource.attributes.find(attribute =>
          attribute.key === 'service.name')?.value.stringValue;
        if (!['checkout', 'auth', 'cart', 'product'].includes(service)) return [];
        return batch.scopeSpans.flatMap(scope => scope.spans)
          .filter(span => /^(PostgreSQL |Redis |Checkout |Customer authentication$|HTTP )/.test(span.name))
          .map(span => ({ service, operation: span.name,
            ms: Number(BigInt(span.endTimeUnixNano) - BigInt(span.startTimeUnixNano)) / 1e6 }));
      });
      return { status: log.status, traceAvailable: true, spans };
    } catch {
      return { status: log.status, traceAvailable: false };
    }
  }));
}

async function tier(vus) {
  const stock = 12;
  const item = await product(stock);
  const people = shoppers.slice(0, vus);
  const previousTransactions = checkoutTransactionCounters();
  const snapshots = [];
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      snapshots.push(await telemetry());
      if (sampling) await delay(2000);
    }
  })();
  activeSamples = [];
  const samples = activeSamples;
  const logStart = new Date().toISOString();
  const started = performance.now();
  let orders = [];
  let submittedMs = 0;
  let checkoutStart;
  let ended;
  try {
    // Isolate expensive password verification from downstream latency results.
    // Queue sizes are constant for all tiers. Checkout submissions are unpaced.
    await Promise.all(people.map(() => request('browse', '/products')));
    await Promise.all(people.map(() => request('search', '/products?q=' + encodeURIComponent(item.title))));
    async function batches(size, action) {
      for (let start = 0; start < people.length; start += size) {
        await Promise.all(people.slice(start, start + size).map(action));
      }
    }
    await batches(8, async shopper => {
      const login = await request('login', '/auth/login', 'POST', { email: shopper.email, password: shopper.password },
        undefined, [200, 429]);
      if (login.status === 200) {
        const cookies = Object.fromEntries(login.cookies.map(cookie => cookie.split(';')[0].split('=')));
        if (shopper !== shoppers.at(-1)) shopper.headers = { cookie: 'fc_access=' + cookies.fc_access, 'x-csrf-token': cookies.fc_csrf };
      }
    });
    await batches(16, async shopper => {
      await request('cart-clear', '/cart', 'DELETE', undefined, shopper.headers);
      await request('cart-add', '/cart/items', 'POST', { productId: item.id, quantity: 1 }, shopper.headers);
      const quote = await request('checkout-review', '/checkout', 'GET', undefined, shopper.headers);
      shopper.quote = quote.status === 200 ? { cartVersion: quote.data.cartVersion, quoteId: quote.data.quoteId } : undefined;
    });
    checkoutStart = performance.now();
    orders = (await Promise.all(people.map(async shopper => {
      if (!shopper.quote) return;
      const response = await request('checkout-submit', '/checkout', 'POST', shopper.quote, shopper.headers, [201, 200]);
      if ([200, 201].includes(response.status)) return { id: generatedId(response.data.id), shopper };
    }))).filter(Boolean);
    submittedMs = Math.round(performance.now() - checkoutStart);
    await batches(16, shopper => request('history', '/orders', 'GET', undefined, shopper.headers));
  } finally {
    ended = performance.now();
    activeSamples = undefined;
    sampling = false;
    await sampler;
  }
  const seconds = (ended - started) / 1000;
  const row = { vus, submittedMs, http: summary(samples, seconds), stages: {}, telemetry: snapshots, afterTrafficOutbox: outboxAge() };
  try {
    row.redisPing = redisLatency();
  } catch {
    row.redisPing = null;
    console.warn(JSON.stringify({ vus, warning: 'Redis latency probe unavailable' }));
  }
  for (const label of new Set(samples.map(sample => sample.label))) {
    const calls = samples.filter(sample => sample.label === label);
    const window = (Math.max(...calls.map(call => call.end)) - Math.min(...calls.map(call => call.start))) / 1000;
    row.stages[label] = summary(calls, window);
  }
  const metricsAfter = checkoutTransactionCounters();
  row.checkoutTransactionCounters = Object.fromEntries(Object.entries(metricsAfter)
    .filter(([key]) => !/^flash_db_pool_(high_water|connections|limit)/.test(key))
    .map(([key, value]) => [key, value - (previousTransactions[key] || 0)]));
  row.checkoutPoolPeaks = Object.fromEntries(Object.entries(metricsAfter)
    .filter(([key]) => key.startsWith('flash_db_pool_high_water')));
  const checkoutLogs = compose('logs', '--no-log-prefix', '--no-color', '--since', logStart, 'checkout').split('\n')
    .flatMap(line => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
  row.httpRequests = samples.map(({ label, status, code, requestId, ms }) => ({ label, status, code, requestId, ms }));
  row.checkoutTransactionErrors = checkoutLogs.filter(log => log.event === 'db_transaction_failed');
  row.checkoutQuerySamples = await sampleCheckoutQueries(checkoutLogs);
  result.tiers.push(row);
  await persist();

  const acknowledgedIds = new Set(orders.map(order => order.id));
  const acknowledged = orders.length;
  row.postgresSessions = postgresSessions();
  const peopleById = new Map(people.map(shopper => [shopper.id, shopper]));
  const persisted = JSON.parse(sql('checkout', `SELECT coalesce(json_agg(json_build_object('id',o.id,'userId',o."userId")), '[]')
    FROM checkout.orders o JOIN checkout.order_items i ON i."orderId"=o.id WHERE i."productId"='${item.id}'`));
  assert.equal(new Set(persisted.map(order => order.userId)).size, persisted.length, 'one order per fixture customer');
  for (const record of orders) assert.ok(persisted.some(order => order.id === record.id));
  orders = persisted.map(order => ({ id: generatedId(order.id), shopper: peopleById.get(order.userId) }));
  const terminal = await eventually(() => {
    const rows = JSON.parse(sql('checkout', `SELECT coalesce(json_agg(json_build_object('id',o.id,'userId',o."userId",'state',o.state)), '[]')
      FROM checkout.orders o JOIN checkout.order_items i ON i."orderId"=o.id WHERE i."productId"='${item.id}'`));
    if (rows.length !== orders.length || rows.some(order => !['AWAITING_PAYMENT', 'STOCK_REJECTED'].includes(order.state))) return false;
    return rows.map(order => ({ ...order, shopper: peopleById.get(order.userId) }));
  }, 'reservation outcomes');
  const reservationSeconds = (performance.now() - checkoutStart) / 1000;
  const held = terminal.filter(row => row.state === 'AWAITING_PAYMENT');
  assert.equal(held.length, Math.min(stock, orders.length), 'held stock cannot exceed the fixture quantity');
  assert.equal(new Set(orders.map(order => order.id)).size, orders.length);
  const unacknowledged = terminal.filter(order => !acknowledgedIds.has(order.id));
  const retries = new Map([...held, ...unacknowledged].map(order => [order.id, order]));
  for (const order of retries.values()) {
    const retry = verify(await request('retry', '/checkout', 'POST', order.shopper.quote, order.shopper.headers), 200, 'duplicate checkout');
    assert.equal(retry.id, order.id);
  }
  // Subtract the three explicit compensation cases from the successful payments.
  assert.ok(held.length >= 4);
  const [cancelled, failed, expired, ...paid] = held;
  const paidActions = paid.map(row => ({ id: row.id, type: 'PAYMENT_SUCCESS', reference: randomUUID() }));
  const actions = [...paidActions, ...paidActions,
    { id: failed.id, type: 'PAYMENT_FAILED', reference: randomUUID() }];
  assert.ok(payments(actions).every(status => status === 204), 'all test payment callbacks acknowledged');
  assert.equal((await request('cancel', '/orders/' + cancelled.id + '/payment/cancel', 'POST', {}, cancelled.shopper.headers, [204])).status, 204);
  sql('inventory', `UPDATE "Reservation" SET "expiresAt" = clock_timestamp() - interval '1 second' WHERE id='${expired.id}'`);
  await Promise.all([
    ...paid.map(order => state(order, ['COMPLETED'])),
    state(cancelled, ['PAYMENT_CANCELLED']),
    state(failed, ['PAYMENT_FAILED']),
    state(expired, ['RESERVATION_EXPIRED'])
  ]);
  assert.equal(await eventually(async () => {
    const response = await request('inventory', '/inventory/' + item.id);
    return response.data?.available === stock - paid.length;
  }, 'stock restoration'), true);
  assert.equal(Number(sql('inventory', `SELECT "onHand" FROM "Stock" WHERE "productId"='${item.id}'`)), stock - paid.length);
  assert.equal(Number(sql('inventory', `SELECT count(*) FROM "ReservationLine" l JOIN "Reservation" r ON r.id=l."reservationId"
    WHERE l."productId"='${item.id}' AND r.state='COMMITTED'`)), paid.length);
  const paidIds = paid.map(row => "'" + row.id + "'").join(',');
  const [lateStatus] = payments([{ id: expired.id, type: 'PAYMENT_SUCCESS', reference: randomUUID() }]);
  assert.equal(lateStatus, 204);
  await state(expired, ['PAYMENT_REVIEW']);
  assert.equal(Number(sql('inventory', `SELECT "onHand" FROM "Stock" WHERE "productId"='${item.id}'`)), stock - paid.length);
  assert.equal(Number(sql('checkout', `SELECT count(*) FROM checkout.payments p JOIN checkout.orders o ON p."orderId"=o.id
    WHERE o.id IN (${paidIds}) AND p.status='PAYMENT_SUCCESS' AND o.state='COMPLETED' AND p.amount=o.total`)), paid.length);
  row.inventory = {
    accepted: orders.length, acknowledged, recoveredByRetry: unacknowledged.length, held: held.length, rejected: terminal.length - held.length, completed: paid.length,
    cancelled: 1, failed: 1, expired: 1, latePaymentReview: 1, unitsRemaining: stock - paid.length,
    reservationThroughput: Math.round(held.length / Math.max(0.001, reservationSeconds) * 10) / 10,
    completionPercentOfSubmissions: Math.round(10000 * paid.length / vus) / 100,
    completionPercentOfSuccessfulCallbacks: 100
  };
  row.telemetry.push(await telemetry());
  row.outboxDrain = await drainOutbox();
  await persist();
  console.log(JSON.stringify({ vus, http: row.http, inventory: row.inventory }));
  return item;
}

async function fault(name, exercise) {
  const started = performance.now();
  try {
    refreshFaultSession();
    const details = await exercise();
    result.faults.push({ name, outcome: 'PASS', ms: Math.round(performance.now() - started), details });
  } catch (error) {
    result.faults.push({ name, outcome: 'FAIL', ms: Math.round(performance.now() - started), details: error.message });
  }
  await persist();
  console.log(JSON.stringify(result.faults.at(-1)));
}

const faultShopper = shoppers.at(-1);

function refreshFaultSession() {
  const token = node('auth', `
    import { createPrivateKey } from 'node:crypto';
    import { readFileSync } from 'node:fs';
    import { accessTokens } from './backend/auth/tokens.js';
    const fixture = JSON.parse(process.argv[2]);
    const signer = accessTokens(createPrivateKey(readFileSync(process.env.AUTH_SIGNING_KEY_FILE)));
    console.log(await signer.sign({ id: fixture.id, role: 'CUSTOMER' }, fixture.familyId, fixture.csrf));
  `, JSON.stringify({ id: faultShopper.id, familyId: faultShopper.familyId, csrf: faultShopper.headers['x-csrf-token'] }));
  faultShopper.headers.cookie = 'fc_access=' + token;
}


async function prepare({ id }) {
  verify(await request('reset', '/cart', 'DELETE', undefined, faultShopper.headers), 200, 'reset cart');
  verify(await request('add', '/cart/items', 'POST', { productId: id, quantity: 1 }, faultShopper.headers), 200, 'add cart item');
  const quote = verify(await request('quote', '/checkout', 'GET', undefined, faultShopper.headers), 200, 'review cart');
  return { cartVersion: quote.cartVersion, quoteId: quote.quoteId };
}

async function submit(quote) {
  const { id } = verify(await request('submit', '/checkout', 'POST', quote, faultShopper.headers), 201, 'submit order');
  return { id: generatedId(id), shopper: faultShopper };
}

async function cancel(row, item) {
  await state(row, ['AWAITING_PAYMENT']);
  assert.equal((await request('cancel', '/orders/' + row.id + '/payment/cancel', 'POST', {}, row.shopper.headers, [204])).status, 204);
  await state(row, ['PAYMENT_CANCELLED']);
  await eventually(async () => (await request('inventory', '/inventory/' + item.id)).data?.available === 1, 'cancel release');
}

function refreshSoakSessions(people) {
  const tokens = JSON.parse(node('auth', `
    import { createPrivateKey } from 'node:crypto';
    import { readFileSync } from 'node:fs';
    import { accessTokens } from './backend/auth/tokens.js';
    const signer = accessTokens(createPrivateKey(readFileSync(process.env.AUTH_SIGNING_KEY_FILE)));
    const people = JSON.parse(process.argv[2]);
    console.log(JSON.stringify(await Promise.all(people.map(({ id, familyId, csrf }) =>
      signer.sign({ id, role: 'CUSTOMER' }, familyId, csrf)))));
  `, JSON.stringify(people.map(({ id, familyId, headers }) => ({ id, familyId, csrf: headers['x-csrf-token'] })))));
  people.forEach((person, index) => { person.headers.cookie = 'fc_access=' + tokens[index]; });
}

async function runSuite() {
  const soak = process.env.PERF_SOAK === '1';
  const waves = soak ? Array(30).fill(20) : process.env.PERF_200_ONLY === '1' ? [200] : [50, 100, 200];
  const startedAt = Date.now();
  if (soak) result.scenario = '30-minute soak, one 20-shopper full checkout wave per minute, 12 stock units per wave';
  for (const [index, vus] of waves.entries()) {
    if (soak) {
      await delay(Math.max(0, startedAt + index * 60_000 - Date.now()));
      refreshSoakSessions(shoppers.slice(0, vus));
    }
    try {
      await tier(vus);
    } catch (error) {
      result.thresholdFailures = [...(result.thresholdFailures || []), vus + ' VUs: ' + error.message];
      await persist();
      console.warn(JSON.stringify({ vus, error: error.message }));
    }
  }
  if (soak) {
    await delay(Math.max(0, startedAt + 30 * 60_000 - Date.now()));
    result.soakElapsedMs = Date.now() - startedAt;
  } else if (process.env.PERF_LOAD_ONLY !== '1') await runFaults();
  result.finalOutboxDrain = await drainOutbox();
  result.finalConsistency = {
    unsettled: Number(sql('checkout', "SELECT count(*) FROM checkout.orders WHERE state IN ('RESERVING_STOCK','AWAITING_PAYMENT','CONFIRMING_STOCK','PAID')")),
    held: Number(sql('inventory', "SELECT count(*) FROM \"Reservation\" WHERE state = 'HELD'"))
  };
  assert.deepEqual(result.finalConsistency, { unsettled: 0, held: 0 });

  for (const tier of result.tiers) {
    if (tier.http.errorPercent >= 1 || tier.inventory?.acknowledged !== tier.vus || !tier.outboxDrain) {
      result.thresholdFailures = [...(result.thresholdFailures || []), tier.vus + ' VUs exceeded the allowed unexpected errors or lost submissions'];
    }
  }
  await persist();
  process.exitCode = Number(Boolean(result.thresholdFailures?.length || result.faults.some(fault => fault.outcome === 'FAIL')));
}

async function runFaults() {
  await fault('Redis outage and recovery', async () => {
    const item = await product(1);
    const previous = await prepare(item);
    const login = () => request('login', '/auth/login', 'POST', { email: faultShopper.email, password: faultShopper.password });
    let throttled = false;
    for (let attempt = 0; attempt < 11; attempt++) {
      const { status } = await login();
      if (status === 429) {
        throttled = true;
        break;
      }
      assert.equal(status, 200, 'prime the Auth rate limit');
    }
    assert.ok(throttled, 'Auth rate limit should be exhausted before restart');
    compose('stop', 'redis');
    try {
      await eventually(async () => (await login()).status === 503, 'Auth fail closed');
      assert.equal((await request('cart', '/cart', 'GET', undefined, faultShopper.headers)).status, 503);
    } finally { compose('start', 'redis'); }
    await eventually(async () => {
      const response = await request('cart', '/cart', 'GET', undefined, faultShopper.headers);
      return response.data?.version === previous.cartVersion &&
        response.data?.items?.some(row => row.productId === item.id && row.quantity === 1);
    }, 'persisted cart and version');
    assert.equal((await login()).status, 429, 'the active rate limit survived Redis restart');
    return 'Auth and Cart returned 503; the persisted cart and Auth rate limit survived restart.';
  });

  await fault('Kafka broker restart', async () => {
    const prior = await product(1);
    compose('stop', 'kafka');
    let during;
    try { during = await product(1); }
    finally { compose('start', 'kafka'); }
    const after = await product(1);
    for (const item of [prior, during, after]) {
      assert.equal((await request('inventory', '/inventory/' + item.id)).data?.available, 1);
    }
    return 'Product outboxes reached Inventory before, during and after the broker restart.';
  });

  await fault('PostgreSQL connection loss', async () => {
    compose('stop', 'postgres');
    try {
      await eventually(async () => [500, 502, 503].includes(
        (await request('profile', '/auth/me', 'GET', undefined, faultShopper.headers)).status), 'database loss');
    } finally { compose('start', 'postgres'); }
    await eventually(async () => (await request('profile', '/auth/me', 'GET', undefined, faultShopper.headers)).status === 200,
      'persisted session after database recovery');
    return 'Auth reported dependency failure and recovered the same stored session.';
  });

  let recovered;
  await fault('Inventory unavailable', async () => {
    const item = await product(1);
    const quote = await prepare(item);
    compose('stop', 'inventory');
    let row;
    try {
      row = await submit(quote);
      assert.equal(verify(await order(row.id, row.shopper.headers), 200, 'pending order').state, 'RESERVING_STOCK');
    } finally { compose('start', '--wait', '--wait-timeout', '70', 'inventory'); }
    await cancel(row, item);
    recovered = row;
    return 'Checkout persisted a pending reservation and Inventory applied it after restart; cancellation released it.';
  });

  await fault('Checkout restart', async () => {
    assert.ok(recovered, 'Requires the preceding durable-order fixture');
    compose('restart', 'checkout');
    await state(recovered, ['PAYMENT_CANCELLED']);
    return 'The same stored order and cancellation state remained readable.';
  });

  await fault('Delayed upstream HTTP response', async () => {
    const item = await product(1);
    await prepare(item);
    compose('exec', '-T', 'delay-proxy', 'touch', '/tmp/delay-product-quote');
    const started = performance.now();
    let response;
    try { response = await request('quote', '/checkout', 'GET', undefined, faultShopper.headers); }
    finally { compose('exec', '-T', 'delay-proxy', 'rm', '-f', '/tmp/delay-product-quote'); }
    assert.equal(response.status, 503);
    const ms = Math.round(performance.now() - started);
    assert.ok(ms >= 4500 && ms < 10_000);
    verify(await request('quote', '/checkout', 'GET', undefined, faultShopper.headers), 200, 'recovered upstream');
    return 'A 6.5-second upstream delay yielded a bounded 503 in ' + ms + ' ms; normal requests recovered.';
  });

  await fault('Consumer crash after commit before offset acknowledgement', async () => {
    const item = await product(1);
    const quote = await prepare(item);
    compose('stop', 'inventory');
    let row, eventId;
    try {
      row = await submit(quote);
      eventId = generatedId(sql('checkout', `SELECT id FROM checkout.outbox_events WHERE "aggregateId"='${row.id}'
        AND type='RESERVATION_REQUESTED'`));
      try {
        execute(['compose', 'run', '--rm', '--no-deps', '-T', '--entrypoint', 'node', 'inventory',
          '--env-file=/run/private/env', '--input-type=module', '-', eventId], `
          import { startWorker } from './backend/events/kafka.js';
          import { inventoryDatabase } from './backend/inventory/database.js';
          const db = inventoryDatabase(process.env.INVENTORY_DATABASE_URL);
          const target = process.argv[2];
          const store = new Proxy(db, {
            get(client, key) {
              if (key === '$transaction') return async (...args) => {
                const committed = await client.$transaction(...args);
                if (committed === true && await client.processedEvent.count({ where: { eventId: target } })) {
                  process.kill(process.pid, 'SIGKILL');
                }
                return committed;
              };
              const value = client[key];
              return typeof value === 'function' ? value.bind(client) : value;
            }
          });
          await startWorker('inventory', store, { brokers: process.env.KAFKA_BROKERS });
          setTimeout(() => process.exit(74), 60000);
        `);
        assert.fail('Expected the fixture consumer to crash');
      } catch (error) {
        assert.equal(error.status, 137, 'Fault injection must terminate the consumer after commit');
      }
      assert.equal(sql('inventory', `SELECT count(*) FROM processed_events WHERE "eventId"='${eventId}'`), '1');
    } finally { compose('start', '--wait', '--wait-timeout', '70', 'inventory'); }
    await eventually(() => sql('checkout', `SELECT state FROM checkout.orders WHERE id='${row.id}'`) === 'AWAITING_PAYMENT',
      'checkout acknowledgement after consumer crash', 100_000);
    refreshFaultSession();
    await cancel(row, item);
    assert.equal(sql('inventory', `SELECT count(*) FROM processed_events WHERE "eventId"='${eventId}'`), '1');
    assert.equal(sql('inventory', `SELECT count(*) FROM "ReservationLine" WHERE "reservationId"='${row.id}'`), '1');
    await eventually(() => compose('logs', '--no-log-prefix', '--no-color', 'inventory').split('\n')
      .some(line => line.includes('"action":"duplicate"') && line.includes(eventId)), 'consumer deduplication after restart');
    return 'The event receipt and hold survived SIGKILL. Recovery processed the order and replay did not duplicate either record.';
  });

}

try {
  await runSuite();
} catch (error) {
  result.failure = error.message;
  await persist();
  throw error;
}

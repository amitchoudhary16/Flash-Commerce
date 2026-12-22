import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

if (!/^flash-perf-[a-f0-9]{10}$/.test(process.env.COMPOSE_PROJECT_NAME || '')) {
  throw new Error('Diagnostic shutdown requires a disposable performance project');
}
const output = process.env.PERF_RESULTS;
const result = JSON.parse(readFileSync(join(output, 'results.json')));
const fields = ['event', 'action', 'type', 'requestId', 'traceId', 'method', 'status', 'duration',
  'durationMs', 'upstreamStatus', 'upstreamConnect', 'upstreamHeader', 'upstreamDuration', 'code', 'kind', 'dependency', 'operation', 'reason'];
const events = new Set(['gateway_request', 'http_request', 'upstream_failed', 'request_failed', 'db_transaction_failed']);
const actions = new Set(['consumed', 'published', 'duplicate', 'delivery_failed', 'relay_failed']);
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024 });
const logs = [];
const state = {};
for (const service of ['gateway', 'auth', 'cart', 'product', 'checkout', 'inventory', 'redis', 'postgres', 'kafka', 'kafka-2', 'kafka-3']) {
  try {
    const rows = docker('compose', 'logs', '--no-color', '--no-log-prefix', '--timestamps', service);
    for (const line of rows.split('\n')) {
      const index = line.indexOf(' ');
      const time = line.slice(0, index);
      try {
        const row = JSON.parse(line.slice(index + 1));
        if (events.has(row.event) || actions.has(row.action)) logs.push({
          service, time, ...Object.fromEntries(fields.filter(key => row[key] !== undefined).map(key => [key, row[key]]))
        });
      } catch {
        const cause = /upstream timed out/.test(line) ? 'timeout'
          : /connect\(\) failed.*Connection refused/.test(line) ? 'connection_refused'
          : /terminating connection due to|canceling statement due to statement timeout/.test(line) ? 'database_interruption'
          : undefined;
        if (cause) logs.push({ service, time, cause });
      }
    }
    const id = docker('compose', 'ps', '-q', service).trim();
    if (id) state[service] = JSON.parse(docker('inspect', '--format',
      '{"started":{{json .State.StartedAt}},"status":{{json .State.Status}},"restarts":{{.RestartCount}},"health":{{if .State.Health}}{{json .State.Health.Status}}{{else}}null{{end}}}', id));
  } catch {
    state[service] = { diagnosticsUnavailable: true };
  }
}
const byId = Map.groupBy(logs.filter(row => row.requestId), row => row.requestId);
const tiers = result.tiers.map(tier => ({
  vus: tier.vus,
  failures: (tier.httpRequests || []).filter(row => row.status >= 500).map(row => ({
    ...row, logs: byId.get(row.requestId) || []
  }))
}));
writeFileSync(join(output, 'http-diagnostics.json'), JSON.stringify({ tiers, logs, state }, null, 2));

const query = (database, statement) => docker('compose', 'exec', '-T', 'postgres', 'psql', '-XAt', '-v', 'ON_ERROR_STOP=1',
  '-U', 'postgres', '-d', database, '-c', statement).trim();
const counts = Object.fromEntries([
  ['product', 'flash_product', 'product.outbox_events'],
  ['checkout', 'flash_checkout', 'checkout.outbox_events'],
  ['inventory', 'flash_inventory', 'public.outbox_events']
].map(([service, database, table]) =>
  [service, Number(query(database, `SELECT count(*) FROM ${table} WHERE "publishedAt" IS NULL`))]));
const unsettled = Number(query('flash_checkout',
  "SELECT count(*) FROM checkout.orders WHERE state IN ('RESERVING_STOCK','AWAITING_PAYMENT','CONFIRMING_STOCK','PAID')"));
const held = Number(query('flash_inventory', "SELECT count(*) FROM \"Reservation\" WHERE state = 'HELD'"));
const consistency = { pendingOutbox: counts, unsettledOrders: unsettled, heldReservations: held };
if (process.env.PERF_SOAK === '1' || process.env.PERF_LOAD_ONLY === '1' || process.env.PERF_200_ONLY === '1') {
  const fixture = process.env.PERF_FIXTURE_ID;
  if (!/^[a-f0-9]{32}$/.test(fixture || '')) throw new Error('Invalid settlement fixture ID');
  const products = query('flash_product', `SELECT p.id FROM product.products p
    JOIN product.categories c ON p."categoryId" = c.id WHERE c.slug = 'perf-${fixture}'`).split('\n').filter(Boolean);
  const stock = new Map(JSON.parse(query('flash_inventory', `
    SELECT coalesce(json_agg(s), '[]') FROM (
      SELECT s."productId" AS id, s."onHand" AS remaining,
        coalesce(sum(l.quantity) FILTER (WHERE r.state = 'COMMITTED'), 0) AS committed
      FROM "Stock" s LEFT JOIN "ReservationLine" l ON l."productId" = s."productId"
      LEFT JOIN "Reservation" r ON r.id = l."reservationId"
      GROUP BY s."productId", s."onHand"
    ) s`)).map(row => [row.id, row]));
  const orders = new Map(JSON.parse(query('flash_checkout', `
    SELECT coalesce(json_agg(o), '[]') FROM (
      SELECT i."productId" AS id, sum(i.quantity) AS units FROM checkout.order_items i
      JOIN checkout.orders o ON o.id = i."orderId" WHERE o.state = 'COMPLETED' GROUP BY i."productId"
    ) o`)).map(row => [row.id, row.units]));
  consistency.fixtureProducts = products.length;
  consistency.stockMismatches = products.filter(id => {
    const inventory = stock.get(id);
    const paidUnits = orders.get(id) || 0;
    return !inventory || inventory.committed !== paidUnits || inventory.remaining + paidUnits !== 12;
  }).length;
  consistency.completedPaymentMismatches = Number(query('flash_checkout', `
    SELECT count(*) FROM checkout.orders o WHERE o.state = 'COMPLETED' AND 1 <> (
      SELECT count(*) FROM checkout.payments p WHERE p."orderId" = o.id
      AND p.status = 'PAYMENT_SUCCESS' AND p.amount = o.total)`));
}
// Verify that the terminal SQL snapshot agrees with committed consumer offsets.
const sampleLag = `
  import { kafkaClient } from './backend/events/kafka.js';
  import { consumerLag } from './backend/events/lag.js';
  import { inputs } from './backend/events/handlers.js';
  const service = process.argv[1];
  const prefix = process.env.KAFKA_PREFIX || 'flash.v1';
  const admin = kafkaClient(service + '-settlement', process.env.KAFKA_BROKERS).admin();
  try {
    await admin.connect();
    const topics = Object.keys(inputs[service]).map(name => prefix + '.' + name);
    const rows = await consumerLag(admin, prefix + '.' + service, topics);
    console.log(JSON.stringify(rows.map(({ available, truncated }) => ({ available, truncated }))));
  } finally {
    await admin.disconnect();
  }
`;
const { setTimeout: pause } = await import('node:timers/promises');
const groups = ['inventory', 'checkout', 'cart'];
function lagIsClear(lag) {
  return groups.every(service => lag[service]?.length &&
    lag[service].every(row => row.available === 0 && row.truncated === 0));
}
for (let attempt = 0; attempt < 6; attempt++) {
  consistency.consumerLag = Object.fromEntries(groups.map(service => {
    try {
      const text = docker('compose', 'exec', '-T', service, 'node', '--env-file=/run/private/env',
        '--input-type=module', '-e', sampleLag, service);
      return [service, JSON.parse(text.trim())];
    } catch {
      return [service, null];
    }
  }));
  if (lagIsClear(consistency.consumerLag)) break;
  await pause(1000);
}
let shutdownComplete = true;
try {
  execFileSync('docker', ['compose', 'stop', '--timeout', '40'], { stdio: 'pipe', timeout: 180_000 });
} catch {
  shutdownComplete = false;
}

// Read complete container stdout and stderr without a tail limit or a raw log archive.
const { spawn } = await import('node:child_process');
const { createInterface } = await import('node:readline');
const expectedServices = docker('compose', 'config', '--services').trim().split('\n');
const audit = [];
for (const id of docker('compose', 'ps', '--all', '--quiet').trim().split('\n').filter(Boolean)) {
  const service = docker('inspect', '--format', '{{index .Config.Labels "com.docker.compose.service"}}', id).trim();
  const process = spawn('docker', ['logs', '--timestamps', id], { stdio: ['ignore', 'pipe', 'pipe'] });
  const completion = new Promise((resolve, reject) => {
    process.once('error', reject);
    process.once('close', resolve);
  });
  let lines = 0, p2028 = 0, firstLogAt, lastLogAt;
  await Promise.all([process.stdout, process.stderr].map(async stream => {
    for await (const line of createInterface({ input: stream })) {
      lines++;
      const timestamp = /^\d{4}-\d{2}-\d{2}T[^ ]+/.exec(line)?.[0];
      if (timestamp && (!firstLogAt || timestamp < firstLogAt)) firstLogAt = timestamp;
      if (timestamp && (!lastLogAt || timestamp > lastLogAt)) lastLogAt = timestamp;
      if (/\bP2028\b/.test(line)) p2028++;
    }
  }));
  const exitCode = await completion;
  audit.push({ service, lines, p2028, firstLogAt, lastLogAt, complete: exitCode === 0 });
}
const missingServices = expectedServices.filter(service => !audit.some(row => row.service === service));
writeFileSync(join(output, 'complete-log-audit.json'), JSON.stringify({ audit, consistency, shutdownComplete, missingServices }, null, 2));
if (!shutdownComplete || missingServices.length || !audit.length || audit.some(row => !row.complete || row.p2028) ||
    Object.values(counts).some(Boolean) || unsettled || held || !lagIsClear(consistency.consumerLag) ||
    consistency.stockMismatches || consistency.completedPaymentMismatches) process.exitCode = 1;

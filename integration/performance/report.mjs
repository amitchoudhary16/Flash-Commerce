import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const path = process.argv[2];
const data = JSON.parse(await readFile(path, 'utf8'));
const number = value => value == null ? 'N/A' : String(value);
const metricPeak = (samples, name, filter = () => true) => {
  const values = samples.flatMap(sample => sample.prom.filter(row => row.__name__ === name && filter(row)).map(row => row.value));
  return values.length ? Math.max(...values) : undefined;
};
function memoryMiB(value) {
  const match = /^(\d+(?:\.\d+)?)(B|KiB|MiB|GiB)$/.exec(value);
  return match ? Number(match[1]) * { B: 1 / 1048576, KiB: 1 / 1024, MiB: 1, GiB: 1024 }[match[2]] : 0;
}
console.log('# Flash Commerce performance and resilience report\n');
console.log(`Docker Engine ${data.environment.version}, ${data.environment.architecture}, ${data.environment.cpu} CPUs and ${(data.environment.memoryBytes / 2 ** 30).toFixed(2)} GiB engine memory, Redis ${data.redisVersion || "version unrecorded"}. ${data.scenario}.\n`);
console.log('| VUs | Requests | Req/s | p50 ms | p95 ms | p99 ms | Unexpected errors | Login throttled | Persisted / acknowledged | Held / rejected | Completed | Completion (all VUs / successful callbacks) | Held/s |');
console.log('|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
for (const tier of data.tiers) {
  const { vus, http, inventory, stages } = tier;
  console.log(`| ${vus} | ${http.requests} | ${http.rps} | ${http.p50} | ${http.p95} | ${http.p99} | ${http.errorPercent}% | ${stages.login?.statusCounts[429] || 0} | ${inventory ? inventory.accepted + ' / ' + inventory.acknowledged : 'N/A'} | ${inventory ? inventory.held + ' / ' + inventory.rejected : 'N/A'} | ${number(inventory?.completed)} | ${inventory ? inventory.completionPercentOfSubmissions + '% / ' + inventory.completionPercentOfSuccessfulCallbacks + '%' : 'N/A'} | ${number(inventory?.reservationThroughput)} |`);
}
console.log('\n## Request latency by operation\n');
console.log('| VUs | Operation | Requests | Req/s | p50 ms | p95 ms | p99 ms | Status counts |');
console.log('|---:|---|---:|---:|---:|---:|---:|---|');
for (const tier of data.tiers) {
  for (const [operation, metrics] of Object.entries(tier.stages)) {
    console.log(`| ${tier.vus} | ${operation} | ${metrics.requests} | ${metrics.rps} | ${metrics.p50} | ${metrics.p95} | ${metrics.p99} | ${JSON.stringify(metrics.statusCounts)} |`);
  }
}
console.log('\n## Resource samples\n');
console.log('| VUs | Pool active / waiting peak | Lag peak | Outbox peak | Redis ping p95 ms | Container CPU peak | Container memory peak |');
console.log('|---:|---:|---:|---:|---:|---:|---:|');
for (const { vus, telemetry, redisPing } of data.tiers) {
  const resource = telemetry.filter(sample => sample.os.length);
  const cpu = resource.map(sample => sample.os.reduce((sum, row) => sum + parseFloat(row.cpu), 0));
  const mem = resource.map(sample => sample.os.reduce((sum, row) => sum + memoryMiB(row.memory), 0));
  const active = metricPeak(telemetry, 'flash_db_pool_connections', row => row.state === 'active');
  const waiting = metricPeak(telemetry, 'flash_db_pool_connections', row => row.state === 'waiting');
  console.log(`| ${vus} | ${number(active)} / ${number(waiting)} | ${number(metricPeak(telemetry, 'flash_kafka_lag_records'))} | ${number(metricPeak(telemetry, 'flash_outbox_pending'))} | ${number(redisPing?.p95)} | ${cpu.length ? Math.max(...cpu).toFixed(1) + '%' : 'N/A'} | ${mem.length ? Math.max(...mem).toFixed(0) + ' MiB' : 'N/A'} |`);
}
console.log('\nCPU and memory are summed across containers at each sample. Database, lag and outbox peaks are per observed series. Periodic scrapes can miss a short spike. Redis ping measures an authenticated intra-stack round trip.\n');
console.log('## Recovery drills\n');
for (const fault of data.faults) console.log(`- **${fault.outcome}** ${fault.name} in ${(fault.ms / 1000).toFixed(2)} s. ${fault.details}`);
if (data.failure) console.log('\nSuite stopped early. ' + data.failure);
for (const failure of data.thresholdFailures || []) console.log('- Threshold failure. ' + failure);

if (data.tiers.some(tier => tier.checkoutTransactionCounters)) {
  console.log('\n## Checkout transaction diagnostics\n');
  console.log('| VUs | Acquisition p95 bucket (ms) | Execution p95 bucket (ms) | Sampled PostgreSQL lock waiters (peak) | Logged P2028 |');
  console.log('|---:|---:|---:|---:|---:|');
  for (const tier of data.tiers) {
    const counters = Object.entries(tier.checkoutTransactionCounters || {});
    function p95(phase) {
      const bins = counters.filter(([key]) => key.startsWith('flash_db_transaction_duration_ms_bucket') &&
        key.includes(`phase="${phase}"`)).map(([key, count]) => {
        const label = /le="([^"]+)"/.exec(key)[1];
        return { label, bound: label === '+Inf' ? Infinity : Number(label), count };
      }).sort((a, b) => a.bound - b.bound);
      const total = bins.at(-1)?.count;
      return total ? bins.find(bin => bin.count >= total * 0.95).label : 'N/A';
    }
    const waits = tier.telemetry.map(sample => sample.lockWaiters).filter(value => value != null);
    console.log(`| ${tier.vus} | ${p95('acquire')} | ${p95('execute')} | ${waits.length ? Math.max(...waits) : 'N/A'} | ${tier.checkoutTransactionErrors?.length ?? 'N/A'} |`);
  }
  console.log('\nAcquisition includes time spent entering Prisma’s callback. Execution includes finalizing the transaction. Both include instrumented background transactions. Lock counts are periodic snapshots. Trace samples and individual P2028 messages are saved in the raw results.\n');
}

if (data.tiers.some(tier => tier.checkoutPoolPeaks)) {
  console.log('\n## Checkout pool event measurements\n');
  console.log('| VUs | Pool | Process peaks total / idle / active / waiting | Acquired / released | Queued acquisitions / p95 ms bucket | Queue / connection timeouts | Connection creation failures |');
  console.log('|---:|---|---|---|---|---|---:|');
  for (const tier of data.tiers) {
    for (const role of ['primary', 'background']) {
      const counters = tier.checkoutTransactionCounters || {};
      const count = event => counters[`flash_db_pool_events_total{role="${role}",event="${event}"}`] || 0;
      const bins = Object.entries(counters).filter(([key]) =>
        key.startsWith(`flash_db_pool_acquire_ms_bucket{role="${role}",path="queued",result="success"`))
        .map(([key, value]) => [key.match(/,le="([^"]+)"/)[1], value]);
      const total = bins.find(([bound]) => bound === '+Inf')?.[1] || 0;
      const p95 = total ? bins.sort(([a], [b]) => Number(a.replace('+Inf', 'Infinity')) - Number(b.replace('+Inf', 'Infinity')))
        .find(([, n]) => n >= total * 0.95)?.[0] : '—';
      const acquisitionErrors = result => Object.entries(counters).filter(([key]) =>
        key.startsWith(`flash_db_pool_acquire_ms_bucket{role="${role}",`) &&
        key.endsWith(`result="${result}",le="+Inf"}`)).reduce((sum, [, n]) => sum + n, 0);
      const peaks = ['total', 'idle', 'active', 'waiting'].map(state =>
        tier.checkoutPoolPeaks?.[`flash_db_pool_high_water{role="${role}",state="${state}"}`] ?? '—');
      console.log(`| ${tier.vus} | ${role} | ${peaks.join(' / ')} | ${count('acquire')} / ${count('release') + count('release_error')} | ${total} / ${p95} | ${acquisitionErrors('queue_timeout')} / ${acquisitionErrors('connection_timeout')} | ${count('connection_creation_failed')} |`);
    }
  }
  console.log('\nPeaks are cumulative within a Checkout process. Acquisition and release counts are tier deltas. Queued acquisition time includes the time until pg delivers a connection to the caller.\n');
}

if (data.tiers.some(tier => Object.keys(tier.checkoutTransactionCounters || {}).some(key => key.startsWith('flash_outbox_phase')))) {
  console.log('\n## Checkout outbox relay phases\n');
  console.log('| VUs | Claim count / p95 ms bucket | Kafka publish count / p95 ms bucket | Mark count / p95 ms bucket | Retry count / p95 ms bucket |');
  console.log('|---:|---|---|---|---|');
  for (const tier of data.tiers) {
    const counters = tier.checkoutTransactionCounters || {};
    const phases = ['claim', 'publish', 'mark', 'retry'].map(phase => {
      const bins = Object.entries(counters).filter(([key]) =>
        key.startsWith(`flash_outbox_phase_ms_bucket{phase="${phase}",`)).map(([key, count]) =>
        [key.match(/,le="([^"]+)"/)[1], count]);
      const total = bins.find(([bound]) => bound === '+Inf')?.[1] || 0;
      const p95 = total ? bins.sort(([a], [b]) => Number(a.replace('+Inf', 'Infinity')) - Number(b.replace('+Inf', 'Infinity')))
        .find(([, count]) => count >= total * 0.95)?.[0] : '—';
      return `${total} / ${p95}`;
    });
    console.log(`| ${tier.vus} | ${phases.join(' | ')} |`);
  }
  console.log('\nClaim and mark are single PostgreSQL statements. Their client durations include scheduling and connection acquisition. Claim counts include empty polls. Kafka publish runs between the database statements.\n');
}

if (data.finalOutboxDrain || data.tiers.some(tier => tier.outboxDrain)) {
  console.log('\n## Outbox settlement and backlog age\n');
  const direct = data.tiers.flatMap(tier => [
    tier.afterTrafficOutbox, ...tier.telemetry.map(sample => sample.outbox),
    ...(tier.outboxDrain || []).map(sample => sample.services)
  ]).filter(Boolean).concat((data.finalOutboxDrain || []).map(sample => sample.services));
  const prom = data.tiers.flatMap(tier => tier.telemetry.flatMap(sample => sample.prom));
  const maximum = rows => rows.length ? Math.max(...rows) : 'N/A';
  console.log('| Outbox | Direct pending peak | Direct oldest due age peak (ms) | Scraped oldest due age peak (s) | Final pending |');
  console.log('|---|---:|---:|---:|---:|');
  for (const service of ['product', 'inventory', 'checkout']) {
    const samples = direct.map(row => row[service]).filter(Boolean);
    const scraped = prom.filter(row => row.__name__ === 'flash_outbox_oldest_due_seconds' &&
      row.instance?.startsWith(service + ':')).map(row => row.value);
    const final = data.finalOutboxDrain?.at(-1)?.services[service];
    console.log(`| ${service} | ${maximum(samples.map(row => row.pending))} | ${maximum(samples.map(row => row.oldestDueMs))} | ${maximum(scraped)} | ${final?.pending ?? 'N/A'} |`);
  }
  console.log('\nOldest due age is measured against PostgreSQL’s clock and the earliest unpublished next-attempt timestamp. It can reset on reschedule and does not represent insertion age.');
  const total = data.tiers.reduce((sum, tier) => sum + tier.http.requests, 0);
  const persisted = data.tiers.reduce((sum, tier) => sum + (tier.inventory?.accepted || 0), 0);
  const acknowledged = data.tiers.reduce((sum, tier) => sum + (tier.inventory?.acknowledged || 0), 0);
  if (data.soakElapsedMs) {
    console.log(`\nThe soak ran for ${(data.soakElapsedMs / 1000).toFixed(2)} s and recorded ${total} timed requests, ${persisted} persisted orders, and ${acknowledged} acknowledgements.`);
  }
}

const audit = await readFile(join(dirname(path), 'complete-log-audit.json'), 'utf8')
  .then(JSON.parse).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
if (audit) {
  const hits = audit.audit.reduce((count, row) => count + row.p2028, 0);
  const lines = audit.audit.reduce((count, row) => count + row.lines, 0);
  const incomplete = audit.audit.filter(row => !row.complete).length;
  console.log(`\nComplete container log audit counted ${hits} P2028 lines in ${lines} lines across ${audit.audit.length} containers. Incomplete reads ${incomplete}.`);
  console.log(`\nSettlement found ${audit.consistency.unsettledOrders} unsettled orders and ${audit.consistency.heldReservations} active holds.`);
}

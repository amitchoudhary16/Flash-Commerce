# Flash Commerce performance and resilience report

## Executive summary

The historical 200-VU burst exceeded the 1% unexpected-error budget. After the Checkout and outbox changes, all three final 200-VU repetitions recorded 0% unexpected HTTP errors and acknowledged all 600 orders. The separate paced soak also acknowledged all 600 orders. The two Kafka wire-delay cases verified recovery from expired publisher leases, including a duplicate head after its successor.

## Test environment and methodology

The load harness ran in disposable Compose projects on a four-vCPU Colima VM with 5.77 GiB of engine memory. Burst runs used the same 12-unit stock contention fixture per tier and simulated payments. The paced soak used a different request schedule. Dependency recovery drills and wire-delay tests used isolated infrastructure and their own fixtures. See [how latency and database timings were measured](#reproduction-and-measurement-scope).

Hardware limits, concurrent host activity, fixture users and pacing affect these measurements. Dedicated-host and production performance remain unmeasured. For comparison runs and commands, see [benchmark reproduction](#reproduction-and-measurement-scope), [soak reproduction](#three-200-vu-repetitions) and the [wire-delay audit](#final-late-kafka-acknowledgement-audit).

## Reading the results

- [Historical burst baseline](#historical-burst-baseline) and the subsequent investigation record the failed gates and the changes made between runs.
- [Fault injection](#recovery-drills) covers dependency outages and consumer recovery in disposable Compose.
- [Final reliability verification](#final-outbox-reliability-and-sustained-load-verification) reports the 30-minute paced soak separately from the three 200-user bursts.
- [Late Kafka acknowledgement audit](#final-late-kafka-acknowledgement-audit) covers two deterministic wire-level cases against one real broker.
- **Dedicated-host tests remain pending.** The isolated Compose measurements came from one Colima VM. The results establish observed behavior in that fixture and leave production capacity and multi-host resilience unmeasured.

## Historical burst baseline

Docker Engine 29.5.2, aarch64, 4 CPUs and 5.77 GiB engine memory, Redis 8.6.10. single-pass waves with tracing and 3 brokers, login batches of 8, cart/history batches of 16, unpaced checkout, 12 units per tier.

| VUs | Requests | Req/s | p50 ms | p95 ms | p99 ms | Unexpected errors | Login throttled | Persisted / acknowledged | Held / rejected | Completed | Completion (all VUs / successful callbacks) | Held/s |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 50 | 400 | 38.7 | 261.2 | 2281.5 | 2562.6 | 0% | 0 | 50 / 50 | 12 / 38 | 9 | 18% / 100% | 0.7 |
| 100 | 800 | 94.1 | 139.1 | 1655.9 | 2587.2 | 0% | 90 | 100 / 100 | 12 / 88 | 9 | 9% / 100% | 1.2 |
| 200 | 1581 | 13.2 | 908.3 | 8946.1 | 15136.1 | 14.61% | 200 | 32 / 27 | 12 / 20 | 9 | 4.5% / 100% | 0.2 |

## Request latency by operation

| VUs | Operation | Requests | Req/s | p50 ms | p95 ms | p99 ms | Status counts |
|---:|---|---:|---:|---:|---:|---:|---|
| 50 | browse | 50 | 167.8 | 253.7 | 281.5 | 284.9 | {"200":50} |
| 50 | search | 50 | 293.6 | 111.1 | 165.7 | 169.8 | {"200":50} |
| 50 | login | 50 | 44.5 | 95.8 | 230.7 | 278.6 | {"200":50} |
| 50 | cart-clear | 50 | 10.2 | 289.5 | 668.7 | 669.5 | {"200":50} |
| 50 | cart-add | 50 | 11.4 | 277.8 | 385.8 | 401.1 | {"200":50} |
| 50 | checkout-review | 50 | 12 | 1032.5 | 1163.8 | 1217.3 | {"200":50} |
| 50 | checkout-submit | 50 | 19.2 | 2231.9 | 2569.1 | 2600.2 | {"201":50} |
| 50 | history | 50 | 46.6 | 187.8 | 372.9 | 394.6 | {"200":50} |
| 100 | browse | 100 | 440.3 | 178.1 | 217.4 | 220 | {"200":100} |
| 100 | search | 100 | 988.8 | 67.7 | 96.4 | 97.8 | {"200":100} |
| 100 | login | 100 | 288.1 | 6 | 184.7 | 200.3 | {"200":10,"429":90} |
| 100 | cart-clear | 100 | 31.8 | 73.4 | 181.3 | 187.6 | {"200":100} |
| 100 | cart-add | 100 | 32.1 | 141.2 | 360.2 | 371.5 | {"200":100} |
| 100 | checkout-review | 100 | 33.3 | 134.1 | 483.6 | 574.6 | {"200":100} |
| 100 | checkout-submit | 100 | 35.6 | 1554.5 | 2672.7 | 2731.6 | {"201":100} |
| 100 | history | 100 | 54.3 | 200.5 | 384.5 | 391.4 | {"200":100} |
| 200 | browse | 200 | 106.2 | 1051 | 1835.2 | 1851.1 | {"200":200} |
| 200 | search | 200 | 177.2 | 887 | 1106.6 | 1116.4 | {"200":200} |
| 200 | login | 200 | 74.4 | 32.3 | 248.1 | 354.6 | {"429":200} |
| 200 | cart-clear | 200 | 3.2 | 452 | 2142.9 | 2603.3 | {"200":200} |
| 200 | cart-add | 200 | 3.3 | 534.2 | 4068.5 | 4211.7 | {"200":181,"503":19} |
| 200 | checkout-review | 200 | 3.5 | 903.1 | 7058.8 | 8874.9 | {"200":181,"409":8,"503":11} |
| 200 | checkout-submit | 181 | 11.9 | 8832.2 | 15139.7 | 15140.2 | {"0":56,"201":27,"500":98} |
| 200 | history | 200 | 5.4 | 1229.2 | 8439.3 | 8754 | {"200":161,"503":39} |

## Resource samples

| VUs | Pool active / waiting peak | Lag peak | Outbox peak | Redis ping p95 ms | Container CPU peak | Container memory peak |
|---:|---:|---:|---:|---:|---:|---:|
| 50 | 4 / 0 | 0 | 0 | 11.5 | 291.3% | 2445 MiB |
| 100 | 4 / 0 | 0 | 0 | 0.7 | 263.5% | 2346 MiB |
| 200 | 5 / 2 | 27 | 1 | 0.2 | 349.6% | 2490 MiB |

CPU and memory are summed across containers at each sample. Database, lag and outbox peaks are per observed series. Periodic scrapes can miss a short spike. Redis ping measures an authenticated intra-stack round trip.

## Recovery drills

- **PASS** Redis outage and recovery in 6.96 s. Auth and Cart returned 503; the persisted cart and Auth rate limit survived restart.
- **PASS** Kafka broker restart in 25.82 s. Product outboxes reached Inventory before, during and after the broker restart.
- **PASS** PostgreSQL connection loss in 8.30 s. Auth reported dependency failure and recovered the same stored session.
- **PASS** Inventory unavailable in 35.64 s. Checkout persisted a pending reservation and Inventory applied it after restart; cancellation released it.
- **PASS** Checkout restart in 28.43 s. The same stored order and cancellation state remained readable.
- **PASS** Delayed upstream HTTP response in 17.31 s. A 6.5-second upstream delay yielded a bounded 503 in 7685 ms; normal requests recovered.
- **PASS** Consumer crash after commit before offset acknowledgement in 82.03 s. The event receipt and hold survived SIGKILL. Recovery processed the order and replay did not duplicate either record.
- Threshold failure. 200 VUs exceeded the allowed unexpected errors or lost submissions

## Verification notes

The workloads ran on a single Colima VM on the development Mac alongside the existing local stack. The isolated Compose project had its own databases, broker data, Redis and monitoring volumes. The gateway stayed on loopback and Checkout used its explicitly enabled test callback. No Razorpay charges, refunds, production endpoints or existing application volumes were involved.

The load is a finite sequence of shopper workflows. Browse, search and checkout run in concurrent waves. Login and cart setup use fixed batch sizes to avoid masking checkout with the password verifier. The Auth limiter shares one ingress IP across tiers and HTTP 429 is an expected outcome. The report excludes fixture setup, asynchronous settlement and fault injection from HTTP throughput. This is burst and recovery testing on one host. Sustained soak, arbitrary host failures, multi-host Kafka failover and production capacity require separate measurements.

Earlier runs exposed fixture issues and an AOF replay bug.

- The initial mixed-wave pilot stopped after 350 requests at 50 VUs, with 71.43% unexpected errors and no successful checkout. Follow-up runs separated password verification, cart setup and checkout; the final benchmark uses that documented workload. An early outcome check also reread each order after a successful poll. The final invariant checks use a single set-based database observation for the complete reservation batch.
- The intermediate run measured checkout HTTP 500s under load even after separating the waves. Its 50, 100 and 200 VU stages acknowledged 20, 74 and 102 of their respective checkout submissions. A later run on Redis 8.6.10 passed at 50 VUs with 50 acknowledgements, 82.8 req/s and no unexpected HTTP errors, but its 100 and 200 VU fixture setup requests failed before measurement. The final fixture writes Product rows in the disposable Product database and waits for the regular Product outbox and Inventory consumer. It does not use privileged storefront API traffic to set up the timed cohorts. Generic request error logs now include only an allowlisted Prisma error code to help diagnose database errors.
- Redis 8.2.13 logged an AOF loader ACL rejection on restart and lost the disposable cart write made within a Redis transaction. The Compose application and backup images now use Redis 8.6. The focused regression passed on 8.6.10 and verified replay of a transaction-backed cart and an Auth counter with the anonymous user disabled. The existing installations and their volumes were left untouched. [Redis AOF replay fix](https://github.com/redis/redis/pull/14545)

The existing foundation tests passed 6/6 with temporary loopback listeners enabled. JavaScript and shell syntax checks and `git diff --check` also passed.

### Earlier measured load before the Redis pin and fixture corrections

| VUs | Requests | Req/s | p50 ms | p95 ms | p99 ms | Unexpected errors | Checkout acknowledgements |
|---:|---:|---:|---:|---:|---:|---:|---:|
| 50 | 400 | 21.9 | 327.2 | 7,287.1 | 9,290.6 | 7.50% | 20/50 |
| 100 | 800 | 48.8 | 237.0 | 4,894.9 | 5,462.5 | 3.25% | 74/100 |
| 200 | 1,600 | 59.5 | 214.6 | 5,797.1 | 8,631.9 | 6.13% | 102/200 |

The 100- and 200-VU payment assertions stopped on the earlier outcome-reading defect, so these rows establish HTTP performance only. Because the runs changed both workload setup and the Redis image, the differences cannot be attributed to a single change.

### Final 200-VU bottleneck

The 200-VU tier exceeded the 1% unexpected-error budget. Of 200 shoppers, 181 reached checkout submission, 27 received HTTP 201, and 32 orders were present in PostgreSQL. The 181 attempts included 98 HTTP 500 responses and 56 requests without an HTTP response. The aggregate 14.61% error rate also includes cart, quote and history failures. HTTP 429 responses were counted separately. The five persisted orders without acknowledgement show why HTTP response counts and durable order counts are checked independently.

Checkout logged 70 Prisma `P2028` transaction errors during the tier and 45 other sanitized request failures. Across sampled series, the busiest database pool reached five active connections and two waiters, Kafka lag reached 27 records, the largest sampled single outbox backlog was one, and aggregate fixture-container CPU reached 349.6% on four virtual CPUs. The measurements establish severe tail latency and transaction failures during this burst. They do not isolate transaction acquisition from execution time, or establish a single root cause for all 500, 503 and timeout responses. [Prisma 7 error reference](https://www.prisma.io/docs/orm/v7/reference/error-reference#p2028)

All three measured cohorts held exactly 12 units from their respective 12-unit products. Each completed nine simulated payments, cancelled one order, failed one payment, expired one reservation, and sent the late successful callback for the expired reservation to review. Each finished with three units on hand. Replaying successful callbacks and resubmitting held checkouts did not add a deduction or a second order. The stock and payment results at 200 VUs are scoped to the 32 orders that persisted.

At this baseline stage, the 200-VU gate remained open. The next benchmark measured time waiting to enter the Checkout transaction separately from time executing it. A dedicated-host comparison remains pending. The report also leaves smooth traffic, multiple load-generator IPs, longer runs, repeated samples, TLS overhead and live payment-provider latency outside the measured baseline.

## Instrumented Checkout benchmark

**The 200-VU gate failed in all three measured repetitions.** Unexpected errors were 4.56%, 9.30%, and 3.56% against the 1% budget. The original 14.61% result remains the historical baseline. The repeated timings varied widely and there was no performance optimization between the baseline and the instrumented runs.

Checkout (8 tests), Kafka events (1 suite), and Foundation (6 tests) passed against the isolated fixtures. The first attempt at the third repetition stopped before load because its Cart container was unhealthy. Its replacement used a fresh project and contributed all three measured tiers.

| Run | VUs | Req/s | p50 / p95 / p99 ms | Errors | HTTP 500 / 503 | Orders stored / acknowledged | Acquisition / execution p95 bucket ms | P2028 start / expired / other | Lock waiters | Checkout pool active / waiting | CPU % / RAM MiB | Lag / outbox |
|---|---:|---:|---|---:|---|---|---|---|---:|---|---|---|
| Baseline | 50 | 38.7 | 261.2 / 2281.5 / 2562.6 | 0% | 0 / 0 | 50 / 50 | — / — | — | — | 2 / 0 | 291.3 / 2445 | 0 / 0 |
| Baseline | 100 | 94.1 | 139.1 / 1655.9 / 2587.2 | 0% | 0 / 0 | 100 / 100 | — / — | — | — | 4 / 0 | 263.5 / 2346 | 0 / 0 |
| Baseline | 200 | 13.2 | 908.3 / 8946.1 / 15136.1 | 14.61% | 98 / 69 | 32 / 27 | — / — | 70 total | — | 4 / 0 | 349.6 / 2490 | 27 / 1 |
| 1 | 50 | 16.7 | 491.2 / 3243.9 / 7278 | 0% | 0 / 0 | 50 / 50 | 2000 / 500 | 0 / 0 / 0 | 0 | 0 / 0 | 292.1 / 2266 | 0 / 0 |
| 1 | 100 | 18.8 | 274.1 / 9390.7 / 14679 | 11.61% | 25 / 46 | 25 / 25 | 5000 / 2000 | 4 / 1 / 0 | 0 | 2 / 0 | 288.4 / 2463 | 2 / 3 |
| 1 | 200 | 53.3 | 217.4 / 5071 / 6502.6 | 4.56% | 73 / 0 | 127 / 127 | 5000 / 500 | 21 / 0 / 0 | 0 | 5 / 32 | 273.5 / 2567 | 0 / 3 |
| 2 | 50 | 152.5 | 73.8 / 349.3 / 363.1 | 0% | 0 / 0 | 50 / 50 | 100 / 50 | 0 / 0 / 0 | 0 | 0 / 0 | 257.9 / 2328 | 0 / 0 |
| 2 | 100 | 37 | 303.3 / 2546.9 / 2909.2 | 0% | 0 / 0 | 100 / 100 | 1000 / 250 | 0 / 0 / 0 | 0 | 0 / 0 | 283.5 / 2349 | 0 / 0 |
| 2 | 200 | 23.4 | 568.9 / 13040 / 15041.7 | 9.3% | 76 / 9 | 115 / 61 | 5000 / 1000 | 48 / 0 / 0 | 0 | 5 / 51 | 304.4 / 2567 | 0 / 0 |
| 3 | 50 | 107 | 74.9 / 803.5 / 878.9 | 0% | 0 / 0 | 50 / 50 | 500 / 100 | 0 / 0 / 0 | 0 | 0 / 0 | 237.6 / 2116 | 0 / 0 |
| 3 | 100 | 127.8 | 90 / 1216.7 / 1304.5 | 0% | 0 / 0 | 100 / 100 | 250 / 100 | 0 / 0 / 0 | 0 | 0 / 0 | 253.7 / 2277 | 0 / 3 |
| 3 | 200 | 131.9 | 89.9 / 5254.9 / 5579.2 | 3.56% | 57 / 0 | 143 / 143 | 5000 / 250 | 53 / 0 / 0 | 0 | 5 / 95 | 300.8 / 2565 | 80 / 3 |

### What the measurements establish

- **Transaction acquisition was the main observed P2028 failure at 200 VUs.** All 122 P2028 messages at that tier said Prisma was unable to start a transaction in time (21, 48, and 53). The 100-VU tier of repetition one recorded four additional start failures and one expiration at `outboxEvent.create`. That message reported 9,368 ms elapsed against a 5,000 ms limit. The bounded logger emitted no metadata code for these errors. These counts explain a subset of the HTTP failures.
- **Pool pressure coincided with the acquisition failures.** The Checkout pool had five active connections and 32, 51, and 95 waiters at the respective 200-VU peaks. The acquisition p95 landed in the 5,000 ms bucket each time, with execution p95 in the 500, 1,000, and 250 ms buckets. All sampled Checkout PostgreSQL lock-waiter counts were zero. Container CPU peaked at 273.5%, 304.4%, and 300.8% on four vCPUs. The samples establish pool queueing and failed transaction admission. They do not isolate the contribution of CPU scheduling or short lock waits.
- **Sampled request traces place the failure before transaction queries.** The sampled HTTP 500 in each 200-VU repetition showed only the Checkout `findUnique` query span, at 466, 2,827, and 157 ms respectively. Sampled successful 200-VU requests showed Checkout `create` spans from under 1 ms to 296 ms and `findUnique` from 37 to 2,066 ms. These are trace samples, not SQL server execution distributions.
- **Persisted orders preserved the invariants.** Each of the nine tiers held exactly 12 units, completed nine simulated payments, and restored the remaining three through cancellation, failure, and expiry. Retries of held orders returned the original ID. At 200 VUs in repetition two, 54 orders persisted without acknowledgements. Repetitions one and three had equal persisted and acknowledged counts.


### Reproduction and measurement scope

Each repetition runs 50, 100, and 200 VUs in order against a fresh Compose project. The four-vCPU Colima VM had 5.77 GiB of engine memory. The existing development stack remained running, as in the baseline. The same 12-unit fixtures, simulated payments, request schedule, Auth rate limits, and tracing stack were used. The repeated runs omit the recovery drills, which begin only after the load tiers in the original suite. Additional diagnostics include a periodic PostgreSQL activity query and transaction counters sampled at tier boundaries. They introduce some measurement overhead. Every new project verifies the Checkout instrumentation file byte for byte against the workspace before starting traffic.

Select the intended isolated engine with `docker context use <context-name>` before running the commands. If `DOCKER_HOST` or `DOCKER_CONTEXT` is set, check that it targets the same isolated engine. The harness requires a local Unix socket and an engine that can bind the checkout path.

```bash
docker context show
docker compose version
for repetition in 1 2 3; do
  PERF_LOAD_ONLY=1 integration/performance/run.sh
done
```

Set the fixture subnet and loopback port overrides described in [Performance and resilience tests](../../OPERATIONS.md#performance-and-resilience-suite) if the defaults overlap an existing project. Each invocation writes a raw JSON result and removes its own containers and network after the run while retaining volumes. To compare a dedicated environment, repeat this procedure with the same code, image versions, engine CPU and memory, and tracing settings. Archive the results under that host's name and keep them separate from these Colima measurements.

HTTP latencies cover the whole tier and expected login throttles are excluded from the error percentage. Acquisition measures the time from calling Prisma until the transaction callback starts, including scheduling and connection acquisition. Execution measures from callback entry through transaction finalization. Both histograms include Checkout's background consumers during the tier. Per-query traces are client-side spans that can include waiting for a connection and scheduling. The sampled lock counts show how many PostgreSQL sessions were waiting on a lock at the exact sample time. They do not measure cumulative lock duration or rule out brief waits. CPU and memory are aggregate fixture-container peaks. Kafka lag and outbox backlog are peaks across observed series.

## Checkout pool optimization

Before this change Checkout constructed one reusable Prisma client at startup. Its single pg pool was limited to five connections with a 2,000 ms adapter connection timeout. Prisma's installed defaults allow 2,000 ms to start an interactive transaction and 5,000 ms for execution. Checkout's outbox relay overrides only its own execution timeout to 30,000 ms. The pool also serves health checks, order lookups and history, checkout and payment handlers, the Kafka consumer, the outbox relay, backlog sampling, and payment reconciliation. The relay holds a database transaction and advisory lock while awaiting Kafka acknowledgement. Reconciliation claims work in PostgreSQL, calls the provider outside its transaction, and uses the same database client to update the resulting state. The startup/shutdown paths showed no per-request client creation or missing disconnect.

PostgreSQL reported `max_connections = 100`. A read-only idle snapshot of the existing primary showed one application session each for Auth, Checkout, Product and Inventory. Cart uses Redis. Checkout's old traced write sequence set the outbox trace context, created the order and lines, and created the outbox row. The indexed idempotency lookup and bounded order-history query already have matching indexes. The available timings are Prisma client spans that include acquisition and scheduling, so they do not support a new index or establish an expensive history query.

Checkout now initializes two reusable clients. The foreground pool keeps its five slots and the background pool has three slots for Kafka and reconciliation. Both disconnect on shutdown. The order insert, line inserts, and outbox insert run as one parameterized PostgreSQL statement. The existing unique key arbitrates competing submissions. The conflict path reads the winner in a new statement and still validates the quote digest. The event retains its trace context and the request acknowledges only after the SQL statement commits. Existing payment and reservation processing retain their transactional boundaries.

The optimized runs used the same four-vCPU Colima environment and workload settings as the instrumented baseline. A macOS file-comparison issue stopped an initial attempt before traffic. The successful runner verifies the instrumented service, entry point and adapter files inside the Checkout container before generating load. The additional recovery check resubmits any persisted order missing an original acknowledgement after the timed window. Pool snapshots may miss short bursts. The new transaction histograms mostly describe background work because order creation now uses a single SQL statement. SQL spans and end-to-end latency describe the foreground path.

### Measured results

**Two of three complete repetitions met the 200-VU budget. The acceptance gate remains open.** Unexpected errors were 0%, 3.63%, and 0%, compared with 4.56%, 9.30%, and 3.56% in the previous instrumented runs. All three optimized 200-VU tiers logged zero P2028 errors. The reported acquisition and execution bounds below describe the remaining interactive transactions and should be read alongside the foreground HTTP and SQL results.

| Run | VUs | Req/s | p50 / p95 / p99 ms | Errors | HTTP 500 / 503 | Orders stored / acknowledged | Acquisition / execution p95 bucket ms | P2028 start / expired / other | Lock waiters | Checkout pool active / waiting | CPU % / RAM MiB | Lag / outbox |
|---|---:|---:|---|---:|---|---|---|---|---:|---|---|---|
| 1 | 50 | 53.2 | 153.3 / 1061.3 / 1814.2 | 0% | 0 / 0 | 50 / 50 | 25 / 50 | 0 / 0 / 0 | 0 | 1 / 0 | 276.9 / 2086 | 0 / 0 |
| 1 | 100 | 108.6 | 81.6 / 3099.1 / 3636.7 | 0% | 0 / 0 | 100 / 100 | 25 / 50 | 0 / 0 / 0 | 0 | 0 / 0 | 296.9 / 2367 | 0 / 0 |
| 1 | 200 | 146.4 | 103.2 / 2488.5 / 3098.9 | 0% | 0 / 0 | 200 / 200 | 10 / 50 | 0 / 0 / 0 | 0 | 0 / 0 | 277.7 / 2516 | 0 / 0 |
| 2 | 50 | 21.1 | 445 / 6444.7 / 6791.6 | 2.25% | 9 / 0 | 41 / 41 | 50 / 250 | 0 / 0 / 0 | 0 | 0 / 0 | 277.9 / 2309 | 8 / 10 |
| 2 | 100 | 44.3 | 262.8 / 5574.3 / 7371.7 | 2.88% | 0 / 23 | 77 / 77 | 100 / 500 | 0 / 0 / 0 | 0 | 5 / 14 | 316.0 / 2457 | 15 / 10 |
| 2 | 200 | 47.1 | 267.1 / 10411.4 / 13723.2 | 3.63% | 0 / 58 | 142 / 142 | 100 / 250 | 0 / 0 / 0 | 0 | 0 / 0 | 283.5 / 2531 | 15 / 6 |
| 3 | 50 | 69.2 | 209 / 1458.6 / 1509.2 | 0% | 0 / 0 | 50 / 50 | 10 / 25 | 0 / 0 / 0 | 0 | 2 / 0 | 226.1 / 2356 | 0 / 0 |
| 3 | 100 | 64.5 | 216.2 / 3656.7 / 4173.5 | 0% | 0 / 0 | 100 / 100 | 25 / 100 | 0 / 0 / 0 | 0 | 2 / 0 | 283.9 / 2517 | 0 / 0 |
| 3 | 200 | 65.6 | 210.1 / 4030.5 / 7850.9 | 0% | 0 / 0 | 200 / 200 | 100 / 500 | 0 / 0 / 0 | 0 | 1 / 0 | 283.3 / 2777 | 22 / 2 |

- At 200 VUs, Checkout's foreground pool had sampled peaks of 0/0, 0/0 and 0/0 active/waiting. The background pool had peaks of 0/0, 0/0 and 1/0. These are sparse Prometheus snapshots. Direct PostgreSQL session snapshots after the three timed tiers showed Auth 5/5/1, Checkout 8/7/3, Inventory 2/2/2, and Product primary 5/5/1. The Product replica and the diagnostic connection are outside these totals. Connection pool caps are per process, so deploying additional Checkout replicas adds up to eight potential sessions per replica.
- At 200 VUs in the first optimized repeat, sampled order lookups took 122 and 293 ms and the matching atomic SQL write spans took 111 and 132 ms. The second repeat still returned 58 HTTP 503 responses on submission, with no HTTP 500, P2028, or persisted-order acknowledgement gap at that tier. That run did not record response error codes, so the exact origin of those 503s remains unresolved. At 50 VUs in that repeat, nine 500s occurred without an emitted Prisma code. The sampled failing trace showed one lookup and one longer raw SQL span. Short pool spikes and host scheduling are outside what these samples can resolve.
- An incomplete attempt lost its 50-VU measurement when a post-run Redis diagnostic timed out. Its 200-VU tier still measured 1.31% unexpected errors and 21 client requests without an acknowledgement. All 200 orders were in PostgreSQL. Retrying all 21 with the original cart version returned the original order ID. The three complete repetitions had no persisted-order acknowledgement gap. Redis diagnostics now report an unavailable sample without discarding HTTP timings.
- The Checkout, Kafka and foundation regressions passed 8/8, 1/1 and 6/6. The Kafka test covered replay after publishing, duplicate processing and outbox delivery. Every complete optimized tier held exactly 12 units, completed nine simulated payments and restored the other three units. The payment replay and same-key checkout checks passed. The first native Kafka attempt started testing before the broker accepted connections. The rerun waited for the listener and passed.
- Raw fixture results were written to the runner's temporary directories with suffixes `ioJna9`, `WA6Zuw`, and `Vwrtzl`. The partial attempt is `sufvS0`. All runs used disposable inventory and simulated payments. Cleanup retained database and Kafka volumes.

## Intermittent HTTP failures and latency

**The acceptance criteria remain unmet.** Repetition 1 had 1.25% unexpected errors at 100 VUs and one background transaction-start P2028 at 200 VUs. Repetition 3 had 1.88% unexpected errors at 200 VUs. Repetition 2 passed all tiers. These runs use the same fixture, tracing, Kafka topology, and timeouts as the optimized benchmark. The changes for this investigation are diagnostic.

The archived optimized repetition `WA6Zuw` records all nine HTTP 500s and all 81 HTTP 503s on `POST /api/v1/checkout`. It provides status aggregates and one sampled 500 trace with a 168 ms lookup and 2,441 ms raw-SQL span. It contains neither per-error response codes nor request/trace IDs for the 90 responses. The old disposable containers were removed, so there are no gateway or dependency logs to join for that historical repetition. The new runs reproduced the 500s but returned zero 503s. They do not establish the source of the earlier 503s.

### Correlated failures

| Repetition / VUs | Service and route | Client response | Sanitized backend classification | Count |
|---|---|---|---|---:|
| 1 / 100 | Checkout, POST /api/v1/checkout | 500 INTERNAL_ERROR | Database pool acquisition timeout | 7 |
| 1 / 100 | Checkout, POST /api/v1/checkout | 500 INTERNAL_ERROR | Unclassified | 3 |
| 3 / 200 | Checkout, POST /api/v1/checkout | 500 INTERNAL_ERROR | Database pool acquisition timeout | 30 |

All 40 responses joined on the same gateway and Checkout request IDs and trace IDs. Nginx recorded upstream 500 for those requests. The pool classification uses pg's exact connection acquisition timeout message. The two sampled failure traces ended at the idempotency lookup, after 2,318 and 2,899 ms. The spans measure client-side time including acquisition and scheduling. They do not show slow SQL execution at PostgreSQL. There was no correlated refusal or downstream HTTP error classification in these failures. The three unclassified failures remain unresolved. The one P2028 was recorded during a background transaction with no failed submission at that tier.

### Repeated measurements

| Run | VUs | Req/s | p50 / p95 / p99 ms | Errors | HTTP 500 / 503 | Orders stored / acknowledged | Acquisition / execution p95 bucket ms | P2028 start / expired / other | Lock waiters | Checkout pool active / waiting | CPU % / RAM MiB | Lag / outbox |
|---|---:|---:|---|---:|---|---|---|---|---:|---|---|---|
| 1 | 50 | 50.4 | 131.4 / 2606.3 / 3149.2 | 0% | 0 / 0 | 50 / 50 | 10 / 100 | 0 / 0 / 0 | 0 | 0 / 0 | 231.9 / 2240 | 0 / 0 |
| 1 | 100 | 55.2 | 146 / 6660.6 / 8080.9 | 1.25% | 10 / 0 | 90 / 90 | 50 / 250 | 0 / 0 / 0 | 0 | 2 / 0 | 289.7 / 2422 | 0 / 1 |
| 1 | 200 | 69.7 | 204.6 / 6739.6 / 8216.6 | 0% | 0 / 0 | 200 / 200 | 50 / 250 | 1 / 0 / 0 | 0 | 3 / 0 | 316.8 / 2568 | 37 / 4 |
| 2 | 50 | 62 | 233.9 / 1293.4 / 1418.6 | 0% | 0 / 0 | 50 / 50 | 25 / 100 | 0 / 0 / 0 | 0 | 0 / 0 | 256.9 / 2238 | 0 / 0 |
| 2 | 100 | 57.8 | 208.7 / 1789.2 / 2968.4 | 0% | 0 / 0 | 100 / 100 | 50 / 100 | 0 / 0 / 0 | 0 | 3 / 0 | 284.0 / 2591 | 0 / 0 |
| 2 | 200 | 80.9 | 175.2 / 7184 / 7314.7 | 0% | 0 / 0 | 200 / 200 | 25 / 100 | 0 / 0 / 0 | 0 | 1 / 0 | 275.1 / 2629 | 0 / 0 |
| 3 | 50 | 117 | 88.2 / 688.5 / 815.8 | 0% | 0 / 0 | 50 / 50 | 10 / 25 | 0 / 0 / 0 | 0 | 1 / 0 | 248.4 / 2254 | 0 / 0 |
| 3 | 100 | 57.9 | 166.2 / 3014.8 / 3102 | 0% | 0 / 0 | 100 / 100 | 50 / 250 | 0 / 0 / 0 | 0 | 1 / 0 | 284.0 / 2668 | 65 / 1 |
| 3 | 200 | 50.9 | 182.5 / 10189.6 / 11106.6 | 1.88% | 30 / 0 | 170 / 170 | 100 / 500 | 0 / 0 / 0 | 0 | 3 / 0 | 293.8 / 2722 | 65 / 28 |

At 200 VUs all three repetitions held exactly 12 units. Every persisted order was acknowledged in the original response, and resubmission of held orders returned the original IDs. All nine tiers passed inventory and repeated-payment checks. The client workload p95s at 200 VUs were 6.74, 7.18 and 10.19 seconds.

| 200-VU submission metric | Run 1 | Run 2 | Run 3 |
|---|---:|---:|---:|
| Nginx total / upstream p95, ms | 8,235 / 8,235 | 7,208 / 7,209 | 10,966 / 10,966 |
| Paired Nginx total minus upstream p95, ms | 1 | 1 | 1 |
| Checkout handler p95, ms | 3,914 | 4,758 | 5,786 |
| Auth request p95, ms | 524 | 1,406 | 529 |
| Cart request p95, ms | 831 | 1,490 | 1,521 |
| Product request p95, ms | 257 | 54 | 155 |
| Foreground Checkout active / waiting peak | 1 / 0 | 0 / 0 | 3 / 0 |
| Background Checkout active / waiting peak | 3 / 0 | 1 / 0 | 3 / 0 |
| Kafka lag peak, records across sampled series | 37 | 0 | 65 |

Service times come from matching submission request IDs. Auth includes more than one call per request where applicable. Percentiles are independent and are not additive. The gateway timing difference is at the log's millisecond resolution. The gateway spent nearly all observed time waiting on its upstream, while the service logs show delay spread across Checkout, Cart and Auth. PostgreSQL pool snapshots missed the transient waits that the error messages captured. Inventory and Checkout settled every persisted order. Checkout logged 400, 410 and 380 consumed events across the repetitions and one retryable delivery failure in run 1. Diagnostic snapshots at the end of each run showed no unhealthy service or container restart. Startup and shutdown logs are separate from the timed intervals.

### Sampled container peaks at 200 VUs

CPU is a percentage of one CPU. CPU and memory peaks for a container can occur in different samples.

| Container | Run 1 CPU % / MiB | Run 2 CPU % / MiB | Run 3 CPU % / MiB |
|---|---:|---:|---:|
| alertmanager-1 | 0.7 / 14 | 5.6 / 15 | 13.7 / 16 |
| auth-1 | 39.0 / 229 | 37.7 / 275 | 31.8 / 261 |
| backup-storage-1 | 0.8 / 17 | 0.0 / 17 | 3.4 / 17 |
| blackbox-1 | 1.9 / 13 | 2.1 / 11 | 2.2 / 11 |
| cart-1 | 49.8 / 123 | 51.9 / 132 | 36.4 / 132 |
| checkout-1 | 45.8 / 252 | 49.7 / 251 | 49.5 / 242 |
| collector-1 | 8.4 / 62 | 9.7 / 75 | 7.5 / 79 |
| delay-proxy-1 | 3.9 / 24 | 8.3 / 29 | 4.2 / 27 |
| gateway-1 | 6.8 / 13 | 9.7 / 16 | 7.8 / 14 |
| grafana-1 | 2.6 / 106 | 3.8 / 129 | 4.0 / 109 |
| inventory-1 | 42.0 / 158 | 47.3 / 176 | 34.3 / 174 |
| kafka-1 | 44.0 / 395 | 17.7 / 333 | 40.0 / 411 |
| kafka-2-1 | 36.3 / 401 | 31.5 / 340 | 48.4 / 381 |
| kafka-3-1 | 40.5 / 361 | 24.3 / 360 | 40.1 / 358 |
| postgres-1 | 23.2 / 100 | 29.4 / 106 | 18.1 / 111 |
| product-1 | 39.1 / 171 | 61.7 / 175 | 59.4 / 171 |
| prometheus-1 | 0.8 / 34 | 1.0 / 42 | 3.1 / 32 |
| redis-1 | 4.8 / 8 | 5.8 / 11 | 3.0 / 8 |
| replica-1 | 6.9 / 46 | 10.1 / 46 | 8.8 / 46 |
| storefront-1 | 1.8 / 5 | 1.2 / 7 | 2.8 / 5 |
| tempo-1 | 22.9 / 156 | 30.3 / 138 | 6.0 / 151 |

### Diagnostic changes and remaining issue

Gateway access logs now include upstream status and connection, header and response timing. Request and dependency failures emit bounded classifications without recording request bodies, query strings, credentials or raw exception messages. The benchmark joins observed responses with these sanitized logs and retains readiness snapshots and sampled query traces. Its temporary result directories have suffixes `26CzLK`, `qM9sB5`, and `yMwcw3`. Each contains `http-diagnostics.json` with the per-error correlations and `results.json` with timings and resource samples. Use the same three-run procedure documented above to reproduce the measurements.

No business or resource configuration was changed. The confirmed remaining failure is intermittent Checkout acquisition timeout on foreground requests, with one observed background P2028. The measurements show neither a safe configuration change that resolves the failures nor a basis for increasing timeouts or connection limits. The archived 503s require a new occurrence with correlated diagnostics before attributing them.

## Event-based pool and request admission investigation

All nine HTTP tiers met the error budget. One background P2028 in repetition 2 means the full acceptance gate remains open. At 200 VUs, whole-workload p95 ranged from 2.60 to 9.39 seconds. The historical benchmarks remain above for comparison. These runs used the same four-vCPU Colima environment, 5.77 GiB engine memory, three-broker Kafka topology, tracing configuration, test payment workflow, and 12-unit fixture per tier.

### Three repetitions

| Run | VUs | Req/s | HTTP p95 ms | Unexpected errors | Ack / persisted | P2028 | Foreground wait peak / queued p95 ms / queue timeouts | Background wait peak / queued p95 ms / queue timeouts | PostgreSQL lock waiters peak |
|---|---:|---:|---:|---:|---|---:|---|---|---:|
| 1 | 50 | 43.2 | 2384.2 | 0% | 50 / 50 | 0 | 27 / 1000 / 0 | 1 / — / 0 | 0 |
| 1 | 100 | 141.7 | 988.4 | 0% | 100 / 100 | 0 | 40 / 250 / 0 | 1 / — / 0 | 0 |
| 1 | 200 | 104.7 | 2598.6 | 0% | 200 / 200 | 0 | 40 / 1000 / 0 | 1 / — / 0 | 0 |
| 2 | 50 | 96.4 | 478.8 | 0% | 50 / 50 | 0 | 31 / 100 / 0 | 1 / — / 0 | 0 |
| 2 | 100 | 59.8 | 3608.2 | 0% | 100 / 100 | 0 | 43 / 2000 / 0 | 1 / — / 0 | 0 |
| 2 | 200 | 30.1 | 9391.7 | 0% | 200 / 200 | 1 | 43 / 1000 / 0 | 1 / — / 0 | 0 |
| 3 | 50 | 96.8 | 401.7 | 0% | 50 / 50 | 0 | 16 / 50 / 0 | 1 / — / 0 | 0 |
| 3 | 100 | 50.1 | 2248.7 | 0% | 100 / 100 | 0 | 16 / 250 / 0 | 1 / — / 0 | 0 |
| 3 | 200 | 90.1 | 2791.7 | 0% | 200 / 200 | 0 | 92 / 2000 / 0 | 1 / — / 0 | 0 |

The foreground and background pools retained their five- and three-connection limits. Queue peaks are cumulative within the process through the reported tier. Queued-acquisition p95s are upper bucket bounds for successful acquisitions that arrived when the pool had reached its connection limit and had no idle connection. They include waiting and scheduling until pg hands a connection to the caller. Event counters are tier deltas. Bounded labels track opens, checked-out clients, releases, removals, pool wait timeouts, and connection creation errors. The benchmark samples these counters at tier boundaries, while per-event high-water marks capture bursts that periodic Prometheus snapshots miss.

| 200-VU run | Foreground peak total / idle / checked out / waiting | Background peak total / idle / checked out / waiting | Foreground acquired / released | Background acquired / released | Successful foreground queued acquisitions |
|---|---|---|---|---|---:|
| 1 | 5 / 5 / 5 / 40 | 3 / 3 / 2 / 1 | 604 / 604 | 237 / 237 | 289 |
| 2 | 5 / 5 / 5 / 43 | 3 / 3 / 3 / 1 | 610 / 610 | 301 / 301 | 319 |
| 3 | 5 / 5 / 5 / 92 | 3 / 3 / 3 / 1 | 604 / 604 | 240 / 240 | 387 |

The maximum values in a row can occur at different instants. No live pool wait timeout, connection-establishment timeout, or connection creation failure was counted in either pool during the nine measured tiers. The lone background P2028 reported that Prisma could not start the transaction in time, with no corresponding pg acquisition timeout. Its pg-level cause remains unproven. Every tier acknowledged every persisted order, held exactly 12 units, verified duplicate checkout IDs, completed nine simulated payments, and recovered the remaining three units through compensation and expiry. There were no HTTP 500 or 503 responses.

### Request path and PostgreSQL evidence

Two successful Checkout POST traces were sampled per 200-VU repetition. The table gives ranges across those samples in milliseconds. The enclosing HTTP span ends on response finish and includes serialization and response handling. It does not isolate socket flush or serialization from other uninstrumented work. Remote auth and read spans measure their HTTP calls up to response headers. Nested service times should not be added to those spans.

| Trace stage | Run 1 | Run 2 | Run 3 |
|---|---:|---:|---:|
| Checkout customer authentication | 130–179 | 247–260 | 143–155 |
| Checkout cart retrieval | 16–185 | 319–718 | 105–154 |
| Checkout product validation | 9–28 | 176–215 | 19–61 |
| Checkout idempotency lookup | 26–72 | 58–790 | 19–58 |
| Checkout atomic order and outbox write | 5–70 | 8–753 | 34–669 |
| Checkout HTTP handler through response finish | 254–469 | 1,614–1,973 | 426–994 |
| Authentication inside Cart | 8–73 | 109–460 | 44–87 |
| Redis operation inside Cart | 0.3–3.7 | 1.8–4.7 | 3.7–7.5 |

The Cart trace samples attribute much of the slow Cart path to its own Auth call. Auth still verifies an active session through its database. Checkout SQL spans include pool acquisition, client scheduling, protocol time and execution. The disposable PostgreSQL cluster reported that the `pg_stat_statements` extension was absent. Role-tagged activity samples showed foreground active-query ages up to 59 ms at 200 VUs and no sampled lock waiters. They also showed background sessions idle in transaction while waiting for a client command. These point-in-time observations neither measure cumulative database execution per statement nor exclude unsampled lock waits. In the slow second run, submission p95 at Nginx was 14.42 s with a paired gateway/upstream difference of about 1 ms at p95. Auth, Cart, database checkout and scheduling can all contribute to a different request's tail latency.

### Admission decision and remaining evidence

The measured foreground queue handled up to 92 waiters and all submissions completed in this series. Earlier series confirmed acquisition timeouts on the same route, so the risk remains intermittent. A fixed rejection threshold chosen from queue depth alone would reject some requests that succeeded here. Foreground admission also would not directly address the observed background P2028. There is no new application queue or admission policy. The existing pg wait timeout remains 2,000 ms and the pg waiter list has no explicit capacity. Any future admission experiment needs a finite capacity and wait budget, rejection before any business write, and replay with the original cart version. To select those limits from evidence, measure repeated failure bursts with per-operation queue and connection hold times, full slow-request traces, and server-side duration statistics together. Compare the admission experiment using the same workload and account for rejected requests in the error budget.

The raw temporary result suffixes are `wJijBa`, `kBVQak`, and `skT70p`. Each contains `results.json`, the pool event report, and the sanitized HTTP correlation artifact. The instrumented sample procedure is the same three-run command described above. Existing data and volumes were preserved.

Verification passed 6/6 foundation tests, 8/8 Checkout tests, and 1/1 Kafka event suite. The Compose runner removed all three fixture projects’ containers and networks and retained their volumes.

## Lease-based outbox relay

The prior Product, Inventory, and Checkout relay opened an interactive PostgreSQL transaction, took a transaction-scoped advisory lock, selected up to 32 events, awaited Kafka acknowledgement, and updated publication marks before commit. The lock and connection were occupied from lock acquisition until transaction completion. The relay configured a 30-second interactive transaction limit and a six-second Kafka send timeout. No historical relay-specific timers recorded its actual lock hold distribution. The earlier Checkout P2028 came from the instrumented transaction wrapper, which the original relay did not call. The log therefore cannot attribute that failure directly to the relay. Consumer and payment transactions can still hold their own connections.

The new relay commits an atomic claim statement before sending to Kafka. It selects up to 32 eligible aggregate heads with `FOR UPDATE SKIP LOCKED`. Each batch receives a unique ownership token with a 60-second lease based on the PostgreSQL clock. Claimed or deferred heads block their own successors. Independent aggregates can publish concurrently. A second statement marks publication only after the broker acknowledges it and only while the row still has that ownership token. Failure releases the claim with durable exponential backoff and jitter. If a process dies or the retry update fails, the lease expires. A crash after acknowledgement can replay the same event ID, which the existing consumer receipts and state guards accept without reapplying the business effect. Kafka envelopes, trace headers, DLQ handling, and replay semantics remain compatible.

### Repeated benchmark

All nine HTTP tiers passed with zero unexpected errors. The three 200-VU tiers persisted and acknowledged all 200 orders, held exactly 12 units, and passed replay and payment checks. Checkout recorded zero P2028 errors. The sampled cross-service Prometheus snapshots contained no P2028 counters. The latter observation is limited by scrape timing and is not a complete log count for every service in the first two runs. Four vCPUs, 5.77 GiB of Colima memory, three brokers, tracing, fixtures, pool sizes, and database timeout settings were preserved.

| Run | VUs | Req/s | HTTP p95 ms | Unexpected errors | Ack / persisted | P2028 | Foreground wait peak / queued p95 ms / queue timeouts | Background wait peak / queued p95 ms / queue timeouts | PostgreSQL lock waiters peak |
|---|---:|---:|---:|---:|---|---:|---|---|---:|
| 1 | 50 | 53.5 | 1092.4 | 0% | 50 / 50 | 0 | 27 / 100 / 0 | 1 / — / 0 | 0 |
| 1 | 100 | 184.4 | 378.4 | 0% | 100 / 100 | 0 | 27 / 100 / 0 | 1 / — / 0 | 0 |
| 1 | 200 | 146.2 | 2296.3 | 0% | 200 / 200 | 0 | 75 / 500 / 0 | 1 / — / 0 | 0 |
| 2 | 50 | 75.9 | 506.8 | 0% | 50 / 50 | 0 | 22 / 250 / 0 | 1 / — / 0 | 0 |
| 2 | 100 | 121.9 | 2089.1 | 0% | 100 / 100 | 0 | 25 / 500 / 0 | 1 / — / 0 | 0 |
| 2 | 200 | 170.3 | 3007.7 | 0% | 200 / 200 | 0 | 60 / 1000 / 0 | 1 / — / 0 | 0 |
| 3 | 50 | 71.8 | 738.9 | 0% | 50 / 50 | 0 | 35 / 250 / 0 | 1 / — / 0 | 0 |
| 3 | 100 | 68.1 | 3118.1 | 0% | 100 / 100 | 0 | 35 / 1000 / 0 | 1 / — / 0 | 0 |
| 3 | 200 | 116.7 | 3360.2 | 0% | 200 / 200 | 0 | 70 / 1000 / 0 | 1 / — / 0 | 0 |

The columns below compare the immediately preceding instrumented benchmark with this implementation. Duration p95s are upper histogram bucket bounds in milliseconds. Interactive transaction timings now primarily describe the remaining consumers and payment work. The new relay claim and mark each use a single autocommitted statement. Client timings include connection acquisition and scheduling. Kafka send duration is measured separately between those statements.

| Run | 200-VU p95 ms | Kafka lag peak | Outbox backlog peak | Background active / waiting event peaks | Idle in transaction snapshots (positive / total) | Checkout transaction acquisition / execution p95 ms | Claim / send / mark p95 ms |
|---|---:|---:|---:|---|---|---|---|
| Prior 1 | 2598.6 | 91 | 0 | 2 / 1 | 2 / 5 | 25 / 100 | — / — / — |
| Prior 2 | 9391.7 | 101 | 9 | 3 / 1 | 6 / 12 | 100 / 500 | — / — / — |
| Prior 3 | 2791.7 | 132 | 28 | 3 / 1 | 1 / 5 | 25 / 100 | — / — / — |
| New 1 | 2296.3 | 32 | 0 | 3 / 1 | 0 / 4 | 50 / 100 | 100 / 1000 / 100 |
| New 2 | 3007.7 | 19 | 40 | 2 / 1 | 1 / 4 | 25 / 50 | 250 / 1000 / 250 |
| New 3 | 3360.2 | 69 | 5 | 3 / 1 | 2 / 5 | 50 / 250 | 100 / 500 / 250 |

The previous workload p95s ranged from 2.60 to 9.39 seconds at 200 VUs. This series ranged from 2.30 to 3.36 seconds. Sampled Kafka lag was lower across this series, while one new outbox backlog sample was higher. These are isolated samples of a variable workload. They do not establish that the relay was the only cause of the earlier latency or P2028. Some PostgreSQL background sessions still appeared idle in transaction. The relay no longer creates that condition during broker I/O.

The three raw result directory suffixes are `5rHfWe`, `PQd1xv`, and `FRD3FN`. Each holds the per-tier results, phase counters and sanitized diagnostics. Existing database and Kafka volumes were preserved.

### Deployment

Apply the additive Product, Inventory and Checkout migrations before starting the new workers. Drain and stop the old publisher instances for each affected service before enabling the new ones. An old publisher does not understand leases and cannot safely run alongside a new publisher for the same outbox. If rolling back, stop the new publishers before starting the old ones. Preserve the outbox and consumer receipts so any event replay retains the original ID.

### Relay recovery verification

Foundation passed 6/6, Checkout passed 8/8, and the expanded real-Kafka event suite passed 1/1. The event suite used separate database clients and publisher processes. It verified that one publisher can work on another aggregate while its peer holds an active lease, that a successor cannot pass that lease, and that the waiting publisher has zero open database transactions during the Kafka phase. It killed publishers with SIGKILL before sending and after broker acknowledgement, advanced the stored expiry to avoid a 60-second wall-clock wait, and recovered both using the original event ID. It also exercised a listener that drops broker connections, durable retry deferral, graceful shutdown waiting for the publication mark, consumer restart, duplicate receipt handling, and dead-letter delivery. The first event run reached the final receipt check and failed on a stale test variable. The corrected full rerun passed. The additive migrations applied to the existing disposable native fixtures and to all three fresh benchmark stacks.

## Final outbox reliability and sustained-load verification

### Controlled soak

The isolated four-vCPU, three-broker Colima soak completed in 1,811.963 seconds. It scheduled 30 waves of 20 shoppers, one per minute, with a fresh 12-unit product per wave. Each wave used the existing browse, search, login, cart, review, submit and history workload and simulated-payment settlement. This is a paced endurance workload. The separate 200-VU runs test peak concurrency.

| Soak measurement | Observed result |
|---|---:|
| Timed HTTP requests | 4,800 |
| Average requests/s over the full window | 2.65 |
| Pooled timed request p95 | 357.6 ms |
| Unexpected HTTP errors | 0 |
| Persisted / acknowledged orders | 600 / 600 |
| Completed payments / stock-rejected orders | 270 / 240 |
| Wave-end drain checks passed | 30 / 30 |
| Unpublished Product / Inventory / Checkout at final audit | 0 / 0 / 0 |
| Unsettled orders / active holds | 0 / 0 |
| Products with stock or completed payment mismatches | 0 |
| P2028 lines across complete application and infrastructure logs | 0 |

The audit read 36,218 lines from 24 containers through graceful shutdown. Every expected service was present. Inventory, Checkout and Cart committed offsets had zero available or truncated records at final audit. All 30 products reconciled on-hand stock and committed reservation quantity with completed order quantity. The largest scraped oldest-due age was 321 ms in Product, with one pending row at peak. Scrapes observed zero oldest-due age in Inventory and Checkout. The SQL checks at each wave's settlement and at final drain found all three outboxes empty. Oldest-due age is relative to the unpublished row's scheduled next attempt, so a retry can reset it. These are sample peaks and do not capture every short queue burst.

### Three 200-VU repetitions

Each repetition used a fresh isolated stack and retained the 50- and 100-VU warm-up tiers. The HTTP table covers the 200-VU window. Peak backlog and age combine direct SQL samples with the existing Prometheus samples taken during that tier. Counts and age can peak at different samples.

| Run | Requests/s | Workload p95 | Unexpected HTTP errors | Orders persisted / acknowledged | Product peak count / oldest due | Inventory peak count / oldest due | Checkout peak count / oldest due |
|---|---:|---:|---:|---:|---|---|---|
| 1 | 84.6 | 5.08 s | 0% | 200 / 200 | 0 / 0 ms | 14 / 1,101 ms | 15 / 960 ms |
| 2 | 165.4 | 2.09 s | 0% | 200 / 200 | 0 / 0 ms | 1 / 13 ms | 4 / 29 ms |
| 3 | 131.3 | 1.88 s | 0% | 200 / 200 | 0 / 0 ms | 2 / 173 ms | 0 / 0 ms |

In the first 200-VU run the snapshot immediately after timed traffic still showed 14 unpublished Inventory rows. They were 341 ms past the oldest scheduled attempt. All outboxes were empty by the first drain check after business settlement. The other two 200-VU runs already had empty outboxes at the post-traffic snapshot. All nine tiers passed the post-settlement drain check. Each tier held exactly 12 units, completed nine payments, verified duplicate checkout and payment handling, and passed stock and payment reconciliation. Every final audit found zero unpublished events, unsettled orders, active holds, or committed offset lag.

The complete benchmark log audits read 60,218 lines across 72 containers through shutdown and found zero P2028 lines. Combined with the soak, the audit covered 96,436 lines across 96 disposable containers, including service background workers. These measurements still show variable tail latency. The soak does not establish continuous 200-VU capacity, and sampled backlog maxima do not bound all short-lived spikes.

The soak result directory suffix is `chxjfq` and the three benchmark suffixes are `4Q2bsM`, `eAu2WC`, and `9ywnaa`. The raw artifacts are `results.json`, `http-diagnostics.json`, and `complete-log-audit.json`. Use `PERF_SOAK=1 integration/performance/run.sh` for the paced soak. Run `PERF_LOAD_ONLY=1 integration/performance/run.sh` sequentially three times for the warm-up and 200-VU benchmark. The harness selects disposable databases, Kafka, Redis, and simulated payments. Pools and timeouts were preserved.

### Lease expiry, stale ownership and crash recovery

The real-Kafka regression held the first publisher's acknowledged send result at the relay boundary until the original 60-second database lease expired naturally. This delays delivery of the acknowledgement to the relay without changing Kafka's network timeout. The oldest due age reached **60,149 ms** and the scenario completed in **60,190 ms**. A second publisher acquired a different token for the same event while the successor remained blocked. Releasing the first publisher's delayed acknowledgement updated **zero** rows. The second token and unpublished state remained intact until its owner finished and marked the row.

The broker observer read `head, head, tail` at increasing offsets in one partition. Both head records had the same event ID. Inventory stored one receipt for that ID and retained the existing stock count of seven after replay. The suite also re-ran the competing-publisher and broker-failure checks, publisher SIGKILL before publish and after acknowledgement, and graceful shutdown during publication marking. The post-acknowledgement crash may still produce a duplicate Kafka record by design. The test verified idempotent business processing and aggregate head order for the observed deliveries. It does not simulate a broker TCP acknowledgement taking 60 seconds or establish that a delayed duplicate can never arrive after a successor.

Foundation passed 6/6, Checkout passed 8/8, and the real-Kafka events suite passed 1/1. The regression logged no P2028. The four Compose fixtures shut down and removed only their containers and networks. Existing data and persistent volumes were preserved.

## Final late Kafka acknowledgement audit

The audit ran against a fresh, private Compose project with a real Kafka 4.1.1 broker and separate PostgreSQL databases. A loopback TCP proxy in the test process forwarded Kafka frames and gated one Produce request or its correlated response. Publisher A and Publisher B used independent producer instances and PostgreSQL clients, with producer idempotence disabled. There were no old publishers or normal application processes on the audited databases. The 60-second lease expired according to PostgreSQL's clock. Only A's test client used an 85-second Kafka request and send budget. This allowed a genuine network-level delay while preserving production broker, database, lease and pool settings.

| Wire gate | A's broker response observed at proxy | A's send completed | Actual partition 2 records in offset order | Inventory next committed offset |
|---|---:|---:|---|---:|
| Hold Produce response before it reaches A | 43 ms | 60,240 ms | 0 A head, 1 B duplicate head, 2 B successor | 3 |
| Hold A's Produce request before the broker sees it | 60,536 ms | 60,541 ms | 3 B head, 4 B successor, 5 A late duplicate head | 6 |

Timings start at entry to A's relay call. The first case held actual response bytes while A's Kafka send promise remained unresolved. In the second case Kafka generated the response itself after the lease expired and after B's successor had been applied.

Before expiry, a competing claim returned no work. After expiry B claimed the same head ID with a different ownership token. The successor remained ineligible after B's broker acknowledgement and became eligible when B committed the publication mark. When A's real send completed, its SQL update affected zero rows. The stored publication timestamp, ownership fields and other row contents were unchanged. A broker observer matched every record to the producing client's acknowledged offset. Inventory committed the next offset after the last record with zero available or truncated records. Each pair of distinct event IDs had exactly two receipts. Each aggregate ended with one committed reservation and six of seven units on hand. Checkout and Inventory outboxes both drained.

### Design assessment

The database lease token protects PostgreSQL publication state. It cannot withdraw a send from a separate producer or prevent that producer from appending a late duplicate. At-least-once delivery and durable consumer receipts cover that case. The lease and predecessor checks order the first effective publication of the head before its successor. The audit confirms that the physical Kafka log can later append a duplicate head and that the consumer skips that duplicate.

Production's relay configures a 6-second Produce timeout, an 8-second KafkaJS request default and no producer retries. Those settings bound individual Kafka operations and reduce the likelihood of an in-flight send outliving the 60-second lease. They do not make an ambiguous acknowledgement equivalent to a broker rejection. Lease renewal could reduce overlapping sends during intentionally long operations. It adds writes, delays recovery when a live publisher stalls, and still cannot retract a message already at the broker. Broker fencing would require a coordinated producer identity and transactional protocol across owners, with changes to how consumers read transactions. Producer idempotence alone does not cover different producer instances. Consumer sequence enforcement would require a sequence contract and a policy for gaps and recovery. The tested late duplicate caused no incorrect ordering of business effects, so the audit left the relay and consumer contracts unchanged.

This verifies message and ownership behavior for the fixture's two deterministic wire delays on one real broker. It does not measure the likelihood of such a delay under the shorter production settings or cover every possible broker failover ordering. To reproduce against the selected isolated Docker engine:

```sh
docker context show
integration/outbox-audit.sh
```

The runner initializes isolated databases and Kafka volumes, clones databases for the existing suites, and runs Foundation, Checkout, the two network cases, and the preserved real-Kafka event suite. It does not start application service replicas or load merchant credentials. The runner's temporary log directory suffix for this result is `bpwNuv`.

Foundation passed 6/6, Checkout passed 8/8, both network cases passed, and the preserved real-Kafka suite passed 1/1. The preserved suite still checks active-token fencing while the replacement's acknowledgement is held, publisher SIGKILL on both sides of acknowledgement, broker failure and retry, natural lease expiry, receipt deduplication, dead-letter delivery, and graceful shutdown. Earlier attempts exposed fixture setup races, a Redis readiness log case difference, and an environment override that enabled simulated payments during the production-route regression. The runner waits for topic and migration jobs before cloning databases, recognizes both Redis readiness log forms, and enables simulated payment routes only for the event suite. The completed run stopped its containers and network with volumes retained.

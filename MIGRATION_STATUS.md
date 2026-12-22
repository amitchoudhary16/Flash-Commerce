# Flash Commerce migration status

This log records milestones in implementation order. Later entries supersede earlier descriptions. Start with the [current architecture](ARCHITECTURE.md), [operations guide](OPERATIONS.md), and [performance report](integration/performance/REPORT.md).

## Inventory

Inventory runs as an independent Express process on port 3004. Its PostgreSQL database is `flash_inventory` on port 55433. Inventory owns its Prisma schema, generated client and migration history under `backend/inventory`. The runtime login has table permissions and a separate owner applies migrations. The legacy `flash_commerce.inventory` schema remains in place. The new service starts with its own stock records and does not copy legacy inventory or query Product or Checkout tables.

### Run locally

From the repository root with Node and PostgreSQL installed:

```sh
npm ci
npm run inventory:setup
npm run start:inventory
```

Setup starts the Inventory cluster, applies migrations to the development and test databases, writes private local credentials and generates the client. Rerun setup after a reboot to start the cluster or after schema changes to update both databases. For a configured development database, `npm run inventory:migrate` deploys pending migrations and `npm run inventory:generate` rebuilds the client. After setup, the existing `npm run dev` launcher also starts Inventory. Use one launcher at a time.

### API contract

Admin routes below use the prefix `/api/v1/admin/inventory`. They require an admin session, origin and CSRF header checked by Auth. Vite forwards these routes through the local gateway to Inventory.

| Method and path | Operation |
| --- | --- |
| POST / | Create stock with a product UUID and integer quantity in `{ productId, onHand }`. Duplicate creation returns 409. |
| PATCH /:id | Set an absolute `onHand` count. An update below the current reserved quantity returns 409. |
| GET /:id | Read `productId`, `onHand`, `reserved` and `available`. |
| GET /low-stock?threshold=5 | List rows with available quantity at or below the threshold. Default 5. |

Internal routes use the prefix `/internal/inventory` and require `Authorization: Bearer <INVENTORY_SERVICE_TOKEN>`.

| Method and path | Operation |
| --- | --- |
| POST /validate | Check `{ items: [{ productId, quantity }] }`. Success returns 204. This is a point-in-time check. |
| POST /reservations | Supply a caller-generated UUID in `reservationId` and the same items format. The transaction locks products in a consistent order and holds all lines together. Retry the same ID and quantities to retrieve the reservation's current state. |
| POST /reservations/:id/commit | Trusted payment caller confirms successful payment. Commit consumes on-hand stock exactly once. |
| POST /reservations/:id/cancel | Release an active hold. Retrying a successful cancellation returns the cancelled reservation. |

Holds expire after 15 minutes using the deadline persisted with the reservation and the PostgreSQL clock. Available quantity equals on-hand stock minus unexpired held lines. An expired hold immediately frees capacity and rejects commit, including across process restarts. Availability is computed on access. The Inventory worker also records EXPIRED and queues its notification in one transaction. Historical reservation records remain available. Commit and cancellation are terminal outcomes. Post-payment returns would require a separate restocking workflow.

### Verification

- `npm run test:inventory` passed six tests against the separate PostgreSQL test database. Eight simultaneous reservations for two units produced two successes. A failed multi-product request left no partial reservation.
- The suite also verified retries, cancellation, late payment rejection, database-backed expiration, low-stock calculation, event replay and protected HTTP commands.
- The standalone server returned HTTP 200 from `/health/ready` against the development Inventory database.
- `npm run test:all` passed all 36 existing foundation, database, Auth, Product, Cart, Checkout and storefront tests.

## Kafka event flow

Product, Checkout, Inventory and Cart start Kafka workers inside their service processes. Catalogue, cart review, order history, stock reads and admin authorization keep their REST APIs.

| Publisher | Event | Consumer and effect |
| --- | --- | --- |
| Product | PRODUCT_CREATED | Inventory initializes zero stock once per product. A database trigger covers API creation, seeding and imports. The migration queues existing products once. |
| Checkout | RESERVATION_REQUESTED | Inventory attempts one atomic reservation for the order ID. |
| Inventory | STOCK_RESERVED / STOCK_REJECTED | Checkout moves from RESERVING_STOCK to AWAITING_PAYMENT or STOCK_REJECTED. |
| Inventory | RESERVATION_EXPIRED | Checkout marks the unpaid order expired. A database sweep resumes after restart. |
| Checkout | PAYMENT_SUCCESS | Inventory commits a valid hold. A late confirmation that cannot commit leads to PAYMENT_REVIEW. |
| Checkout | PAYMENT_FAILED / PAYMENT_CANCELLED | Inventory releases the hold. The cart stays intact. |
| Inventory | STOCK_COMMITTED / COMMIT_REJECTED | Checkout finalizes PAID or records PAYMENT_REVIEW. |
| Checkout | ORDER_PAID | Cart clears the purchased version and records the order ID atomically in Redis. Edits made after checkout survive. |
| Cart | CART_PROCESSED | Checkout marks the paid order COMPLETED after Cart processes the purchased version. |

### Razorpay checkout

Set `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET` and a separate `RAZORPAY_WEBHOOK_SECRET` in the Checkout service environment. Enable automatic capture in Razorpay and register the externally reachable HTTPS route `/webhooks/razorpay` for `payment.captured` and `payment.failed`. Route this path directly to Checkout, preserving its raw request body. Run `npm run kafka:topics` on existing installations to provision the Cart acknowledgement topic.

After Inventory confirms reservation, the order page offers payment or cancellation. Checkout obtains identity from Auth's verified access token and uses the persisted, server-priced INR order total. The provider order receipt is the commerce order UUID. Repeated create requests reuse the provider order. The browser callback verifies the signature against the stored order ID and fetches the payment status from Razorpay. Webhook processing verifies the exact signed bytes before parsing them. Both paths check the amount, currency and provider order and persist the payment transition together with its Kafka outbox row.

Failed and cancelled payments release the stock hold and preserve the cart. A capture after release or a failed Inventory commit goes to PAYMENT_REVIEW. The P0 reconciliation worker described below now handles verified Razorpay refunds; unsupported historical provider modes and provider inconsistencies still need operator review. Customer receipts expose the recorded payment status and provider payment ID. Existing order history remains readable.

The simulated payment endpoint exists only when both `NODE_ENV=test` and `ENABLE_TEST_PAYMENTS=1` are set. Test-mode Razorpay keys require those same settings. Without live credentials, production payment initiation fails closed. Configure Dashboard credentials and exercise the hosted widget on a staging account before enabling live payments.

### Delivery and recovery

- Each publishing database writes its own outbox within the business transaction. Events carry a stable UUID, version, source, type, aggregate UUID and JSON payload. The Kafka key is the aggregate UUID.
- The original relay serialized publication with a PostgreSQL transaction lock. The [lease-based relay](#lease-based-outbox-relay) supersedes that implementation and still marks rows published after broker acknowledgement. A crash between acknowledgement and database commit can send the same event twice.
- Consumers use stable groups per service. PostgreSQL consumers write their receipt and business changes in one transaction. Cart uses an atomic Redis operation backed by the existing AOF. Payment references, order transitions and reservation IDs also guard against the same operation arriving with a different event ID.
- Publisher failures leave the outbox pending. Consumer failures retry four times with backoff and then publish to `<prefix>.dead-letter`. Source offsets advance after processing or a successful dead-letter write. Dead letters carry the source topic, original key, partition, offset, consumer, reason and base64-encoded original value. After correcting the underlying issue, replay the decoded value with its original key and event ID to its source topic. Successful consumers deduplicate the replay.
- Structured logs record publish, consume, retry and dead-letter outcomes. The local broker keeps topic data on disk across restarts with unlimited event-topic retention. The local single-broker configuration provides no replica failover.

### Local operation

Install Apache Kafka with its KRaft command-line tools. On this Mac the Homebrew package provides `kafka-storage` and `kafka-server-start`. From the repository root:

```sh
npm ci
npm run db:generate
npm run db:migrate
npm run db:migrate:auth-test
npm run inventory:setup
npm run payment:setup
npm run kafka:start
```

Leave the broker running. In a second terminal run `npm run kafka:topics` once, then `npm run dev`. Local broker/controller listeners use loopback ports 9092 and 9093. To use an existing broker configure `KAFKA_BROKERS`, `KAFKA_PREFIX` and, for topic creation, `KAFKA_REPLICATION_FACTOR`. The supplied broker and plaintext client configuration target trusted local development.

Run `npm run test:events` with Kafka, both PostgreSQL test databases, and Redis binaries available. The test creates isolated Kafka topics/groups and a private Redis instance, then starts and kills an Inventory worker subprocess. The commerce and Inventory regression suites remain available as `npm run test:all` and `npm run test:inventory`.

### Kafka verification results

Verified on a local Apache Kafka 4.4.0 KRaft broker with real PostgreSQL and Redis. The event suite passed the following checks:

- Rolling back Product creation produced zero outbox rows. A simulated crash after broker acknowledgement left the published row pending for relay.
- Inventory consumed the first delivery, was killed with SIGKILL, and restarted in the same group. The repeated event retained its UUID, and Inventory preserved its stock and single database receipt.
- Success, failure and cancellation callbacks reached Inventory through Kafka. Concurrent callbacks produced one payment record. Replayed success messages with both the original and a different event ID consumed stock once.
- Expiration reached Checkout, and late payment moved the order to PAYMENT_REVIEW. Cart cleared the paid version, retained an edited version, and kept unpaid carts.
- A malformed message reached the dead-letter topic after four failed deliveries.
- All 36 commerce regression tests and six Inventory tests passed. The production storefront build succeeded. KafkaJS emitted a Node 26 timer warning during broker connection; the integration assertions completed.

### Razorpay verification results

The Checkout suite passed six tests, including concurrent provider-order creation, authenticated ownership, captured-payment verification, invalid callback and webhook signatures, repeated signed webhooks, and production rejection of test payments. The Kafka integration suite passed with a signed failed-payment webhook, reservation release, retained unpaid carts, and completion after Cart acknowledgement. The commerce regression suite, Inventory suite and storefront build passed. Provider API responses were mocked for verification; no live charge or Dashboard webhook delivery was exercised.

## Storefront and admin dashboard

The existing React storefront uses the API Gateway on port 8080. Product details and the cart read current available stock from Inventory. Admin catalogue editing supports signed Cloudinary uploads. The dashboard adds inventory adjustment, low-stock filtering and read-only monitoring of the latest 100 orders and reservations. Product list and detail reads use Redis with a transactionally updated catalogue version.

Chrome tests exercised registration, login, logout, search, product detail, quantity edits, checkout, completed receipts, history and cart clearance through the gateway. Admin tests exercised access denial for customers, product and category CRUD, upload, stock adjustment, low-stock warnings, and viewing stored reservation and order records. The cache test inspected real Redis values and verified that category rename and product retirement invalidate both listing and detail results. These tests use local PostgreSQL, Redis and Kafka. Cloudinary, the Razorpay widget and the Razorpay HTTP API use test doubles in the browser suite.


## P0 production-readiness fixes

Implemented on 2026-12-21 without replacing service data or rebuilding the architecture.

### Trusted proxy and HTTPS

- `backend/app.js` accepts an explicit `TRUSTED_PROXIES` allowlist, defaulting to no proxy trust. Compose trusts only the fixed gateway address (`GATEWAY_IP` on `COMMERCE_SUBNET`); application ports remain private.
- Both gateways replace forwarding headers. `compose.production.yaml` and `infra/nginx/gateway-tls.conf` add certificate-backed TLS 1.2/1.3, HTTP-to-HTTPS redirects and HSTS. Auth rejects a non-HTTPS origin when `REQUIRE_HTTPS=1` and uses its existing Secure cookie/CSRF protections.
- `infra/production.env.example` and README describe certificate permissions, renewal/reload, network changes and deployment commands. Real DNS, certificates, renewal scheduling and expiry alerts remain operator prerequisites. Local HTTP startup remains supported.

### Database backup and recovery

- `compose.backups.yaml` schedules PostgreSQL 18 physical snapshots using the replication credential. `infra/postgres/backup.sh` includes the recovery WAL, verifies the manifest before publishing a uniquely named snapshot, records last success and retries failures. Health becomes unhealthy for missing/stale successful backups.
- `infra/postgres/restore.sh` verifies both the source and copied snapshot, refuses an existing destination, and only prepares an offline restore. It never replaces a running primary or removes existing data.
- `integration/infra/postgres.sh` now creates and restores a disposable snapshot, checking representative Auth, Product, Checkout and Inventory records, all four migration histories, restored credentials and isolation. Corruption and destination-overwrite checks must fail safely.
- Deployment requires an encrypted off-host backup mount writable by UID 999, separate backup of application/secret volumes, retention and capacity monitoring. The one-hour default interval runs after each completed snapshot; RPO exposure includes backup duration. Continuous WAL archiving/PITR is **not** implemented. Kafka/Redis disaster recovery must be coordinated before resuming event consumers after a database rollback.

### Payment reconciliation

- Additive migration `202612220001_payment_reconciliation` adds persistent scheduling, retry attempts, lease and refund-reference fields to Checkout payments. It has been applied to the local test database and disposable infrastructure fixture. Existing production/development databases were not migrated as part of this verification; Compose applies it before upgraded service startup, and native setup commands are in README.
- Payment intent is persisted before contacting Razorpay. Provider order creation no longer holds an order transaction open across network calls. Uncertain creation is recoverable using the stable order receipt.
- Checkout starts a durable reconciliation worker. Workers claim due rows with database locks and expiring leases, recover missed captures/failures, validate provider identities and amounts, and use the existing idempotent payment transitions/outbox. Scheduling uses the PostgreSQL clock.
- Captured payments in PAYMENT_REVIEW receive a normal full refund using a stable Razorpay refund idempotency key. Lost responses retry that same operation. Pending refunds remain pending; only a processed provider refund marks an order REFUNDED. Paid/completed orders are excluded and repeated captures cannot reopen a refunded payment.
- Customer receipts and admin order monitoring expose refund references. Repeated failures produce structured alert flags; alert delivery is deployment-owned. Failed/partial/manual provider refunds and inconsistent records require operator investigation. Historical non-Razorpay payment modes remain unchanged.

### Verification for these fixes

- `TEST_NGINX=1 npm run test:all`: **42 tests passed**, including eight Checkout tests and six customer/admin browser tests through actual Nginx. The first run's payment browser test could not connect because the local Kafka broker was stopped; after starting it, the clean complete run passed.
- `npm run test:inventory`: **6 passed**; concurrent reservation behavior remains intact.
- `npm run test:events`: **1 passed**, including broker delivery, consumer restart, duplicates, expiration, compensation and dead-letter handling.
- `npm run test:proxy`: **1 passed**, verifying client separation and rejection of forwarding headers from untrusted peers.
- `npm run test:https`: passed with real Nginx and a temporary certificate: certificate validation, redirects, HSTS, spoofed-header replacement and reload.
- `npm run test:recovery`: passed against disposable PostgreSQL clusters, including representative data from all four databases and failed corruption/overwrite attempts.
- `npm run test:services`: all five service processes reached readiness independently and exited successfully on SIGTERM, including Checkout with its reconciliation worker.
- Production storefront build and Docker builds for Auth, Checkout, Gateway and Storefront passed. Combined base/production/backup Compose configuration validated successfully.
- Razorpay API calls/refunds use test doubles; no live charge, refund, public certificate issuance, off-host storage failover or production deployment was performed. The existing KafkaJS/Node timer warning remains visible during broker tests.

## P1 production readiness

The status file did not contain the original P1 list. This pass covered Kafka resilience and dead-letter recovery, Redis recovery, and service observability. The P0 deployment options and existing application flows remain available.

- `compose.kafka-ha.yaml` provisions an optional three-broker KRaft cluster. Commerce topics use three replicas and require two in-sync replicas for acknowledged writes. Topic setup verifies existing replication settings, and worker readiness checks leaders and in-sync replicas for its input and output topics.
- Transient consumer failures leave the source offset pending. Deterministically invalid events are sent to the dead-letter topic before their offsets advance. `infra/kafka/replay.mjs` previews a selected record and republishes it on explicit apply with its original key, event ID and bytes. Broker acknowledgement confirms publication. Consumer receipts still govern deduplication.
- `compose.backups.yaml` now schedules verified Redis RDB snapshots using a dedicated ACL credential. The isolated restore workflow imports into a new directory and verifies recovery before switching back to AOF. The Postgres backup and restore path continues to be available.
- `compose.monitoring.yaml` adds private Prometheus metrics and five alert rules. Structured HTTP logs include request and trace identifiers, and service-to-service calls propagate the trace context. Service draining reports unready and the shutdown window accommodates the existing outbox transaction timeout.

### P1 verification

- `TEST_NGINX=1 npm run test:all` passed **42 tests**, including customer checkout and admin browser workflows.
- `npm run test:events`, `npm run test:inventory`, and the P1 and proxy checks passed **11 tests** combined. The P1 checks covered a recoverable Redis delivery failure, readiness metrics and HTTP trace propagation.
- All five service processes passed independent startup, readiness and graceful shutdown checks.
- The isolated Docker Kafka cluster provisioned topics at replication factor three with minimum ISR two. With one broker stopped, the probe read both the previously acknowledged message and a message acknowledged during the outage.
- The broker replay drill verified no publish during preview, rejection of an inconsistent key, and delivery preserving the original key, bytes and event ID.
- The Redis drill recovered a cart and both payment receipts, refused an existing destination, and verified another restart with AOF enabled.
- Prometheus reported ready and `promtool` validated the configuration and all five rules. The combined Compose overlays passed configuration validation.

Kafka failover was exercised on one Docker host. Existing single-broker deployments still need a planned migration that preserves records and offsets. Off-host Redis storage, external alert delivery, a trace backend and production-scale load were outside this local verification. The README documents activation and recovery steps.

## P2 production readiness

The original P2 list was absent from this file. This pass addressed checkout contention, Kafka lag and outbox monitoring, and retention controls.

- Consumers sample committed offsets and log bounds under their existing Kafka credentials. Prometheus reports readable lag and offsets lost to truncation separately. Publishers report the age of the oldest due outbox row using the PostgreSQL clock. Five additional rules cover lag, truncated offsets, stalled outboxes, and stale samples.
- Topic provisioning accepts separate time and per-partition size limits for new commerce and dead-letter topics. The defaults retain all events. The job preserves existing topic configurations and does not prune PostgreSQL or Redis deduplication records.
- The Kafka integration suite now includes authenticated contention across Checkout and Inventory. Twelve customers sent 36 submissions for four units. Twelve unique orders and reservation events were persisted, exactly four orders held stock, and eight were rejected. All three requests per shopper returned the same order ID. The local run took 248 ms to return the submissions and 1.3 seconds for outcomes and Inventory offsets to settle.
- Two focused tests passed for offset precision, truncation, and retention validation. On a real Kafka broker, disposable topic settings verified separate event and dead-letter retention. A second setup pass preserved the original values. Prometheus `promtool` validated all ten rules.

- Verification passed 42 application regression tests (including the browser suite through Nginx), six standalone Inventory tests, the Kafka integration test, and two focused P2 tests. All five service processes reached readiness and drained independently.
- The updated local Docker Compose stack rebuilt and reached readiness using the existing data volumes. The storefront, product API and Auth login boundary responded through Nginx on port 8080. Prometheus on port 9090 collected readiness for all five services, lag for the three consumer groups, and outbox samples from all three publishers.

The contention scenario measures correctness under a single burst on this machine. Production throughput, external trace storage, and operator-managed credential rotation remain separate work.

## Docker deployment verification

The Docker Desktop socket was unavailable. The existing Colima verification engine worked with Compose 5.8.1. A temporary Docker CLI configuration selected Colima and the Homebrew Compose and Buildx plugins, bypassing the unavailable Docker Desktop credential helper.

- Validated the base Compose configuration, built Auth, Product, Cart, Inventory, Checkout, Gateway and Storefront images plus the migration and topic jobs, then started the isolated `flash-docker-audit` project with fresh named volumes. All eleven long running containers reached healthy status. The credentials, migration and topic jobs exited with code 0. Prisma applied migrations to all four service databases.
- The only published port in the verification project was the Nginx gateway on loopback port 18088. PostgreSQL primary and standby, Redis and Kafka used private networking and named data volumes. The smoke test confirmed product replication and persistence of a cancelled order across a Checkout restart.
- The Nginx storefront and API smoke checks passed for registration, login, customer denial on admin routes, product creation, Kafka-driven inventory initialization, stock adjustment, cart edits, checkout, and cancellation releasing the reservation. The smoke harness now also supports an explicitly enabled simulated payment and verified stock commit, cart clearance, and a completed receipt. Payment simulation ran only in the isolated Checkout container via its internal route, with no Razorpay calls.
- All five backend containers exited with code 0 on Compose stop. The isolated project was stopped and its volumes retained. The existing project was not restarted or reset.
- Logs showed the known KafkaJS timer warning, and one reconciliation retry after a test cancellation without provider credentials. Neither prevented the smoke checks from passing. This run covered the base development stack, with a temporary payment test override after base startup. The production TLS and Kafka HA overlays were outside this run.

## Independent database migrations

- Auth, Product and Checkout now have service Prisma schemas, baseline migrations and separate Prisma migration ledgers. Inventory retains its own schema, client and two existing migrations. The normal Compose migration job uses each service configuration. Cart still uses Redis. The shared commerce Prisma client remains in use with distinct runtime URLs and PostgreSQL grants. The root migration files remain unchanged as the legacy upgrade history.
- On existing Compose databases, the migration job finishes the legacy history, adopts the existing owned tables into the service ledger, removes redundant schemas and archives the old ledger as `public.flash_legacy_migrations`. Cleanup runs in a transaction and refuses unexpected records in redundant tables. The generated catalogue cache version is disposable. Runtime roles cannot access another service database or write the migration ledger.
- Native setup provisions three distinct commerce databases and separate integration databases. The Inventory cluster and its existing roles remain unchanged. `npm run db:migrate` copies the owned schemas, records and grants from an existing native shared database while writers are stopped, preserves the source, and updates the runtime connection files after migration. The existing local application databases were not migrated during verification.

### Verification

- `npm run test:recovery` passed on a fresh disposable PostgreSQL cluster. It checked service schema isolation, all twelve cross-service login denials, replication, standby write denial and restore. `VERIFY_LEGACY_MIGRATION=1 npm run test:recovery` passed with legacy migration histories and verified catalogue record preservation, schema cleanup and subsequent backup/restore.
- A disposable native cluster on port 15561 passed fresh setup, legacy schema and record copy, preservation of the original shared record, and a repeat migration.
- An isolated Colima Compose project validated, rebuilt and started. All eleven long running containers reached healthy status. Credentials, migration and Kafka topic setup exited with code 0. PostgreSQL catalogue inspection confirmed the service schemas and Inventory's public schema layout. The Nginx smoke test passed registration, login, authorization, product-to-inventory synchronization, cart, checkout reservation and cancellation, read replica replication and order persistence across Checkout restart. The smoke test used cancellation, with no live provider calls.

## Backup retention and storage management

PostgreSQL and Redis backup workers now support independent, opt-in snapshot counts through `POSTGRES_BACKUP_KEEP` and `REDIS_BACKUP_KEEP`. A value of zero disables pruning. Cleanup verifies each candidate, retains the newest valid snapshots, and runs after verified publication or on explicit `prune`. The `dry-run` command reports planned deletions without deleting snapshots. Unrelated files, incomplete stages and corrupt candidates are left in place for review. A storage lock serializes backup publication and pruning.

Both workers warn at 80% filesystem use and refuse to start a new backup at 95% by default. Thresholds are configurable. Failed attempts remain visible via logs and health checks, and a failed integrity check cannot advance the last-success marker. Compose requires the host backup directory to exist. The README documents off-host mount checks, sizing and quotas, monitoring, service-specific PostgreSQL recovery and Redis recovery. Filesystem thresholds are preflight checks and do not replace storage quotas.

- `npm run test:recovery` passed with disposable PostgreSQL primary, standby and restore instances. The test created four PostgreSQL snapshots, exercised disabled retention, dry run, manual and automatic pruning, preserved unrelated and incomplete files, rejected invalid staged data, and tested a capacity warning and refusal. The retained snapshot restored data and migration histories across all four databases.
- `sh integration/infra/redis-recovery.sh` passed equivalent retention, disk and integrity checks with four Redis snapshots. The retained snapshot recovered cart state and payment receipts, refused an existing restore destination, and survived restart with AOF enabled.
- `docker-compose -f compose.yaml -f compose.backups.yaml config -q` passed with a temporary backup path. The off-host storage provider and its alert delivery were not exercised. Existing backups, database records and volumes were left in place.

## Kafka TLS and broker recovery

- The staging Kafka overlay uses SASL/PLAIN over TLS for client, replication and controller connections. It uses per-broker PKCS#12 key stores, a private CA bundle, hostname verification and TLS-authenticated broker health checks. The production application overlay requires TLS for Kafka clients. Existing generated per-service credentials and topic ACLs remain in use. Auth does not connect to Kafka. Local Compose and the loopback development broker remain available.
- The three-node KRaft overlay keeps separate persistent broker storage, replication factor three and minimum ISR two for commerce topics, replicated internal offset storage and all-ISR producer acknowledgements. Unclean leader election is disabled. Controller names are fixed to the certificate DNS names. Outbox relay failures now back off with jitter. Shutdown interrupts the retry delay. Event envelopes, outbox transactions, consumer receipts, offsets and dead-letter formats remain compatible.
- The secure Compose deployment and combined production configuration validated. In disposable Colima, all 13 long running containers reached healthy status. The secure drill verified TLS/SASL for Product, Inventory, Checkout and Cart, rejection of invalid credentials, no credentials, untrusted CA and plaintext, and an ACL denial for a cross-topic write. It checked three replicas, stopped a partition leader, published while that broker was down, restarted it and recovered three in-sync replicas and caught-up Inventory offsets. It read events from before, during and after the outage, verified outbox delivery, replayed a valid envelope without applying it twice, and observed a malformed event on the dead-letter topic. The Nginx Compose smoke test also passed.
- The existing event integration suite passed (1/1) with separate disposable PostgreSQL and loopback Kafka instances, including consumer restart, payment and expiry, duplicate delivery and the checkout contention fixture. The focused P1/P2 suite passed (5/5). KafkaJS still emitted its known timer warning.
- The test exercised a single broker outage on one Colima host. Multi-host failover, an in-place migration of existing Kafka volumes, production PKI rotation and the public HTTPS overlay runtime were outside this verification. Existing application data and Kafka volumes were left in place. See the README for TLS provisioning, rotation and migration procedures.

## Distributed Auth rate limiting

- Auth registration and login now use shared Redis counters. Atomic Lua admission checks cap counters and set a fixed 15-minute TTL when each counter is created. Login permits 60 attempts per IP and 10 per account. Registration has separate limits of 20 and 5. Account keys use the same trim and lowercase normalization as Auth, IPv6 is grouped by /56, and IP/account identifiers are keyed hashes. Auth counts all admitted attempts. An exceeded budget returns HTTP 429 and a Retry-After header.
- Redis errors and timeouts fail closed for registration and login with HTTP 503. Auth readiness includes Redis. Existing session access, refresh and logout keep their prior dependencies. Security logs contain operation, scope and request ID without addresses, emails, passwords or tokens. Normal AOF restarts retain counters. Sudden Redis data loss can reset them.
- Compose provisions an Auth-only Redis identity scoped to the rate limit prefix and stores a shared HMAC key separately from the JWT signing key. Native development uses the local Redis socket by default. The README explains shared replica settings, Redis persistence, and the credentials and Redis reload steps for existing Compose volumes.
- The two-process Auth test passed concurrent account and IP enforcement, account case and whitespace normalization, IPv6 grouping, registration limits, fail-closed behavior, AOF restart, counter expiry and a subsequent valid login. The full Nginx-backed `test:all` passed 43 tests, including all seven Auth checks. The standalone Inventory regression passed 6/6.
- An isolated Colima stack upgraded its existing audit credential volumes, rebuilt Auth and reached healthy status. The Nginx smoke test passed registration, login, authorization and the checkout reservation and cancellation flow. The audit stack was stopped with its volumes retained.
- The Kafka event integration and trusted proxy regression also passed, 1/1 each. Verification used disposable databases, event topics and Redis instances.

## Centralized observability

- The optional monitoring stack adds the OpenTelemetry Collector, Tempo, Grafana, Alertmanager, private TCP dependency probes and a storage probe. The regular development stack keeps its existing logs and metric endpoints. Grafana and Prometheus bind to loopback, Grafana requires a provisioned password, and data volumes retain dashboard configuration state, metrics, traces and Alertmanager state across container restarts.
- The instrumented Nginx gateway starts W3C traces. All five services link HTTP spans and record Prisma and Redis operation names. Additive service migrations save trace context with Product, Checkout and Inventory outbox rows. Relays strip the internal metadata from the event envelope, carry it in Kafka headers and link producer and consumer spans to the originating transaction. Node spans omit request bodies, query arguments, keys and payment values. The Collector removes Nginx URL and peer attributes before exporting spans to storage. The gateway's local OTLP hop is private; structured application logs remain on container stdout.
- Prometheus retains the existing HTTP and Kafka counters and adds bounded Auth outcomes, database pool usage, Redis operation results, outbox pending counts, Inventory and Checkout event counters and payment transitions. Grafana provisions the Flash Commerce dashboard and Prometheus and Tempo data sources. The optional backup monitoring overlay reads the backup filesystem and health markers without writing to them. Alertmanager supports a private deployment-provided receiver configuration.
- The isolated Colima launch uncovered a gateway IP collision and an inherited readiness command missing from the Nginx OTEL image. The monitoring network now allocates dynamic addresses outside the static gateway range, and the instrumented gateway uses its bundled curl for readiness.
- Combined production Compose configuration validated. Prometheus rule tests passed with controlled Redis, Kafka, database pool, disk and backup failures. The disposable PostgreSQL migration and restore drill passed. The Nginx-backed application regression passed 43/43, and Inventory, Kafka and proxy checks passed 8/8 combined. Foundation and focused monitoring tests also passed.
- The live observability drill passed on Colima. It retrieved correlated gateway, service, database, Redis and Kafka spans from Tempo through Grafana, checked a synthetic query marker and credentials were absent from stored spans, and evaluated the provisioned dashboard against real metrics. It checked pool, Redis, lag, outbox, stock, checkout, payment and storage series, plus backup health from disposable markers. Stopping Redis fired the availability alert and delivered it to the local Alertmanager. Starting Redis cleared the alert. After restarting Collector, Tempo, Prometheus, Grafana and Alertmanager, the stored trace and dashboard data remained queryable. External notification delivery and monitoring across multiple hosts were outside this drill.

## Performance and resilience

- Added a finite 50/100/200 VU workload and seven controlled failure drills under `integration/performance`. The runner requires a local Docker socket, creates a fresh Compose project with independent test databases and private Kafka/Redis, verifies simulated Checkout mode, and retains volumes. It collects per-operation HTTP latencies and status counts, Redis ping latency, Prometheus pool/lag/outbox samples, Docker CPU and memory, and reservation/checkout results.
- The restart drill discovered that Redis 8.2.13 could reject transaction records during AOF replay when the Redis default ACL user was disabled. The application and backup image references now use Redis 8.6. The focused AOF regression passed on 8.6.10 and recovered the test cart and Auth counter with anonymous access still disabled. Existing Redis volumes were left untouched.
- The foundation tests passed 6/6. See the [performance report](integration/performance/REPORT.md) for stage measurements, recovery outcomes, and remaining limits.
- The final isolated Colima run measured 38.7, 94.1 and 13.2 requests/s at 50, 100 and 200 VUs. The 50- and 100-VU tiers passed with zero unexpected HTTP errors and all checkouts acknowledged. The 200-VU tier failed the acceptance gate with 14.61% unexpected HTTP errors, 27 acknowledgements and 32 persisted orders. Checkout logged 70 Prisma transaction errors. All measured tiers held at most 12 units and passed the duplicate deduction, cancellation, failed payment, expiry and late payment review checks for their persisted orders.
- All seven controlled recovery drills passed, including the commit-before-offset consumer crash and replay. Only simulated payments were used. No existing service databases, persistent volumes or Kafka data were deleted.

## Checkout performance investigation

- Reviewed Checkout order creation. Cart and Product HTTP calls complete before the database transaction. The interactive transaction atomically writes the idempotency row, order items, and reservation outbox event. A unique `(userId, idempotencyKey)` constraint protects retries. No payment-provider or Kafka call is inside this order transaction. Existing pool telemetry exposes active, idle, and waiting connections; PostgreSQL operations already have trace spans.
- Added transaction timing buckets for time before Prisma enters the interactive callback and callback execution time, transaction outcome counters, P2028 reason classification, and bounded error message/metadata-code logging. This captures Prisma's actual P2028 message in service logs without logging customer or payment data. The phases are an approximation: callback entry measures acquisition plus Prisma scheduling, and callback duration includes transaction work. Per-query durations remain available in traces.
- No pool or timeout increase and no query/index optimization has been made. The latest 200-VU run reached 5 active connections and 2 pool waiters, 349.6% aggregate CPU, and 70 P2028 errors. Without the new transaction phase data, these observations do not distinguish transaction acquisition from execution or establish lock contention. Changing transaction limits before collecting that evidence would not satisfy the investigation criteria.
- The baseline failed the 200-VU acceptance gate at 14.61% unexpected errors. The instrumented results follow.

### Instrumented Colima verification

- Rebuilt Checkout and compared the instrumentation file in each of three measured containers with the workspace copy. Checkout passed 8/8, the Kafka event suite passed 1/1, and Foundation passed 6/6. The third repetition required a fresh project after Cart failed its first startup health check.
- The preserved baseline at 200 VUs was 13.2 requests/s, 8.95 s p95, and 14.61% unexpected errors. The three measured repetitions returned 53.3, 23.4, and 131.9 requests/s. Unexpected errors were 4.56%, 9.30%, and 3.56%. All exceeded the 1% gate. See the performance report for all nine tier measurements and the original baseline.
- All 122 P2028 errors at 200 VUs were transaction-start timeouts. Checkout pool waiters peaked at 32, 51, and 95 while the five pool connections were active. One separate transaction expiration occurred at 100 VUs. No lock waiters appeared in the sampled PostgreSQL activity. Trace and CPU samples cannot establish a contribution from brief locks or CPU scheduling.
- All nine tiers passed inventory and same-key retry checks for persisted orders. Pool sizes, timeouts, business behavior, and existing data and volumes were preserved.

## Checkout connection pool optimization

- Checkout now keeps separate five-connection HTTP and three-connection background pools. On the previous single client, Kafka relay transactions held a shared connection while waiting for broker acknowledgement. Both new clients are reused and disconnected on shutdown. PostgreSQL reported a 100-connection limit. Connection and transaction timeouts were preserved.
- Checkout creates the order, its line items, and the reservation outbox event in one parameterized atomic PostgreSQL statement. The existing cart-version uniqueness constraint still arbitrates concurrent submissions. Same-key retries return the stored order and responses follow durable commits.
- Three complete 200-VU repetitions yielded 146.4, 47.1, and 65.6 requests/s. Unexpected errors were 0%, 3.63%, and 0%, with zero P2028 errors in all three. The 1% gate remains open because the second repetition returned 58 HTTP 503 responses during submission. The exact source of those 503s remains unresolved. A separate partial run recovered all 21 persisted but unacknowledged orders using the original idempotency key.
- The Checkout, Kafka event and foundation regressions passed 8/8, 1/1 and 6/6. All nine complete measured tiers passed stock, payment and replay checks. The full nine-tier measurements, connection samples, and measurement limits are in the [performance report](integration/performance/REPORT.md). Existing data and volumes were preserved.

## Intermittent HTTP diagnostics

- Nginx access logs now include upstream response codes and timings. Checkout and shared HTTP error handlers log sanitized causes. The isolated benchmark preserves request and trace correlations, query samples, container readiness and resource snapshots.
- Three fresh 50/100/200-VU repetitions produced 40 HTTP 500s and zero 503s. All 40 joined by request and trace ID to Checkout submission. Thirty-seven were confirmed database pool acquisition timeouts and three remain unclassified. The archived repetition's 81 HTTP 503s had no retained request-level evidence and did not recur.
- Repetition 1 exceeded the 1% budget at 100 VUs (1.25%) and recorded one background P2028 at 200 VUs. Repetition 3 exceeded the budget at 200 VUs (1.88%). Repetition 2 passed all tiers. At 200 VUs, gateway-versus-upstream timing differed by about 1 ms at p95, with latency visible in Checkout, Auth and Cart.
- Checkout passed 8/8, Kafka events passed 1/1 and foundation passed 6/6. All nine measured tiers passed stock, payment replay and order uniqueness checks. There were no persisted but unacknowledged orders in the three repetitions. Business behavior, connection limits and timeouts were preserved. See the [correlation and resource tables](integration/performance/REPORT.md) for remaining limits.

## Checkout pool and request admission investigation

- Added event-based telemetry for Checkout's five-connection foreground pool and three-connection background pool. The runner records connection, release, queue depth and acquisition timing by role. It samples role-tagged PostgreSQL activity and retains trace stages for authentication, cart retrieval, product validation, the idempotency lookup, and the atomic write through the enclosing response span.
- Three fresh 50/100/200-VU repetitions completed with zero unexpected HTTP errors in all nine tiers. Each persisted order was acknowledged. Inventory, payment replay, and order uniqueness checks passed. One background Prisma P2028 in repetition 2 at 200 VUs remains an acceptance failure. No matching pg acquisition timeout or connection creation failure was recorded.
- At 200 VUs, foreground event-based waiting peaks were 40, 43 and 92, and successful queued acquisition p95 upper bounds were 1,000, 1,000 and 2,000 ms. HTTP p95 across the three repetitions was 2.60, 9.39 and 2.79 seconds. PostgreSQL samples showed zero lock waiters and the statement statistics extension was absent. Sampled application traces show delays across Checkout SQL calls, authentication and cart retrieval.
- No new admission policy, connection limit or timeout change was applied. The series shows that large queues can drain successfully and does not establish a safe cap or resolve the background error. See the [performance report](integration/performance/REPORT.md) for measurements and the additional evidence needed. Existing data and persistent volumes were preserved.

- Foundation passed 6/6, Checkout passed 8/8, and the Kafka event suite passed 1/1. All three Compose fixtures were cleaned up with volumes retained.

## Lease-based outbox relay

- Product, Inventory, and Checkout now claim eligible aggregate heads in a single PostgreSQL statement with row locks and a 60-second database-clock lease. Kafka acknowledges the batch outside any relay database transaction. A second statement marks matching lease owners as published. The same event IDs, trace propagation, and consumer deduplication apply after a crash or partial acknowledgement. Publish failures reschedule with durable exponential backoff and jitter. An expired lease makes abandoned work eligible again.
- The previous relay held its connection and advisory lock from selection through Kafka acknowledgement and publication marking, with a 30-second Prisma transaction limit. The earlier Checkout background P2028 came from the separate instrumented transaction wrapper and cannot be assigned to the old relay. Other background transactions can still appear idle in transaction. The instrumented consumer now labels its transaction failures.
- All nine isolated workload tiers passed with 0% unexpected errors. At 200 VUs, the three p95s were 2.30, 3.01 and 3.36 seconds and each run acknowledged all 200 persisted orders. Checkout logged no P2028 errors and all tiers passed inventory, payment replay, and idempotency assertions. Pool sizes, timeouts and the historical baseline were preserved. See the [outbox phase comparison](integration/performance/REPORT.md) for pool, latency and lag samples.
- Apply the three additive migrations, drain and stop old publishers, then start the new publishers. Old and lease-aware publishers must not share the same outbox during rollout. Benchmark and native migration checks used disposable data. Existing volumes were retained.
- Foundation passed 6/6, Checkout passed 8/8, and the expanded Kafka event suite passed 1/1 after correcting a stale test reference. It verified competing publishers, dropped broker connections, both publisher crash windows, forced lease expiry, original-ID replay, duplicate suppression, dead letters and shutdown waiting for a post-acknowledgement mark. PostgreSQL confirmed no open publisher transaction during the paused send phase.

## Final outbox reliability and sustained load

- A 30-minute 11.963-second paced soak on isolated three-broker Colima ran 30 waves of 20 shoppers. It acknowledged all 600 persisted orders over 4,800 timed requests with 0% unexpected HTTP errors. Timed request p95 was 357.6 ms and full-window throughput was 2.65 requests/s. All 30 wave checks and the final check found the three outboxes drained. The largest sampled oldest-due age was 321 ms.
- Three fresh 200-VU repetitions each acknowledged all 200 persisted orders with 0% unexpected HTTP errors. Workload p95 was 5.08, 2.09 and 1.88 seconds. The first repetition measured 14 unpublished Inventory events immediately after traffic with a 341 ms oldest-due age, then zero after settlement. The 200-VU sampled backlog-age peak reached 1,101 ms. Final audits found no pending outbox records, active holds, stock discrepancies, payment mismatches or consumer lag.
- Complete startup-through-shutdown scans of all 96 disposable service containers counted 96,436 log lines and zero P2028 lines. The fixture audits included the background workers. Existing pools, timeouts and volumes were preserved.
- The real-Kafka regression delayed an acknowledged send result beyond the unmodified 60-second lease. The replacement publisher acquired a new token and the stale publisher marked zero rows. The observer received head, duplicate head, then tail on one partition. Inventory kept one original receipt and the expected stock quantity. SIGKILL recovery before publish and after acknowledgement, broker outage, and graceful shutdown checks passed. Foundation passed 6/6, Checkout passed 8/8 and Kafka events passed 1/1.
- Oldest-due age can reset when a retry updates its scheduled attempt, and sampled maxima can miss brief spikes. The paced soak and short 200-VU repetitions measure different load profiles. See the [final reliability results](integration/performance/REPORT.md) for the per-run ages, procedure, and acknowledgement-delay limits.

## Final Kafka wire acknowledgement audit

- Added a disposable Compose test runner and a fixture-only Kafka TCP frame gate. In the response-hold case A's actual Produce response reached the proxy after 43 ms and A completed at 60,240 ms. The broker observer saw A's head, B's duplicate head, and B's successor at partition 2 offsets 0–2. Inventory committed next offset 3.
- In the request-hold case Kafka generated the response for A after 60,536 ms and A completed at 60,541 ms. The broker observer saw B's head, B's successor, and A's late duplicate at partition 2 offsets 3–5. Inventory committed next offset 6.
- The database lease expired naturally in both cases. B obtained a different token and the successor remained blocked until B marked the head. A's stale update marked zero rows. Each aggregate ended with two receipts for its two distinct events, a single committed reservation, six of seven stock units remaining, and zero pending checkout or inventory outbox rows.
- Foundation passed 6/6, Checkout passed 8/8, both network cases passed, and the preserved real-Kafka event suite passed 1/1. The long Kafka deadline applies only to the gated fixture producer. No application service, message contract, pool, timeout, or migration was changed. Existing data and volumes were preserved. The [audit report](integration/performance/REPORT.md) records the exact offsets, reproducer, and design trade-offs.

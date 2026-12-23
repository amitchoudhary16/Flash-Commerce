# Flash Commerce

Flash Commerce is a React storefront and a five-service commerce backend. It covers catalogue and stock administration, customer carts, checkout, payment reconciliation, and order history.

Checkout has to keep orders, stock, payments, and carts consistent while several shoppers compete for the same inventory and services or payment providers can fail independently. Flash Commerce keeps each service's writes local, records durable events in the same transaction as business updates, and uses retries and compensating actions to finish the order across service boundaries.

[Architecture](ARCHITECTURE.md) · [Setup and operations](OPERATIONS.md) · [Performance evidence](integration/performance/REPORT.md) · [Interview guide](INTERVIEW_GUIDE.md) · [Migration history](MIGRATION_STATUS.md)

## Architecture

```mermaid
flowchart LR
  Browser["Browser"] --> Gateway["Nginx gateway"]
  Gateway --> UI["React storefront"]
  Gateway --> Auth
  Gateway --> Product
  Gateway --> Cart
  Gateway --> Inventory
  Gateway --> Checkout
  Auth --> AuthDB[("flash_auth")]
  Product --> ProductDB[("flash_product")]
  Inventory --> InventoryDB[("flash_inventory")]
  Checkout --> CheckoutDB[("flash_checkout")]
  Auth --> Redis[("Redis")]
  Product --> Redis
  Cart --> Redis
  Product --> Kafka["Kafka"]
  Inventory <--> Kafka
  Checkout <--> Kafka
  Cart <--> Kafka
  Checkout --> Razorpay
  Product --> Cloudinary
```

| Service | Responsibility | Owned data |
|---|---|---|
| Auth | Registration, sign-in, session refresh, identity and role checks | `flash_auth` users and refresh sessions. Redis holds rate-limit counters. |
| Product | Catalogue, categories, live price quotes, admin editing and Cloudinary uploads | `flash_product` catalogue, cache version and Product outbox. Redis caches catalogue responses. |
| Cart | Versioned cart edits and payment-triggered cart clearance | Redis cart keys and delivery receipts. |
| Inventory | Availability, admin stock adjustments, atomic holds, expiry and stock commit | `flash_inventory` stock, reservations, outbox and consumer receipts. |
| Checkout | Order snapshots, payment verification, reconciliation and receipts | `flash_checkout` orders, payments, outbox and consumer receipts. |

The four PostgreSQL databases share a primary instance in Compose. Each has its own Prisma migration history and runtime role. A physical standby supports selected catalogue reads. Services exchange data through HTTP or Kafka, with no cross-service table joins. See the [architecture guide](ARCHITECTURE.md#database-ownership) for the database and replica boundaries.

The stack uses Node.js 26, Express 5, React 19, Vite, Prisma with the Node `pg` adapter, PostgreSQL 18, Redis, Apache Kafka with KafkaJS, Docker Compose and Nginx. Observability uses OpenTelemetry, Prometheus, Grafana, Tempo and Alertmanager.

## Checkout and event flow

1. The browser reviews a cart over REST. Checkout verifies the session through Auth, reads Cart, and requests authoritative INR prices from Product. Checkout stores the order, its item prices, and `RESERVATION_REQUESTED` in one PostgreSQL statement. The customer and cart version form the idempotency key.
2. Inventory handles the reservation event by locking stock rows in a consistent order and validating all requested items within one transaction. A successful hold has a database-backed 15-minute expiry. A missing or insufficient item rejects the whole reservation.
3. After `STOCK_RESERVED`, Checkout offers Razorpay for the stored total. A verified capture emits `PAYMENT_SUCCESS`. Inventory commits an active hold and emits `STOCK_COMMITTED`. After `ORDER_PAID`, Cart compares the purchased version with the current cart, preserves later edits, and replies with `CART_PROCESSED`. Checkout then marks the order completed.
4. Failure or cancellation releases the hold and retains the cart. Expired holds stop counting against availability. A late capture that cannot commit stock enters payment review and can be reconciled and refunded by the worker.

Product, Inventory, and Checkout record outgoing Kafka events with the business change. A relay claims events with a 60-second database lease, publishes outside the database transaction, and marks rows only after broker acknowledgement while it still owns the claim. An expired lease allows recovery with the original event ID. Kafka can redeliver records, so PostgreSQL consumers write receipts with their state changes and Cart records its receipts atomically in Redis. See the [event contract and recovery sequence](ARCHITECTURE.md#checkout-saga).

## Run locally with Docker

Install Docker Engine, Buildx, and Docker Compose 2.24.4 or later for the [`!override` merge tag](https://docs.docker.com/reference/compose-file/merge/#replace-value). Check with `docker compose version`. From the repository root:

```sh
docker compose up --build
docker compose ps -a
```

Open [the storefront](http://localhost:8080). The first run creates service credentials, runs database migrations, and provisions Kafka topics. The gateway publishes to loopback by default. The credentials, migration and topic jobs should exit successfully. `docker compose down` stops containers while retaining named volumes.

A fresh catalogue starts empty. Register an account, then follow the [local admin bootstrap](OPERATIONS.md#start-with-docker-compose) to add a category, a product and stock. Provider-backed payments and image uploads need separately supplied credentials. For native setup, use the [development runbook](OPERATIONS.md#native-development).

| Configuration | Where to find it |
|---|---|
| Local ports, browser origin, native settings | [Environment example](.env.example) and [configuration guide](OPERATIONS.md#configuration-and-secrets) |
| Remote HTTPS origin, certificates, Kafka trust and backup mount | [Deployment environment example](infra/production.env.example) |
| Razorpay and Cloudinary | [Checkout provider example](infra/providers/checkout/credentials.env.example) and [Product provider example](infra/providers/product/credentials.env.example) |
| Health, traces, dashboards and alerts | [Monitoring runbook](OPERATIONS.md#centralized-observability) |

For an ARM64 single-host portfolio demo without a domain, follow the [free VPS deployment guide](FREE_VPS_DEPLOYMENT.md).

## Security and operations

- Signed access tokens, rotating refresh sessions, server-side authorization, origin and CSRF checks, and Redis-backed Auth limits. Login and registration fail closed when the shared rate limit store is unavailable.
- Separate database roles, service-scoped Redis ACLs and Kafka topic permissions. Compose generates credentials into restricted volumes. The secure overlays add SASL over TLS for Kafka and HTTPS for the public gateway. [Secure deployment and Kafka credentials](OPERATIONS.md#secure-deployment-and-recovery)
- Structured logs, request IDs, service readiness, pool and outbox metrics, and HTTP/Kafka trace context. The optional monitoring stack provisions dashboards and alerts. [Monitoring runbook](OPERATIONS.md#centralized-observability)
- Verified PostgreSQL and Redis snapshots, opt-in retention, and isolated restore drills. Apply migrations and stop old publishers before enabling the lease-aware implementation against existing outboxes. [Backups and restore drills](OPERATIONS.md#backups-and-restore-drills) · [Migration and publisher upgrade](OPERATIONS.md#database-migration-ownership)

## Tests and measured results

Run native suites after [setting up the test databases and broker](OPERATIONS.md#tests). The Compose outbox audit creates its own fixtures and uses simulated payments where required.

```sh
npm test
npm run test:all
npm run test:inventory
npm run test:events
integration/outbox-audit.sh
PERF_LOAD_ONLY=1 integration/performance/run.sh
PERF_SOAK=1 integration/performance/run.sh
```

| Verified scenario | Observed result |
|---|---|
| Three 200-VU bursts after 50- and 100-VU warm-ups | 0% unexpected HTTP errors in each run, 600/600 orders persisted and acknowledged. Workload p95 was 5.08 s, 2.09 s and 1.88 s. |
| Paced 30-minute soak | 30 waves of 20 shoppers, 4,800 timed requests, 0 unexpected HTTP errors, 600/600 orders acknowledged. |
| Complete soak and burst log audit | Zero P2028 lines across 96,436 lines from 96 disposable containers. Final outboxes were empty, with no unsettled orders, active holds or stock/payment mismatches. |
| Fault injection and real Kafka wire delays | Earlier recovery drills exercised dependency failures and consumer restart. Both late acknowledgement cases passed, including a duplicate head appearing after its successor. |
| Latest regression audit | Foundation 6/6, Checkout 8/8, real-Kafka event suite 1/1. |

All throughput and latency figures describe the isolated Colima fixtures. The [performance report](integration/performance/REPORT.md) preserves earlier failed thresholds, fault-injection evidence, exact Kafka offsets, and commands. The [HTTP reference](OPERATIONS.md#http-interfaces) lists the routes served through the gateway.

## Known limitations

- Dedicated-host capacity, continuous 200-VU throughput, production SLAs and multi-host failover remain unverified. The three-broker setup on one host was checked for broker outages within that host.
- The development broker and Redis have single-instance failure domains. The PostgreSQL standby serves reads and requires an operator-managed recovery or cutover.
- Live Razorpay charges, external webhook delivery, live image uploads, public certificate renewal, and external alert delivery depend on deployment credentials and staging verification.
- Kafka delivery is at least once. Retain consumer receipts across recoveries and coordinate publisher upgrades. Broker offsets, Redis state and database backups require reconciliation after a restore.

## License and attribution

Original Flash Commerce source code and documentation are available under the [MIT license](LICENSE). Amit Kumar licenses the seven original storefront illustrations under [CC BY 4.0](MEDIA-LICENSE.md). See [image attribution](ATTRIBUTION.md) for their provenance and use. Browser-bundled dependencies retain their own licenses. Their complete notices are in [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt) and linked from the production storefront. See the [distribution runbook](OPERATIONS.md#distribution-licenses) before publishing container images.

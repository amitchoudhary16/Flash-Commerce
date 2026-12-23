# Flash Commerce

Flash Commerce is a React storefront backed by five Node.js services. Shoppers can browse products, manage a cart, pay for an order and view receipts, while administrators manage the catalogue and stock.

[Architecture](ARCHITECTURE.md) · [Operations](OPERATIONS.md) · [Configuration](ENVIRONMENT_VARIABLES_GUIDE.md) · [Performance report](integration/performance/REPORT.md)

## Screenshots

Screenshot locations for future captures include the category page, checkout and the admin inventory view.

## Features

- **Customers** can register, search the catalogue, check availability, edit their cart and view orders and receipts.
- **Administrators** can manage products and categories, upload images, adjust stock and inspect low-stock items, reservations and orders.
- **Backend** services use authoritative price quotes, atomic stock holds, idempotent checkout and durable Kafka delivery. Checkout reconciles payment outcomes that arrive late or are missed.
- **Infrastructure** includes Docker Compose, an Nginx gateway, PostgreSQL and Redis backups, and an optional monitoring stack.

## Technology stack

| Layer | Tools |
|---|---|
| Storefront | React 19 and Vite |
| APIs and data | Node.js 26, Express 5, Prisma with the Node `pg` adapter, PostgreSQL 18 and Redis |
| Events and providers | Apache Kafka with KafkaJS, Razorpay for payments, Cloudinary for image uploads |
| Deployment and monitoring | Docker Compose, Nginx, OpenTelemetry, Prometheus, Grafana, Tempo and Alertmanager |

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

Auth, Product, Inventory and Checkout own separate PostgreSQL databases and migration histories on the Compose primary. Cart owns its Redis keys. Auth and Product use separate Redis data for rate limits and catalogue caching. See [database ownership](ARCHITECTURE.md#database-ownership).

## Repository structure

| Path | Contents |
| --- | --- |
| `backend/` | Five services, shared HTTP and Kafka code, service-owned Prisma migrations |
| `storefront/` | React customer and admin views, demo images, browser dependency notices |
| `infra/` | Nginx, database setup, backups, Kafka administration, and monitoring |
| `integration/` | Service and browser tests, recovery drills, and benchmark evidence |
| `scripts/` | Native setup, fixture provisioning, and development launchers |

See the [API and service overview](OPERATIONS.md#http-interfaces) for public routes and service boundaries.

## Checkout and event flow

1. Checkout validates the customer's cart version and fetches current prices from Product.
2. Checkout commits the order snapshot and reservation event together. Inventory holds all the items or rejects the request.
3. Checkout verifies the payment against the stored order. Inventory commits the hold after confirmed payment, or releases it on failure or cancellation.
4. Cart processes the purchased version without deleting newer edits. Checkout records completion after Cart acknowledges processing.

See the [checkout saga](ARCHITECTURE.md#checkout-saga) for the event contracts and late-payment handling.

## Getting started

### Docker Compose

Install Docker Engine, Buildx, and Docker Compose 2.24.4 or later for the [`!override` merge tag](https://docs.docker.com/reference/compose-file/merge/#replace-value). Check with `docker compose version`. From the repository root:

```sh
docker compose up --build
docker compose ps -a
```

Open [the storefront](http://localhost:8080). The first run creates service credentials, runs database migrations, and provisions Kafka topics. The gateway publishes to loopback by default. The credentials, migration and topic jobs should exit successfully. `docker compose down` stops containers while retaining named volumes.

A fresh catalogue starts empty. Register an account, then follow the [local admin bootstrap](OPERATIONS.md#admin-account-setup) to add a category, a product and stock.

### Native development

Use Node.js 26 and install PostgreSQL 18, Redis and Kafka tools as described in the runbook. From a fresh checkout run:

```sh
npm ci
npm run db:generate
npm run db:setup
npm run db:migrate
npm run inventory:setup
npm run kafka:start
```

With Kafka running, run `npm run kafka:topics` and `npm run dev` in a second terminal. Open [the Vite storefront](http://127.0.0.1:5173).

## Configuration

Setup generates the internal credentials. Razorpay payment and Cloudinary upload require operator-supplied credentials. See the [environment variable guide](ENVIRONMENT_VARIABLES_GUIDE.md) and [provider setup](OPERATIONS.md#razorpay-test-mode).

| Configuration | Where to find it |
|---|---|
| Local ports, browser origin, native settings | [Environment example](.env.example) and [configuration guide](OPERATIONS.md#configuration-and-secrets) |
| Remote HTTPS origin, certificates, Kafka trust and backup mount | [Deployment environment example](infra/production.env.example) |
| Razorpay and Cloudinary | [Checkout provider example](infra/providers/checkout/credentials.env.example) and [Product provider example](infra/providers/product/credentials.env.example) |
| Health, traces, dashboards and alerts | [Monitoring runbook](OPERATIONS.md#centralized-observability) |

For an ARM64 single-host portfolio demo without a domain, follow the [free VPS deployment guide](FREE_VPS_DEPLOYMENT.md).

## Security and operations

Auth uses signed access tokens, rotating refresh sessions, CSRF and origin checks, and Redis-backed rate limits. The secure overlays add HTTPS and Kafka SASL over TLS. See the [deployment and recovery runbook](OPERATIONS.md#secure-deployment-and-recovery) for backups, credentials and monitoring.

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

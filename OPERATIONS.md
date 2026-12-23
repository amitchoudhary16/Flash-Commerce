# Flash Commerce operations guide

Run the commands in this guide from the repository root. See the [project overview](README.md) and [architecture](ARCHITECTURE.md) for service boundaries and event contracts.

## Requirements

Install Docker Engine, Buildx, and Docker Compose 2.24.4 or later for the [`!override` merge tag](https://docs.docker.com/reference/compose-file/merge/#replace-value). Native prerequisites are listed under [native development](#native-development).

## Start with Docker Compose

From the repository root, build and start the default project. This can recreate containers and run pending migrations against the selected project's data. For an existing installation, follow the [migration procedure](#database-migration-ownership) first.

```sh
docker compose up --build
```

## First startup

Open [the storefront](http://localhost:8080). Use that hostname for login and checkout because Auth checks the browser origin. Initial startup downloads images, generates private credentials, creates databases, deploys migrations, initializes Kafka topics and copies the primary to the standby. Use `docker compose ps -a` to check progress. The credentials, migration and topic initialization jobs should exit with status 0. A running gateway can serve the storefront while individual APIs start.

The default project uses named volumes. `docker compose down` stops the deployment and retains those volumes. Compose does not import the native development databases. The storefront starts with an empty catalogue on a new installation.

## Admin account setup

Register an account in the storefront. To make a specific account an administrator, open `docker compose exec postgres psql -U postgres -d flash_auth`, then run:

```sql
\prompt 'Registered email: ' account_email
UPDATE auth.users SET role = 'ADMIN' WHERE email = lower(:'account_email') RETURNING id;
```

Reload your account and open **Manage**. Create a category and product, then set its on-hand stock in **Inventory**. New products start at zero. Customer payment and admin image upload require the external provider credentials described below.

## Deployment topology

The default project publishes Nginx on loopback. The five APIs, PostgreSQL, Redis and Kafka are on the internal Compose network. See the [system diagram](ARCHITECTURE.md#boundaries-and-request-routing) and [checkout sequence](ARCHITECTURE.md#checkout-saga).

## HTTP interfaces

Browser routes share the Nginx origin. Requests to service-only `/internal/` endpoints stay on the private network.

| Owner | Gateway endpoints | Purpose |
| --- | --- | --- |
| Auth | `/api/v1/auth/{register,login,logout,refresh,me}`, `/api/v1/admin/me` | Sessions, signed identity and administrator checks |
| Product | `/api/v1/products`, `/api/v1/products/:id`, `/api/v1/products/by-id`, `/api/v1/categories` | Search, browse, detail and categories |
| Product admin | `/api/v1/admin/products`, `/api/v1/admin/categories`, `/api/v1/admin/images` | Catalogue management, retirement and image upload |
| Inventory | `/api/v1/inventory/:id`, `/api/v1/inventory/by-id`, `/api/v1/admin/inventory`, `/api/v1/admin/inventory/{low-stock,reservations}` | Availability, stock adjustment and monitoring |
| Cart | `/api/v1/cart`, `/api/v1/cart/items`, `/api/v1/cart/items/:id` | Customer cart, quantities and removal |
| Checkout | `/api/v1/checkout`, `/api/v1/orders`, `/api/v1/orders/:id`, `/api/v1/admin/orders` | Review, place, list and inspect orders |
| Payments | `/api/v1/orders/:id/payment`, `/api/v1/orders/:id/payment/{verify,cancel}`, `/webhooks/razorpay` | Provider order, signature verification, cancellation and raw signed webhooks |

All five API containers expose `GET /health/live` and `GET /health/ready` internally. Readiness checks the service's store. Event workers also check their Kafka topic. Public Nginx liveness checks the listener and gateway readiness checks the static upstream. Inspect individual API health with `docker compose ps`. Nginx assigns a request ID and passes it through HTTP calls. Request logs are JSON with request ID, status and duration. Kafka logs use event and aggregate IDs for delivery tracing. SIGTERM drains HTTP and Kafka operations and closes database/Redis clients within the container stop deadline.

## Configuration and secrets

| Setting | Scope and default |
| --- | --- |
| `PUBLIC_ORIGIN`, `GATEWAY_PORT` | Compose defaults to `http://localhost:8080` and loopback port `8080`. Set both consistently when changing the port. |
| `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` | Copy `infra/providers/product/credentials.env.example` to `credentials.env` in that directory. |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` | Copy `infra/providers/checkout/credentials.env.example` to `credentials.env` in that directory. Use separate API and webhook secrets. |
| `DATABASE_URL`, `PRODUCT_DATABASE_URL`, `CHECKOUT_DATABASE_URL`, `INVENTORY_DATABASE_URL`, `PRODUCT_READ_URL` | Per-service PostgreSQL connections generated by Compose. |
| `REDIS_URL` | Generated independently for Cart and Product. Auth uses its own `AUTH_REDIS_URL` and rate-limit ACL. ACLs restrict commands and key prefixes. |
| `KAFKA_BROKERS`, `KAFKA_USER`, `KAFKA_PASSWORD` | Private authenticated broker. ACLs grant service-specific topic and consumer group access. |
| `AUTH_SIGNING_KEY_FILE`, `PRODUCT_SERVICE_TOKEN`, `INVENTORY_SERVICE_TOKEN` | Generated on first boot. Each API mounts only its own credential directory. |
| `AUTH_URL`, `CART_URL`, `PRODUCT_URL`, `BIND_HOST` | Compose uses service DNS and container interfaces. Native development defaults to loopback. |

Provider files are ignored by Git and excluded from image build contexts. Make them readable by the corresponding application container (UID 1000) and restrict other access. Recreate the affected service after changing credentials. Configure Razorpay automatic capture and register the external HTTPS webhook for `payment.captured` and `payment.failed`. Production does not expose a simulated payment endpoint.

Generated secrets persist in private, service-specific volumes mounted read-only at runtime. The bootstrap master volume, database administrator credential and replication credential are restricted to the containers that need them. Back up credentials alongside data. Rotate database roles, broker identities, Redis ACLs and their client credentials together.

This Compose topology targets a trusted single host. Only Nginx publishes a loopback port. Use a TLS ingress and set an HTTPS `PUBLIC_ORIGIN` for external use. The local Kafka broker uses SASL/PLAIN on the private Docker network. Staging and production use the TLS overlay below. The single Kafka broker and single Redis instance have no failover. The asynchronous standby is for reads and does not implement automatic promotion. Disaster recovery still requires independent backups and restore tests.

## Health checks and logs

```sh
docker compose config -q
docker compose ps -a
curl -fsS http://localhost:8080/health/live
curl -fsS http://localhost:8080/health/ready
docker compose logs --tail=100 gateway checkout inventory
```

These commands inspect the default local deployment without changing it. For a different gateway port or scheme, use its configured origin.

On a disposable Compose project, `node integration/infra/compose-smoke.mjs` creates a unique test account and catalogue entry, grants admin to that account, places and cancels an order, restarts Checkout, checks its persisted receipt and queries the physical standby. It leaves its test data in that project. The script uses your selected Docker context, Compose project and `PUBLIC_ORIGIN`.

## Native development

Install Node.js 26, PostgreSQL 18, Redis and Apache Kafka with their command-line tools. From a fresh checkout:

```sh
npm ci
npm run db:generate
npm run db:setup
npm run db:migrate
npm run inventory:setup
npm run kafka:start
```

With the broker running, use a second terminal to run `npm run kafka:topics` and `npm run dev`. For existing native data, follow the [database migration procedure](#database-migration-ownership).

Open [the storefront](http://127.0.0.1:5173). Database setup creates a private local PostgreSQL instance, service credentials and a signing key. Run setup once. On later runs, use `npm run db:start` if PostgreSQL is stopped, then `npm run dev` to start Redis, the storefront and all five APIs. For existing installations missing `.env.checkout`, run `node scripts/init-checkout-env.js` once.

Run `npm run db:seed` to add four sample products to an empty local catalogue. Under **Manage**, admins can edit products and categories, upload images, adjust stock, filter low-stock products, and monitor the latest 100 reservations and orders. New products start with zero stock. Set an on-hand quantity to enable purchase. Customers can review their cart, place an order and reopen it under **My account**. The order page offers Razorpay after Inventory confirms the reservation.

The storefront sends first-party API calls through the gateway on port 8080. Vite proxies `/api/` there in development. When serving the production build, route `/api/` and `/webhooks/razorpay` to the same gateway. Service-to-service calls and Kafka remain internal.

### Cloudinary configuration

Set `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY` and `CLOUDINARY_API_SECRET` in `.env.product` for native development or `infra/providers/product/credentials.env` for Compose. Restart Product after changing its credentials. The protected endpoint accepts JPEG, PNG and WebP files up to 5 MB. Verify by uploading an image from an admin session against a test account. See the [provider template](infra/providers/product/credentials.env.example).

Product caches listings and detail responses in Redis for two minutes. Product and category writes change a PostgreSQL cache version in the same transaction. Old keys become unreachable on commit, including after a Redis outage. Product reads fall back to PostgreSQL when Redis is unavailable. Set `CATALOGUE_REDIS_SOCKET` to override the local Redis socket.

## Authentication rate limits

Auth shares fixed 15-minute windows in Redis. Login allows 60 attempts per IP and 10 per account. Registration has a separate budget of 20 per IP and 5 per account. IPv6 addresses share a /56 budget. Accounts use the same case and whitespace normalization as sign-in. A request above either limit receives HTTP 429 with `Retry-After`.

Auth fails closed for registration and login when its rate limit store is unavailable. It returns HTTP 503 with `Retry-After` and reports unready. Existing session validation, refresh and logout remain available when their own dependencies are healthy. Security logs contain the operation, limit scope and request ID. They omit account identifiers, addresses and credentials.

Compose provisions a dedicated Auth Redis ACL and counter key. When upgrading existing Compose volumes, rerun the credentials job, then recreate Redis and Auth in a maintenance window while retaining their volumes. Redis must reload the new ACL from disk. All Auth replicas must share the same Redis endpoint and HMAC key. Preserve that key across Auth replicas and signing key rotations. Native development uses the local Redis socket started by `npm run redis:start`, and derives a counter key from the shared local signing key. For separately managed staging or production Redis, set `AUTH_REDIS_URL` and `AUTH_RATE_LIMIT_KEY_FILE` as private configuration. Use trusted proxy settings for the real ingress peer.

Counters expire after their window and do not grow after reaching their limit. Reserve memory headroom and use a no-eviction policy for the rate limit store so memory pressure raises an error instead of silently dropping protections. Redis AOF retains counters across normal restarts. Abrupt storage loss can discard counters, so provision persistence and monitor `auth_rate_limit_unavailable` events and Redis health.

## Database migration ownership

Auth, Product, Checkout and Inventory each use the Prisma configuration and migrations under their directory in `backend/`. Compose provisions `flash_auth`, `flash_product`, `flash_checkout` and `flash_inventory`. Native development uses the same database boundaries, with Inventory on its existing separate PostgreSQL cluster. Cart continues to own its Redis keys. The root Prisma configuration and original SQL history remain available for legacy upgrades. The existing shared commerce client is still used at runtime with separate service connection URLs and permissions.

Back up existing PostgreSQL data before upgrading and stop the application writers for the duration of the migration.

- **Compose:** Run the repository's migration job against the existing volumes before starting the rebuilt services. It finishes any pending legacy migrations, adopts the owned tables into each service's new ledger and archives the original ledger as `public.flash_legacy_migrations`. Cleanup is transactional and runtime roles cannot modify the ledger. Cleanup refuses redundant schemas containing records other than the generated Product cache version. If that check fails, investigate and export the unexpected records before proceeding.
- **Native:** Start the local database and run `npm run db:migrate`. On a legacy installation the script copies each owned schema with its data and grants, keeps the original shared database for rollback, and changes the native connection URLs once migrations succeed. It also prepares separate Auth, Product and Checkout integration databases. Keep the native application stopped throughout the copy to prevent writes from being missed. Follow the separate Inventory setup instructions for Inventory development and test databases.

From the repository root, with the selected Compose project and existing database dependency services available, run `docker compose run --rm --no-deps migrate` after backing up and stopping writers. This job applies migrations to the selected project's databases. Inspect its exit status before starting rebuilt services. Follow the [publisher upgrade sequence](#kafka-for-staging-and-production) when upgrading existing outboxes. For a disposable legacy migration drill, run `VERIFY_LEGACY_MIGRATION=1 npm run test:recovery`.

## Tests

Follow [native development](#native-development) to provision the isolated PostgreSQL databases and start Kafka. Use Google Chrome for the storefront suite. The tests start disposable Redis instances where needed.

| Command | Coverage |
| --- | --- |
| `npm test` | Foundation and unit tests |
| `npm run test:all` | Auth, Product, Cart, Checkout, database permissions, and storefront |
| `npm run test:inventory` | Reservation, expiry, and stock behavior |
| `npm run test:events` | Real Kafka producer, consumer, and outbox recovery workflows |
| `npm run test:services` | Independent service startup and draining |
| `npm run test:proxy` and `npm run test:https` | Trusted forwarding, certificate validation, redirect, HSTS, and Nginx reload |
| `npm run test:recovery` | Disposable PostgreSQL primary, standby, and physical restore |
| `npm run build` | Production storefront build |

Set `TEST_NGINX=1` when running `npm run test:all` to exercise the Nginx gateway rules in Chrome. This requires a local Nginx executable. Use `npm run test:checkout` to run Checkout alone. Browser and Kafka integration suites use provider doubles for Razorpay and Cloudinary when exercising those boundaries.

## Verified deployment

In the historical deployment smoke run, the Compose project was built and started in an isolated Colima VM. All 11 long-running containers reported healthy, and the credentials, migration and Kafka topic setup jobs exited successfully. The deployment smoke test registered a customer, checked admin authorization, synchronized a new product with Inventory, reserved and released stock, restarted Checkout, retrieved the persisted order, and checked the product on the physical standby. Chrome also exercised the deployed static storefront through Nginx, from catalogue search to product availability and sign-in.

An earlier host integration run passed 47 tests with PostgreSQL, Redis, Kafka and Nginx. This included the full customer and admin browser workflows, signed test payment callbacks and webhooks, duplicate delivery, reservation expiry and process restart. All five service entry points separately reached readiness and drained on SIGTERM. The disposable PostgreSQL test verified replication, cross-database denial, standby write rejection and primary fallback during paused replay. Live merchant transactions and Cloudinary uploads were outside this verification.

## Secure deployment and recovery

The default Compose deployment remains local HTTP. For public deployment copy `infra/production.env.example` to `.env.production`, replace the example origin and paths, and start Compose with the overlays below.

```sh
docker compose --env-file .env.production -f compose.yaml -f compose.kafka-ha.yaml -f compose.kafka-tls.yaml -f compose.production.yaml -f compose.backups.yaml up --build -d
```

The production overlay publishes ports 80/443, redirects HTTP to HTTPS, enables TLS 1.2/1.3 and HSTS, and requires an HTTPS Auth origin so authentication cookies are Secure. Provide a publicly trusted `fullchain.pem` and `privkey.pem` in `TLS_DIRECTORY` before startup. The key must be readable by the unprivileged Nginx UID 101; restrict directory/key access with ownership/group permissions, not world-readable keys. Mount the directory, not individual certificate files, so renewal replacements remain visible. Use your certificate manager's automated renewal with this successful-renewal deploy hook (from this repository, with the same environment file):

```sh
docker compose --env-file .env.production -f compose.yaml -f compose.production.yaml exec -T gateway nginx -t &&
docker compose --env-file .env.production -f compose.yaml -f compose.production.yaml exec -T gateway nginx -s reload
```

DNS, certificate issuance/renewal scheduling and expiry alerts must be provisioned by the operator; the repository does not possess a domain or ACME account. Do not enable HSTS on a hostname until its certificate renewal works. The configuration assumes Nginx is the public edge. An additional load balancer requires its own explicit trusted-peer configuration.

Express trusts only `GATEWAY_IP`, the gateway's fixed address on the Compose network. Nginx replaces incoming `X-Forwarded-For` and `X-Forwarded-Proto`. Other peers cannot select an arbitrary rate-limit IP. If `COMMERCE_SUBNET` conflicts with an existing network, change it and `GATEWAY_IP` together before deployment. An existing Compose network must be recreated in a maintenance window when its subnet changes; do not remove named volumes. Native services default to trusting no proxy; explicitly configure `TRUSTED_PROXIES` for your native reverse proxy's peer address. Do not publish application-service ports or use `trust proxy=true`.

### Backups and restore drills

The backup overlay takes PostgreSQL 18 physical snapshots and Redis RDB snapshots. PostgreSQL snapshots include all four databases, roles, migration histories and the WAL required to recover the snapshot. Each worker verifies the staged snapshot with `pg_verifybackup` or `redis-check-rdb` before publishing it and recording success.

Mount an encrypted off-host filesystem at `BACKUP_DIRECTORY` on the Docker engine host. Provision it for the database container users (UID 999 with the supplied images). Check that the expected remote filesystem is actually mounted before starting the backup services, including after a host reboot. Compose refuses to create a missing source directory. A directory that still exists after an unmount requires a separate host mount check. Give the destination enough space for the retained backups plus one new snapshot, and use a dedicated filesystem or storage quota. Save independently protected recovery copies and back up application secrets separately. PostgreSQL snapshots include role password hashes but do not contain signing keys, provider credentials, Kafka or Redis credentials, or the original application passwords.

| Setting | Default | Effect |
|---|---:|---|
| `POSTGRES_BACKUP_KEEP` | 0 | Set to a positive number to retain that many verified PostgreSQL snapshots. |
| `REDIS_BACKUP_KEEP` | 0 | Set to a positive number to retain that many verified Redis snapshots. |
| `BACKUP_WARN_PERCENT` | 80 | Emit a capacity warning at or above this filesystem utilization. |
| `BACKUP_STOP_PERCENT` | 95 | Refuse to start a new snapshot at or above this utilization and report unhealthy. |

A retention value of zero disables pruning. Select counts explicitly, such as 7 PostgreSQL and 14 Redis snapshots, based on your recovery needs and storage budget. Cleanup runs after a successful backup and can also be requested on demand. It verifies candidate snapshots and preserves the newest valid copies. Unrelated files, malformed names, interrupted staging paths and corrupt snapshots are left for investigation. This means these files can still consume space. The capacity check is a preflight threshold. Use storage monitoring and a quota for a hard bound, and allow headroom for snapshots already in progress.

Preview before enabling a policy on an existing archive. For example, with your backup mount configured:

```sh
docker compose --env-file .env.production -f compose.yaml -f compose.backups.yaml run --rm --no-deps -e POSTGRES_BACKUP_KEEP=7 backup dry-run
docker compose --env-file .env.production -f compose.yaml -f compose.backups.yaml run --rm --no-deps -e REDIS_BACKUP_KEEP=14 redis-backup dry-run
```

To apply manually, use the same command with `prune` after reviewing the preview. Run it between backups. A directory lock protects concurrent runs against the same destination. After an abrupt kill, verify that no backup or cleanup is running before removing a stale `.backup-lock` directory. Investigate leftover `.partial-*` separately. Keep archived copies outside these working directories and pause cleanup if a restore needs an older snapshot.

Monitor container health externally and alert on `backup_capacity_warning`, `backup_capacity_unknown`, `backup_failed`, `backup_integrity_failed`, `backup_lock_unavailable` and `backup_incomplete_found`. Health fails after a failed attempt, when the last verified success is missing or at least twice the configured interval old, or when disk use reaches the stop threshold. Inspect health-check output as well as worker logs. Pruning verifies candidates by reading them, so large archives may need a longer backup window.

The default interval is 3600 seconds **after each backup completes**. Recovery-point exposure is that interval plus backup duration; this is snapshot recovery, not continuous WAL archiving or arbitrary point-in-time recovery. A tighter RPO requires a shorter interval or a separately configured WAL archive/PITR solution. The replica is still not a backup. Kafka and Redis volumes have separate recovery requirements; do not resume event consumers after a disaster until their offsets, inbox/outbox records and cart state have been reconciled with the database snapshot.

Run a one-off snapshot using the same Compose files:

```sh
docker compose --env-file .env.production -f compose.yaml -f compose.backups.yaml run --rm backup once
```

For an offline drill, choose a completed snapshot and a **new** volume. This example exposes no ports and has no network connectivity; it cannot contact production services:

```sh
SNAPSHOT=/mnt/encrypted-offhost/flash-commerce/REPLACE_WITH_COMPLETED_SNAPSHOT
RESTORE_VOLUME=flash-restore-drill-$(date +%s)
docker volume create "$RESTORE_VOLUME"
docker run --rm --network none --user postgres \
  -v "$SNAPSHOT:/snapshot:ro" -v "$RESTORE_VOLUME:/var/lib/postgresql" \
  -v "$PWD/infra/postgres/restore.sh:/restore.sh:ro" \
  postgres:18-bookworm sh /restore.sh /snapshot /var/lib/postgresql/recovered
docker run -d --name flash-restore-check --network none \
  -e PGDATA=/var/lib/postgresql/recovered -v "$RESTORE_VOLUME:/var/lib/postgresql" postgres:18-bookworm
docker exec -u postgres flash-restore-check pg_isready
docker exec -u postgres flash-restore-check psql -d flash_checkout -c 'SELECT count(*) FROM checkout.orders'
```

Use PostgreSQL 18 of the same architecture and a compatible minor version. The restore script refuses an existing destination and verifies the manifest before and after copying. In the isolated recovered cluster, verify these databases and their runtime permissions before considering cutover:

| Database | Data to verify |
|---|---|
| `flash_auth` | A known Auth user, refresh sessions, Auth migration history and the matching signing key backup. |
| `flash_product` | Known products and categories, Product migration history and the Product outbox. |
| `flash_checkout` | Known orders and payments, Checkout migration history, and payment reconciliation against the provider before reopening checkout. |
| `flash_inventory` | Stock balances, reservation lines and deadlines, Inventory migration history and the Inventory outbox. |

For a single service recovery, first restore the entire snapshot into the isolated cluster. Export only that service database from the recovered instance with `pg_dump -Fc`, then use `pg_restore --exit-on-error --single-transaction` into a fresh database with the expected owner and roles. Verify records, migrations and permission isolation before switching that service's connection. Keep the prior database and volumes for rollback. For either recovery path, stop writes and event consumers before cutover, confirm secrets match the restored roles, and reconcile Kafka offsets, outboxes and Redis receipts with the restored state. Independent database restore does not make an older snapshot consistent with newer transactions in other services.

`npm run test:recovery` creates its own disposable primary, standby and restored cluster. It checks all four databases, representative persisted records, credentials, migration histories, isolation, manifest corruption rejection and overwrite rejection. It requires PostgreSQL 18 binaries and free local ports 15546–15548.

### Razorpay Test Mode

Use disposable PostgreSQL, Kafka and Redis data. Put `RAZORPAY_MODE=test`, `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, and `RAZORPAY_WEBHOOK_SECRET` in the Git-ignored `.env.checkout` for native development or `infra/providers/checkout/credentials.env` for Compose. Restart Checkout and keep `ENABLE_TEST_PAYMENTS` unset. The application simulator is enabled separately by `NODE_ENV=test` and `ENABLE_TEST_PAYMENTS=1`. Use only test credentials for this drill and keep provider accounts and modes on separate Checkout databases.

In the Razorpay Test Mode dashboard, configure `payment.captured` and `payment.failed` on a reachable HTTPS `/webhooks/razorpay` endpoint and use the same webhook secret in Checkout. Enable automatic capture. Verify real modal success on one order and failure on a separate order. Check signed webhook deliveries, order completion, inventory settlement, and cart clearance. Close or cancel a separate order to verify the distinction between modal dismissal and inventory release. [Razorpay Standard Checkout testing](https://razorpay.com/docs/payments/payment-gateway/web-integration/standard/integration-steps)

Duplicate submissions and reopening a pending order reuse its stored provider order. After terminal failure, cancellation, or expiry, edit the retained cart and place a new Flash Commerce order with a new provider receipt and provider order. The previous order stays linked for reconciliation. [Razorpay order states](https://razorpay.com/docs/payments/orders)

### Payment reconciliation

Checkout now persists payment intent before provider-order creation. Provider requests run outside order-lock transactions. A missed response is recovered by the stable order receipt. The reconciliation worker starts with Checkout and stores scheduling, attempts, leases and refund IDs in PostgreSQL; expired two-minute leases are reclaimable after restart. Scheduling uses the database clock. Multiple Checkout replicas claim different due payments with row locking. Retries back off to one hour on provider failures.

The worker fetches provider payments to recover missed callbacks/webhooks, checks order identity/amount/currency, and uses the existing transactional outbox for confirmed outcomes. A capture after cancellation/failure or a rejected stock commit enters `PAYMENT_REVIEW`. It receives a full normal refund with the payment UUID as Razorpay's `X-Refund-Idempotency` key and an unchanged request body. A lost response retries that same operation. Pending refunds remain pending until Razorpay reports `processed`; only then are payment and order marked `REFUNDED`. Paid/completed orders are excluded, and repeated webhooks cannot reopen refunded payments. See Razorpay's [refund idempotency guidance](https://razorpay.com/blog/payment-gateway-webhooks-india).

Customer receipts expose the refund ID. Admin order monitoring shows payment/refund references and repeated reconciliation failures. Alert on `payment_reconciliation_failed` with `alert=true` (five consecutive failures) and `payment_reconciliation_unavailable`. Logs omit provider secrets and response bodies. Failed refunds, manual/partial Dashboard refunds, inconsistent provider records, stuck fulfilment events and historical payments using a different provider mode require operator investigation; do not issue a second refund with a different key or force orders to completed. External alert delivery remains deployment-owned.

The additive migration is `202612220001_payment_reconciliation`; Compose's migration job applies it before service startup. Native installations should run `npm run db:migrate` and `npm run db:generate` before starting the upgraded Checkout. Preserve the migration and its data if rolling back application code.

Run the Checkout, proxy, HTTPS, and recovery cases in the [test matrix](#tests). The HTTPS drill uses a temporary test certificate. Payment fixtures cover reconciliation without making a live Razorpay refund.

## Kafka security and recovery

### Kafka for staging and production

The base Compose file runs one private broker for development. Use the three files below in order for a fresh secure staging cluster. The production Compose startup command also adds the public HTTPS and backup overlays. The public production overlay requires Kafka TLS for workers and topic setup.

```sh
docker compose --env-file .env.production -f compose.yaml -f compose.kafka-ha.yaml -f compose.kafka-tls.yaml up --build -d --wait
```

The TLS overlay secures service, replication and KRaft controller traffic with SASL/PLAIN over TLS. No broker or controller port is published. Keep the certificate and secret directories outside the repository. Configure the following files on the Docker host using your PKI and secret store.

- Set `KAFKA_CA_FILE` to a PEM trust bundle containing the issuing CA chain. Clients and brokers verify peer names against the certificates.
- Set `KAFKA_TLS_DIRECTORY` to a directory containing `kafka/`, `kafka-2/` and `kafka-3/`. Each directory must contain `server.p12` and a `password` file for the PKCS#12 store and its private key. Use a different key and password per broker. Include the full leaf chain and the matching DNS SAN (`kafka`, `kafka-2` or `kafka-3`). Make these files readable by the Kafka container user (UID 1000 in the supplied image) and restrict host access to operators and the container runtime. The issuing private key stays outside the Docker mounts.
- The credentials job generates distinct Cart, Checkout, Product and Inventory SASL passwords in restricted volumes and generates the broker credential used for quorum and topic provisioning. Topic ACLs limit the app identities to their own output, required inputs and groups, and the dead-letter route. Auth does not use Kafka. Provision a separate scoped operator identity for routine replay and keep the bootstrap identity restricted.

**Rotation.** For a leaf certificate renewal, provision the new store and password before recreating that broker. Restart one broker at a time and wait for ISR to return to three on every partition before moving on. For CA rotation, first deploy a bundle that trusts both CAs to all brokers and clients, then replace leaves, then remove the old CA. Recreate containers so bind mounts and client CA caches pick up the changes. Configure expiry alerts separately.

The bootstrap persists SASL credentials and does not overwrite them on restart. For same-name password rotation, use a maintenance window. Stop event workers and Kafka, back up the protected credential volumes, and stage the new secret consistently in the master secret, broker JAAS user entry, and affected service environment file. If rotating the broker principal, update its JAAS login and user entry, the probe client config, and the topic provisioner environment as one coordinated change. Restart the brokers, verify the quorum and TLS health probes, then restart clients and check lag and outbox age. Keep the previous protected credential set available until verification. An identity rollover with overlapping ACLs requires provisioning a second principal before removing the old one.

**Topology and recovery.** Each combined broker/controller has its own persistent volume. The static quorum has three voters and requires two. Commerce topics and internal group offsets use three replicas. Commerce writes require two in-sync replicas and `acks=-1`, and unclean leader election is disabled. Check quorum, partition leaders, ISR, consumer lag and outbox progress after restarts. With fewer than two in-sync replicas, writes wait for recovery and the application retains unpublished outbox rows. This Compose layout tolerates a broker process outage on the tested host. Host or storage failure requires a deployment across independent failure domains.

The overlays are for a freshly provisioned cluster or a separately planned migration. Preserve all current Kafka volumes and the original credential volumes. Before moving an existing single broker, inventory its topics, partitions, ACLs and committed offsets, take a recoverable backup, and plan the quorum change and replica reassignment or a separate cluster cutover that carries records and translates consumer offsets. Pause publishers and consumers for cutover, confirm the new replica assignments and offset positions, then resume and monitor duplicate receipts and pending outboxes. Keep the old cluster available for rollback without allowing both deployments to process production traffic. See the [Kafka topic configuration reference](https://kafka.apache.org/42/configuration/topic-configs/).

On a disposable Compose project whose name ends in `-audit`, set `COMPOSE_FILE=compose.yaml:compose.kafka-ha.yaml:compose.kafka-tls.yaml` and run `node integration/infra/kafka-secure.mjs`. The drill writes fixture records and temporarily stops a broker. Use `npm run test:events` separately with disposable native test databases and a local broker.

Transient delivery failures leave the source offset pending after local retries. Outbox relays back off with jitter on failures and wake promptly on shutdown. Apply the lease migrations before deploying updated Product, Inventory and Checkout publishers. Drain and stop older publishers first. During rollback, stop lease-aware publishers before restarting older ones so both versions never publish from the same outbox. [Outbox behavior and recovery](ARCHITECTURE.md#leased-outbox-publication) Invalid envelopes and deterministic invalid events go to the dead-letter topic. Before replay, identify and correct the root cause. Export the selected dead-letter **value** as a JSON file and use an operator Kafka credential with write access to the source topic:

```sh
KAFKA_PREFIX=flash.v1 node infra/kafka/replay.mjs letter.json
KAFKA_PREFIX=flash.v1 KAFKA_BROKERS=kafka:9092 KAFKA_TLS=true KAFKA_CA_FILE=/secure/ca.pem \
  node --env-file=/secure/replay-credentials.env infra/kafka/replay.mjs letter.json --apply
```

Preview validates the topic, consumer, envelope and original key without connecting. Apply sends the original bytes, key and event ID and reports broker acknowledgement. The consumers' existing deduplication still applies. A replay appends to the source partition, so inspect intervening events before replaying any order-sensitive event. The command rejects malformed records. Recover those through the audited business workflow and keep the original dead letter for investigation.

The backups overlay also starts `redis-backup`. On an existing deployment, rerun the credentials job and recreate Redis in a maintenance window so it loads the dedicated snapshot ACL from disk. Keep the Redis volume. The backup client takes a complete RDB snapshot over the private network, verifies it, and publishes it to the `redis/` subdirectory of the encrypted off-host backup mount. The default interval is one hour after completion. AOF remains active for routine restarts. For disaster recovery, run `sh infra/redis/restore.sh SNAPSHOT NEW_DIRECTORY`, then start a network-isolated Redis against that directory with AOF disabled so it imports the RDB. Verify a known cart and its payment receipts, enable AOF on the restored instance, wait for its rewrite to finish successfully, and restart with AOF enabled. Validate again and reconcile Kafka offsets with the snapshot before reconnecting workers. See [Redis persistence and recovery](https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/).

## Performance and resilience suite

Run the benchmark and fault injection against disposable projects. The following commands use configured local Docker access.

```sh
PERF_LOAD_ONLY=1 integration/performance/run.sh
PERF_SOAK=1 integration/performance/run.sh
integration/outbox-audit.sh
```

The last command runs Foundation, Checkout, real Kafka events, and the late acknowledgement cases in a private Compose fixture. It uses a long request deadline only in the gated test producer.


Run `integration/performance/run.sh` with Node 26, OpenSSL, Docker Compose and a local Docker Unix socket. For Colima, select its local context or set its Unix socket in `DOCKER_HOST`. The harness creates a randomly named Compose project with fresh service databases, Redis, three Kafka brokers, tracing, Prometheus, and Grafana. The Kafka traffic stays on the private fixture network. Checkout can only use the simulated payment callback for the test and does not load provider credentials. The script refuses non-local Docker endpoints and verifies its checkout fixture marker and gateway binding before generating traffic.

The suite uses a finite Node workload. Each tier runs one workflow per virtual user at 50, 100, then 200 VUs. Browse, search and checkout submission use simultaneous waves. Password verification runs in batches of eight and cart setup and history in batches of 16 to isolate their load from the checkout wave. End-to-end HTTP requests have a 15-second limit. The same ingress IP is subject to the normal Auth budget across tiers, so 429 results are reported separately. Test-only seeded sessions let the remaining scenarios run even when login is throttled. Fixture products are seeded in the disposable Product database and reach Inventory through the regular outbox and Kafka consumer. The load competes for 12 stock units per tier and checks order uniqueness, repeated payment outcomes, cancellation, failure, expiration, late payment review and final stock.

Separate drills stop and restart Redis, one broker, PostgreSQL, Inventory and Checkout. A private fixture proxy delays product quotes. The consumer crash fixture kills a worker after its database transaction commits but before KafkaJS acknowledges the offset, then checks for replay deduplication. Passing requires every checkout submission to be acknowledged, fewer than 1% unexpected HTTP errors, all checked stock and payment invariants, and recovery from every injected failure. Latency and throughput are recorded for analysis, with no production SLA inferred.

The Redis restart drill requires the fixed Redis 8.6 line in Compose. On an existing installation running the affected Redis image, verify an off-host snapshot from the live instance before restarting or upgrading it. Retain the AOF and existing volume and validate a restore from a copy. An upgrade cannot recreate writes already discarded by an earlier replay. The focused regression can also run separately:

```sh
docker run --rm -i --network none --tmpfs /fixture --workdir /fixture \
  --env TMPDIR=/fixture --entrypoint /bin/sh redis:8.6 -s < integration/performance/redis-aof.sh
```

See the [Colima verification report](integration/performance/REPORT.md) for measured baseline results. The script prints its results directory. It writes the Compose startup log, run output, structured measurements and a Markdown report. Samples combine HTTP timing, a private Redis ping, Prometheus pool/lag/outbox series and Docker CPU/memory usage. Short spikes can fall between scrapes. The existing Grafana dashboard can be viewed while the fixture is running on loopback port 13006, with Prometheus on 19092 and Nginx on 18092. Override those with `PERF_GRAFANA_PORT`, `PERF_PROMETHEUS_PORT` and `PERF_GATEWAY_PORT`. For an overlapping subnet, set `PERF_SUBNET`, `PERF_DYNAMIC_RANGE` and `PERF_GATEWAY_IP` together. The run removes only its own disposable containers and network and retains all volumes.

## Centralized observability

The base development stack keeps the existing JSON logs and Prometheus endpoints. Add the optional monitoring overlay for OpenTelemetry Collector, Tempo, Prometheus, Grafana, Alertmanager and private dependency probes:

```sh
GRAFANA_ADMIN_PASSWORD_FILE=/secure/flash-grafana-password \
  docker compose -f compose.yaml -f compose.monitoring.yaml up --build -d --wait
```

The monitoring overlay reserves the lower address range for the static gateway IP so dynamically assigned containers cannot take it. For a custom `COMMERCE_SUBNET`, set `COMMERCE_DYNAMIC_RANGE` to a CIDR within that subnet that excludes `GATEWAY_IP`. When adding monitoring to an existing Compose network, plan a maintenance window to recreate the network with the new IPAM settings. Retain the named volumes.

Create the password file outside the repository and make it readable by the Grafana container user. Open [Grafana](http://localhost:3005) and sign in as `admin`, then open **Flash Commerce**. Prometheus is on loopback port 9090. The Grafana and Prometheus ports can be changed with `GRAFANA_PORT` and `PROMETHEUS_PORT`. Keep both on loopback and use an authenticated tunnel or an access-controlled HTTPS proxy for remote access. Grafana anonymous access and public signup are disabled. Collector ingestion, Tempo, Alertmanager, and the dependency and storage probe endpoints have no published ports.

For a replicated Kafka deployment, append `-f compose.monitoring.kafka-ha.yaml` to probe the other brokers as well. When the backup overlay is enabled, append `-f compose.monitoring.backups.yaml` to export backup freshness, failures, and off-host disk usage using a read-only mount. The default overlay also monitors use of the filesystem backing the PostgreSQL volume. TCP probes test reachability. Service readiness checks the dependencies at the application layer, including Kafka leaders and ISR.

Nginx starts a new trace at the gateway and forwards W3C context. The services retain that context through HTTP hops and record Prisma and Redis operation names without SQL, Redis arguments, request bodies, credentials, or payment values. Transactional outboxes store trace context with the event and relay it in the Kafka header. Apply the service migrations before deploying traced producers. The gateway's module adds default HTTP attributes on the private Collector hop. The Collector allowlists method and status attributes before exporting to Tempo and does not persist raw spans. Container logs remain on stdout and carry IDs for correlation with Tempo. Trace ingestion is best effort with a bounded queue. Tempo keeps traces for four days and Prometheus keeps up to 15 days or 4 GB. Retain the Grafana, Tempo, Prometheus and Alertmanager volumes across restarts.

For external delivery, set `ALERTMANAGER_CONFIG` to the path of a private Alertmanager configuration with your receiver and routing policy. The supplied local receiver allows inspecting alerts without sending notifications. Use file-backed notification secrets where supported and keep the receiver configuration outside version control. The deployment must permit the required egress. Check the supplied rules with `promtool test rules alerts.test.yaml` from `infra/monitoring`. For a live drill, run `node integration/infra/observability.mjs` against an isolated Compose project whose name ends in `-audit`. It creates test records, briefly stops Redis, and restarts monitoring services.

See the [NGINX OpenTelemetry module reference](https://nginx.org/en/docs/ngx_otel_module.html) for the gateway module and its default span attributes.

Local checks include `node --test integration/p1.check.js`, `sh integration/infra/redis-recovery.sh`, and `node integration/infra/replay.mjs` with the test broker running.

## Kafka monitoring and checkout contention

Prometheus now samples consumer lag for the Inventory, Checkout and Cart groups using their existing Kafka identities. The lag is the number of records still available after the group's committed offset. Offsets that have fallen behind Kafka's earliest available record are reported separately. A group without a commit starts from the earliest available record, matching the consumer configuration. Publishers report how long their oldest unpublished outbox row has been due. Monitoring alerts on sustained lag and overdue outbox rows, truncated offsets, and stale samples. Query `flash_kafka_lag_records`, `flash_kafka_truncated_offsets`, and `flash_outbox_oldest_due_seconds` in Prometheus.

For **new Kafka topics**, set `KAFKA_EVENT_RETENTION_MS` and `KAFKA_EVENT_RETENTION_BYTES` for commerce events, and `KAFKA_DLQ_RETENTION_MS` and `KAFKA_DLQ_RETENTION_BYTES` for dead letters. Values default to `-1` (unlimited). The size limit applies per partition and Kafka removes whole segments. Choose retention windows that cover expected outages, replay, and recovery from backups. The topic job leaves existing topic settings as configured. Alter an existing topic only after checking its consumer offsets and preserving records needed for recovery. PostgreSQL inbox and outbox records and Redis payment receipts remain durable, since replay and deduplication depend on them. [Apache Kafka topic configuration](https://kafka.apache.org/42/configuration/topic-configs/)

Run `npm run test:events` against the local test databases and broker to exercise checkout contention. Twelve authenticated shoppers submit three copies of a reviewed checkout each while competing for four units. The test checks response codes, order and outbox uniqueness, reservation totals, and Kafka offset catch-up. It reports submission time and time to settle on the test host. This scenario verifies correctness under a burst of requests. Sustained throughput and production capacity require a separate benchmark.

## Troubleshooting

| Symptom | First check |
|---|---|
| Gateway loads but an API returns 503 | Inspect `docker compose ps -a` and the affected API logs. Check that migrations and topic provisioning exited successfully. |
| Sign-in fails after changing the public URL | Compare the browser origin with `PUBLIC_ORIGIN` and verify trusted ingress and HTTPS settings. |
| New product has no available quantity | Check Product and Inventory outboxes and consumers, then set on-hand stock through the admin view. |
| Order stays pending | Inspect Checkout and Inventory by request ID and event ID. Check Kafka lag, outbox age and the [reconciliation worker](#payment-reconciliation) before retrying or compensating manually. |

## Release verification

- Before publishing the repository, review the tracked file list for local environment files, credentials, provider keys, PKI private keys, database files, and personal data. Keep examples and migrations in version control. Review the [MIT license](LICENSE) for original source code and documentation and the [media attribution](ATTRIBUTION.md) before publishing. Retain applicable notices when redistributing third-party components.
- Validate the intended Compose overlay order and start a fresh staging deployment. Check gateway and dependency readiness, topic replication, service permissions, and the database and Redis restore drills. For an existing environment, record the database and Kafka backups used for rollback and stop the pre-lease relays before switching publishers.
- Verify public HTTPS, certificate renewal, provider test transactions and webhook delivery, and alert routing with staging credentials. [Known limits](README.md#known-limitations)

## Distribution licenses

`npm run build` derives `storefront/dist/THIRD_PARTY_NOTICES.txt` from code rendered into the browser bundles and CSS shipped by the storefront. Copy that file to the repository root when updating the committed notices. The storefront links to the file served by Nginx.

If distributing Docker images, inventory each image digest separately. Record the base image, operating system packages, installed Node dependencies, runtime binaries and copied assets, along with their licenses and applicable copyright and NOTICE files. Preserve license materials and supply corresponding source or offers where the applicable terms require them. The browser notices cover the storefront build and do not constitute this image inventory.

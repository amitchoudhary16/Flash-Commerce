# Flash Commerce architecture

[Project overview](README.md) · [Operations](OPERATIONS.md) · [Performance evidence](integration/performance/REPORT.md)

## Boundaries and request routing

Five Express processes have independently owned data, configuration, health checks and database permissions. Kafka workers run inside Product, Inventory, Checkout and Cart. Auth validates identity and sessions over HTTP and has no Kafka worker. In Compose, Nginx serves the React application through the storefront container and proxies API and webhook paths to their owners. Service-only routes remain on the private network. Native development uses Vite and the repository's Express gateway. [Compose topology](compose.yaml) · [Nginx routes](infra/nginx/gateway.conf) · [Native gateway](backend/gateway/app.js)

```mermaid
flowchart LR
  Browser["Browser"] --> Gateway["Gateway"]
  Gateway --> UI["React storefront"]
  Gateway --> Auth
  Gateway --> Product
  Gateway --> Cart
  Gateway --> Inventory
  Gateway --> Checkout
  Checkout -->|session and admin authorization| Auth
  Checkout -->|authenticated cart read| Cart
  Checkout -->|trusted price quote| Product
  Cart -->|session authorization| Auth
  Cart -->|product check| Product
  Product -->|admin authorization| Auth
  Inventory -->|admin authorization| Auth
  Checkout -->|provider API| Razorpay
  Product -->|signed image upload| Cloudinary
```

## Service responsibilities

Auth owns identity and access. Product owns the catalogue and authoritative pricing. Cart owns mutable shopper state. Inventory owns all stock mutations, so competing orders serialize against the same stock rows. Checkout owns order snapshots, workflow state and payment reconciliation. The storefront and gateway hold no business records.

## Database ownership

| Service | Database or store | What the service owns |
|---|---|---|
| Auth | `flash_auth`, schema `auth` | Users and refresh sessions. Separate Redis keys for distributed Auth rate limits. |
| Product | `flash_product`, schema `product` | Categories, products, cache version, and Product outbox. Redis catalogue caching is derived data. |
| Cart | Redis | Cart hashes, versions and paid-order and event receipts, protected by the Cart ACL. |
| Inventory | `flash_inventory`, schema `public` | Stock, reservations, reservation lines, outbox and processed events. |
| Checkout | `flash_checkout`, schema `checkout` | Orders, order items, payments, outbox and processed events. |

The four PostgreSQL databases have separate runtime logins and Prisma migration ledgers. In Compose they share a primary PostgreSQL server. The connection permissions enforce the service boundaries, while availability and server capacity remain shared concerns. A private migration job uses owner-level access. Earlier root migrations remain available for legacy upgrades. [Database initialization](infra/postgres/init.sh) · [Service migration job](infra/migrate.mjs) · [Upgrade procedure](OPERATIONS.md#database-migration-ownership)

## Synchronous communication

REST carries synchronous requests where the caller needs an immediate answer. Browsing, authentication, cart edits, stock queries, quoting, order history and administration use REST. The gateway assigns a request ID, and internal calls forward that ID and trace context. Product's quote endpoint takes a service credential. The browser's prices never determine an order total. Kafka carries durable business outcomes that can complete after the initiating HTTP request. [Checkout request path](backend/checkout/service.js) · [Auth middleware](backend/customer.js) · [Product routes](backend/product/router.js)

## Kafka event communication

| Producer | Event | Consumer and effect |
|---|---|---|
| Product | `PRODUCT_CREATED` | Inventory initializes one stock record. Replays preserve existing stock. |
| Checkout | `RESERVATION_REQUESTED` | Inventory attempts an atomic hold keyed by order ID. |
| Inventory | `STOCK_RESERVED`, `STOCK_REJECTED`, `RESERVATION_EXPIRED` | Checkout updates the order's reservation state. |
| Checkout | `PAYMENT_SUCCESS`, `PAYMENT_FAILED`, `PAYMENT_CANCELLED` | Inventory commits the hold or cancels it. |
| Inventory | `STOCK_COMMITTED`, `COMMIT_REJECTED` | Checkout records payment fulfilment or moves the order to payment review. |
| Checkout | `ORDER_PAID` | Cart clears the purchased version when still current and records processing. |
| Cart | `CART_PROCESSED` | Checkout marks the paid order completed. |

Events have a version, stable ID, type, source, aggregate ID and payload. The aggregate ID is the Kafka key. The callback and webhook paths use the stored order and provider references and validate amount, currency and signature. The webhook verifies raw bytes before parsing. [Envelope validation](backend/events/envelope.js) · [Consumer subscriptions](backend/events/handlers.js) · [Payment implementation](backend/checkout/razorpay.js)

## Checkout saga

Checkout persists a price snapshot and a reservation request before acknowledging order creation. The cart version is scoped to the authenticated customer. A same-key retry receives the existing order when its quote digest matches. The SQL uniqueness constraint arbitrates concurrent submissions. Kafka delivery asynchronously advances each service's local state, so the caller can see an order in `RESERVING_STOCK` before stock is confirmed. [Atomic order write](backend/checkout/service.js)

```mermaid
sequenceDiagram
    autonumber
    actor Shopper
    participant C as Checkout
    participant T as Cart
    participant P as Product
    participant K as Kafka
    participant I as Inventory
    participant R as Razorpay
    Shopper->>C: Submit reviewed cart version and quote
    C->>T: Read authenticated cart
    C->>P: Get authoritative prices
    Note over C: Commit order, items and reservation outbox
    C-->>Shopper: Return persisted order ID
    C-->>K: RESERVATION_REQUESTED
    K-->>I: Reserve all requested items
    alt Stock is available
        I-->>K: STOCK_RESERVED
        K-->>C: Move to AWAITING_PAYMENT
        Shopper->>C: Request payment order
        C->>R: Create or recover provider order
        R-->>C: Signed payment outcome
        C-->>K: PAYMENT_SUCCESS after verification
        K-->>I: Commit valid hold
        I-->>K: STOCK_COMMITTED
        K-->>C: Move to PAID
        C-->>K: ORDER_PAID with purchased cart version
        K-->>T: Clear matching cart and store receipt
        T-->>K: CART_PROCESSED
        K-->>C: Move to COMPLETED
    else Stock is unavailable
        I-->>K: STOCK_REJECTED
        K-->>C: Reject the reservation
    end
    Shopper->>C: Retrieve order status and receipt
```

## Inventory reservation and concurrency

A reservation obtains a transaction-scoped lock on the reservation ID and locks stock rows in sorted order. It checks every item against on-hand minus unexpired held units and then creates the reservation and all lines together. Failed checks leave no partial hold. Checkout order ID and reservation ID match. Retrying the same ID with different items is a conflict. Commit decrements stock once. Cancellation releases capacity, and a database deadline excludes expired holds even before the sweep records their terminal state. The expiry trigger writes the notification with the state change. [Reservation implementation](backend/inventory/service.js) · [Expiry trigger](backend/inventory/prisma/migrations/202612210002_events/migration.sql)

## Payment failure and reconciliation

Payment failure or cancellation releases a valid hold and leaves the cart available. A late capture or rejected commit goes to payment review. Checkout reconciliation uses durable scheduling and claims on payment rows, checks the provider result outside the database transaction, and uses a stable refund key for supported Razorpay refunds. Uncertain refunds stay pending until the provider confirms processing. Successful fulfilment preserves cart edits made after the order. [Reconciliation worker](backend/checkout/reconciliation.js) · [Cart version and receipts](backend/cart/events.js)

## Leased outbox publication

```mermaid
flowchart LR
  A["Commit business data and outbox row"] --> B["Claim aggregate head in PostgreSQL"]
  B --> C["Commit token and 60-second lease"]
  C --> D["Send to Kafka outside the database transaction"]
  D -->|broker acknowledges| E["Mark published if the token still matches"]
  D -->|send fails| F["Release and reschedule with backoff and jitter"]
  C -. publisher crashes .-> G["Lease expires and another worker claims"]
  D -. crash after acknowledgement .-> G
  F --> B
  G --> B
```

The relay claims up to 32 eligible aggregate heads using `FOR UPDATE SKIP LOCKED`. A lower unpublished sequence blocks its own successors, while other aggregates can advance. The claim and publication mark are separate PostgreSQL statements. Waiting for Kafka uses no relay transaction or database lock. On expiry, a replacement can claim the head with a new token. The stale publisher's mark or retry update must match its old token, so it cannot update the replacement's row.

The outbox row is committed with the business write. This closes the gap between a successful database commit and publication to Kafka. Kafka can accept the first send before a publisher dies or receives acknowledgement. Recovery republishes the original event ID. The database token fences ownership of the outbox row. Broker records can still contain a duplicate head after its successor. The wire-delay audit tested that order and verified the consumer applied each distinct event once. [Relay implementation](backend/events/relay.js) · [Late acknowledgement audit](integration/performance/REPORT.md#final-late-kafka-acknowledgement-audit)

## Consumer idempotency and recovery

Inventory and Checkout insert a receipt keyed by source and event ID in the same transaction as business updates. If that receipt exists, replay skips the side effect. Order states, reservation IDs and payment references also guard the business operation when two related messages differ in ID. Cart compares the purchased version and writes its event and paid-order receipts in one Redis Lua operation. The Cart consumer can resend its acknowledgement after duplicate delivery without clearing newer edits. [Consumer transaction](backend/events/handlers.js) · [Cart consumer](backend/cart/events.js)

Kafka groups resume from committed offsets. A malformed or deterministically invalid event enters the dead-letter topic after bounded retries. The consumer advances its offset after successful handling or an acknowledged dead-letter write. Transient infrastructure failures leave the source offset pending for recovery. Replay preserves the original event ID and key. Operators should inspect intervening events before appending a replay to an order-sensitive stream. [Kafka worker](backend/events/kafka.js) · [Replay and monitoring](OPERATIONS.md#kafka-for-staging-and-production)

## Caching and read replicas

The physical standby streams the primary cluster. On a catalogue cache miss, Product may read from the standby if the catalogue version matches inside a consistent snapshot. It falls back to primary on version mismatch or replica failure. Product and category mutations advance the cache version transactionally, making old cache keys unreachable. Quoting and order/inventory writes use authoritative stores. [Catalogue caching](backend/product/cache.js) · [Standby provisioning](infra/postgres/replica.sh)

## Security boundaries

The gateway exposes customer, admin and webhook routes. Each API enforces its own authorization for protected operations. Internal routes use private connectivity and service credentials where required. Database roles limit access to the owning service. Redis ACLs separate keys by workload and Kafka ACLs restrict topics and consumer groups in secure deployments. See the [operations guide](OPERATIONS.md#configuration-and-secrets).

## Trade-offs and limitations

The service boundaries isolate identity, catalogue reads, mutable carts, stock locks and payment recovery. A modular monolith would simplify deployment and could commit related PostgreSQL writes in a single transaction. Here each service commits locally. An acknowledged order is durable, while its reservation, payment and cart updates settle asynchronously through the saga.

Kafka lets consumers recover independently from committed offsets. Operating it adds broker storage, credentials, lag monitoring and replay procedures. Partition keys order related records in the broker log. A late duplicate may appear after a successor, so application receipts and state transitions protect business effects. The shared Compose host and PostgreSQL primary remain common failure domains. See [deployment and performance limits](README.md#known-limitations).

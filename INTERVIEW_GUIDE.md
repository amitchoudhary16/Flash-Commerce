# Flash Commerce interview guide

Use the diagrams to explain the request path, then pick one failure case and show how the code and tests cover it. The [architecture guide](ARCHITECTURE.md) describes the current system. The [performance report](integration/performance/REPORT.md) keeps the original failures and later measurements separate.

## Why microservices instead of a monolith?

A modular monolith would be simpler to deploy and would allow one transaction across commerce tables. For this project I wanted to demonstrate how the boundaries hold when components have independent writes, process restarts, and uneven load. Catalogue reads, authentication, cart edits, stock locks, and payment reconciliation have different storage and recovery needs. Splitting them exposes useful trade-offs. I had to define explicit contracts, observe partial failures across services, and design for asynchronous settlement. For a smaller team without those needs, the operational cost would be a good reason to start with a modular monolith.

## Why these five services?

Auth owns identity and can fail closed on login without owning order records. Product owns catalogue metadata and authoritative pricing. Cart owns fast, mutable shopper state and can preserve post-order edits by version. Inventory owns the stock invariant and serializes competing mutations locally. Checkout owns the order snapshot, provider interaction, and workflow state. The gateway routes browser traffic and the UI presents the workflow. Neither owns a business database. [Service responsibilities and data stores](ARCHITECTURE.md#database-ownership)

## Why database-per-service?

The service that implements a business invariant also controls the schema, migration ledger, and runtime credentials for its records. For example, Checkout cannot decrement Inventory stock with an SQL join. It sends a reservation request and treats the response as a separate business outcome. This reduces accidental schema coupling and allows least-privilege logins. The cost is that cross-service consistency is eventual, and cross-service reporting or recovery needs explicit joins at the application or operational level. Four logical PostgreSQL databases share one primary in Compose, so the design provides ownership isolation while sharing the host and database-instance failure domains. Cart owns Redis keys instead of taking another PostgreSQL database. [Database initialization](infra/postgres/init.sh) · [Migration ownership](OPERATIONS.md#database-migration-ownership)

## Why Kafka instead of HTTP everywhere?

HTTP fits work that must answer now. Checkout reads the customer's verified cart and current Product prices before committing the order. Kafka fits business outcomes that must survive a consumer restart. For example, a delayed Inventory consumer can read a committed reservation request later, and Checkout can expose `RESERVING_STOCK` in the meantime. Partition keys order related records in the broker log, and consumer groups track progress. Kafka adds operational overhead and allows redelivery. The application's durable outbox, receipts and state guards are what make retries safe. [REST routing and events](ARCHITECTURE.md#boundaries-and-request-routing) · [Worker and delivery code](backend/events/kafka.js)

## What is the transactional outbox?

A database update and Kafka publication cannot be committed together by a normal local SQL transaction. Flash Commerce stores an outbox row in the same commit as the order or business state change. The relay can then publish it later. This closes the gap where the database commits but a process exits before queuing the event. If the relay exits after Kafka accepts the event but before the publication mark commits, it can publish the original ID again. That is why the guarantee is at-least-once delivery with idempotent handling. [Checkout SQL](backend/checkout/service.js) · [Outbox relay](backend/events/relay.js)

## Why lease-based publishing?

The earlier relay held a database connection and advisory lock while it waited for Kafka. A slow broker could make that connection unavailable to background work. The current publisher commits a short claim with a unique token and a 60-second expiry, sends outside the database transaction, then uses a separate token-checked update after acknowledgement. `SKIP LOCKED` lets other workers claim unrelated aggregates. A successor waits for its aggregate head to be marked published. A crashed publisher's lease expires, while a stale publisher cannot mark a replacement's claim. The trade-off is that leases allow replay and a delayed duplicate if the original send eventually reaches Kafka. The real wire audit observed exactly that ordering and confirmed that the duplicate had no second stock effect. [Relay design](ARCHITECTURE.md#leased-outbox-publication) · [Wire-level evidence](integration/performance/REPORT.md#final-late-kafka-acknowledgement-audit)

## How do you prevent duplicate events?

I expect duplicate deliveries. Event IDs are stable across retries and replays, and Inventory and Checkout insert a unique source/event receipt in the same transaction as their business change. A replay finds the receipt and skips the handler. Cart uses one Lua operation to check its paid-order and event receipts, compare the cart version, and record processing. A new event ID for a repeated business operation still meets independent guards such as a reservation ID, payment reference, or allowed order transition. Kafka's producer identity does not provide deduplication across publisher instances. [Receipt transaction](backend/events/handlers.js) · [Cart processing](backend/cart/events.js)

## How do you prevent overselling?

Availability is on-hand stock minus quantities in unexpired holds. A reservation takes the lock for its reservation ID, locks the requested stock rows in sorted order, validates every line, and creates the hold and its lines in one transaction. A concurrent order must therefore see reservations committed by earlier lock holders. If a line is missing or short, the entire reservation fails. Commit decrements stock once, cancellation frees the hold, and the database clock makes an expired hold unavailable for commit even if the sweep is delayed. The test tiers each competed for 12 units and held exactly 12. [Inventory service](backend/inventory/service.js) · [Contention results](integration/performance/REPORT.md#final-outbox-reliability-and-sustained-load-verification)

## How does the checkout saga work?

Checkout verifies the shopper, reads the cart and authoritative prices, and atomically stores the order snapshot and the reservation request. Inventory either holds all lines or emits a rejection. Once there is a valid hold, Checkout creates or recovers the Razorpay order and verifies the provider outcome. A verified payment emits a durable event. Inventory commits the hold and notifies Checkout. Checkout marks the order paid and asks Cart to clear the purchased version. Once Cart acknowledges processing, Checkout marks the order completed. Each step updates its own database or store. The durable order state tells the shopper how far the workflow has progressed. [Checkout sequence](ARCHITECTURE.md#checkout-saga)

## How do you recover from payment failures?

A failed or cancelled payment releases a valid hold and retains the cart. Expiry frees capacity based on the stored deadline. Checkout verifies Razorpay callback and webhook signatures and checks the provider reference, amount and currency against the stored order. It records confirmed outcomes and their Kafka events together. The reconciliation worker recovers missed callbacks and lost provider responses using durable payment state and a stable order receipt. A late capture without stock moves the order to payment review. For a supported verified refund, it reuses the same refund idempotency key and records completion only when the provider confirms processing. Unsupported or inconsistent provider states need operator review. [Payment verification](backend/checkout/razorpay.js) · [Reconciliation](backend/checkout/reconciliation.js)

## What caused the original 200-VU bottleneck?

The original run recorded 14.61% unexpected errors, 32 persisted orders, 27 acknowledgements, and 70 Prisma `P2028` errors. That first aggregate result alone could not tell whether transactions timed out during acquisition or execution. The instrumented follow-ups showed the five-connection Checkout pool at its cap, with 32, 51 and 95 waiters. All 122 P2028 logs in those three 200-VU repeats reported failure to start the transaction. That supported acquisition pressure as a concrete failure mode. CPU was busy and sampled lock waiters were zero, so I could not conclude from those samples that host scheduling or brief locks played no role. [Original and instrumented measurements](integration/performance/REPORT.md#instrumented-checkout-benchmark)

## How did you diagnose and resolve it?

I measured time before Prisma entered the transaction callback separately from callback work. I used pool counters and correlated gateway and application logs and traces. That exposed three distinct problems. The foreground pool shared capacity with Kafka and reconciliation. The order write required multiple database operations inside an interactive transaction. The relay itself held a transaction while awaiting Kafka.

I kept five connections for Checkout HTTP work and moved the workers to a separate three-connection pool. Order creation, line items and the reservation event now commit in one parameterized PostgreSQL statement. The lease-based relay then removed Kafka waiting from the database transaction. Subsequent measurements still found intermittent acquisition errors and one background P2028 before the final verification series, so the history records failed repetitions as well as successes. In the latest three 200-VU runs all 600 orders were acknowledged with zero unexpected HTTP errors. The separate paced soak also acknowledged 600 orders. The final log audit found zero P2028 occurrences across both workloads. Tail latency still varied and these runs do not establish a production throughput ceiling. [Optimization measurements](integration/performance/REPORT.md#checkout-pool-optimization) · [Final reliability results](integration/performance/REPORT.md#final-outbox-reliability-and-sustained-load-verification)

## What remains before production?

The tested topology used one Colima host. Three brokers there cover tested broker-process faults while sharing a host failure domain. Dedicated-host testing, continuous 200-user operation and multi-host failover remain unverified. The PostgreSQL standby has no automatic promotion, and production backup retention, off-host storage and restores need an operator-owned procedure. Live payment and image-provider tests, public certificate renewal, credential rotation rehearsals and external alert routing require real staging infrastructure. The current performance results are reproducible fixture measurements. I would use a staging rollout and explicit service objectives before presenting them as production capacity. [Deployment and recovery](OPERATIONS.md#secure-deployment-and-recovery) · [Measurement scope](integration/performance/REPORT.md#reading-the-results)

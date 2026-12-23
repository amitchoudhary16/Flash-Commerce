# Flash Commerce environment variables and credential guide

The default local and Docker development workflows require **no external credentials from you**. Native setup and the Docker credentials job issue their own service credentials. Real Razorpay payments, Cloudinary uploads, and secure deployment certificates require separate provisioning.

This inventory covers repository-defined variables, environment settings passed to bundled tools and containers, and host overrides explicitly read by repository scripts. It excludes undocumented variables supported only by upstream products. “Config” means no secret value is stored in the variable, although internal topology and paths should stay operationally private. “Secret” includes connection URLs carrying passwords. Verification steps below are procedures to perform on local or isolated infrastructure. This audit did not connect to a provider or open existing secret files.

## How configuration is loaded

- Native Node launchers load `.env` for Auth, `.env.product` for Product, `.env.checkout` for Checkout, and `.env.inventory` for Inventory. Cart and the native gateway use the invoking process environment. Test inventory and migration use separate files. An inherited shell variable can override an env-file value. The `npm run dev` launcher also explicitly sets select ports and the Auth origin. [Native launchers](package.json) · [Development supervisor](scripts/start-storefront.js)
- Compose uses shell values, the project `.env`, or an explicit `--env-file` for interpolation. The mapped container environment and Node `--env-file` mounts control service configuration. Passing a variable in a host env file does not automatically pass it to containers. Use a distinct Compose env file to avoid mixing native and Docker configuration. The credentials job persists restricted files in named volumes and reuses existing files. [Compose](compose.yaml) · [Bootstrap](infra/bootstrap.mjs)
- Nginx uses configuration files, upstream DNS names and fixed certificate mount paths. The React client makes same-origin API calls. No application `import.meta.env` or `VITE_*` reference was found. `GATEWAY_URL` is a server-side Vite development proxy setting. The Razorpay public key ID returned by Checkout is intended for the browser. [Gateway](infra/nginx/gateway.conf) · [TLS gateway](infra/nginx/gateway-tls.conf) · [Vite config](storefront/vite.config.js) · [Payment initiation](backend/checkout/razorpay.js)

## Configuration reference

[Native development](#native-development) · [Docker Compose](#docker-compose) · [Authentication and security](#authentication-and-security) · [PostgreSQL and Prisma](#postgresql-and-prisma) · [Redis](#redis) · [Kafka](#kafka) · [Product and Cloudinary](#product-and-cloudinary) · [Checkout and Razorpay](#checkout-and-razorpay) · [HTTPS and proxy](#https-and-proxy) · [Monitoring](#monitoring) · [Backups](#backups) · [Test environments](#test-environments)

### Native development

| Variable | Consumer | Use | Required when | Provisioning | Sensitivity | Configure in | Verify without printing values |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `PORT` | Auth | HTTP listen port, default 3000 | Optional | Default or operator | Config | Auth shell or .env; dev launcher sets it | Auth readiness on selected port |
| `PRODUCT_PORT` | Product | HTTP port, default 3001 | Optional | Default or operator | Config | Product shell or .env.product | Product readiness |
| `CART_PORT` | Cart | HTTP port, default 3002 | Optional | Default or operator | Config | Cart shell | Cart readiness |
| `CHECKOUT_PORT` | Checkout | HTTP port, default 3003 | Optional | Default or operator | Config | Checkout shell or .env.checkout | Checkout readiness |
| `INVENTORY_PORT` | Inventory | HTTP port, default 3004 | Optional | Default or operator | Config | Inventory shell or .env.inventory | Inventory readiness |
| `BIND_HOST` | Five APIs | Bind address, native loopback and Compose container interface | Optional | Default or Compose | Config | API shell; Compose shared mapping | Inspect listeners and readiness |
| `AUTH_URL` | Native gateway; Product, Cart, Checkout, Inventory | Auth endpoint, native loopback port 3000 | Optional with defaults | Launcher, Compose or operator | Config | Consumer runtime env | Admin session check through gateway |
| `PRODUCT_URL` | Native gateway, Cart, Checkout | Catalogue and trusted quote endpoint, native 3001 | Optional with defaults | Launcher, Compose or operator | Config | Consumer runtime env | Browse and review cart |
| `CART_URL` | Native gateway, Checkout | Cart endpoint, native 3002 | Optional with defaults | Launcher, Compose or operator | Config | Consumer runtime env | Read cart during checkout |
| `CHECKOUT_URL` | Native gateway | Checkout endpoint, native 3003 | Optional with defaults | Default or operator | Config | Gateway shell; setting in Vite child is unused | Orders route through gateway |
| `INVENTORY_URL` | Native gateway | Inventory endpoint, native 3004 | Optional with defaults | Default or operator | Config | Gateway shell | Read availability through gateway |
| `GATEWAY_PORT` | Native gateway or Compose CLI | Native listener or host published port, default 8080 | Optional | Default or operator | Config | Gateway shell or Compose interpolation env | Request expected gateway listener |
| `GATEWAY_URL` | Vite config | Development /api proxy target, default loopback 8080 | Optional | Default or operator | Config | Shell launching Vite | Browser API calls reach gateway |
| `NODE_ENV` | Node services and tests | Production guardrails or isolated test mode | Required for intended deployment mode | Compose or test runner; operator for direct runs | Config | Service shell or Compose | Auth rejects missing prod Redis; test route absent in prod |
| `SERVICE_NAME` | All APIs, logs and tracing | Log attribution and trace resource name | Optional | Compose mappings or operator | Config | Backend runtime env | Check service label on trace and HTTP log |
| `PRODUCT_READ_URL` | Product | Read standby URL; primary handles fallback | Optional; supplied by base Compose | Compose bootstrap or managed DB operator | Secret | Product /run/private/env or native Product env | Replica-read drill and read metrics |
| `TMPDIR` | Native migration and disposable fixture scripts | Temporary directory override | Optional | Host/operator | Config path; artifacts can be sensitive | Invoking shell | Check storage scope and artifact output |
| `PATH` | Shell setup and test tools | Executable lookup for installed database, Docker and CLI tools | Standard shell setting | Host; fixture can temporarily prepend stubs | Config | Host shell | Check expected binaries resolve |
| `PWD` | Shell provisioning runners | Current working directory used to build local paths | Standard shell setting | Shell | Config | Run from documented checkout location | Confirm local fixture path |
| `LC_ALL` | Shell backup helpers | Locale for deterministic filename sorting | Script-scoped when supplied | Script | Config | Backup child command | Retention ordering fixture |

### Docker Compose

| Variable | Consumer | Use | Required when | Provisioning | Sensitivity | Configure in | Verify without printing values |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `COMMERCE_SUBNET` | Compose | Network CIDR override | Optional | Default or operator | Config | Compose env | Inspect network non-overlap |
| `COMMERCE_DYNAMIC_RANGE` | Monitoring Compose | Dynamic network pool outside fixed gateway address | Optional but align when changing subnet | Default or operator | Config | Compose monitoring env | Inspect IPAM and gateway static address |
| `COMPOSE_PROJECT_NAME` | Compose and isolated benchmark/audit fixtures | Project identifier and safety guard | Required by certain drills; optional ordinary Compose | Generated by fixture runners or set by operator | Identifier | Compose or invoking shell | Check dedicated project name before a drill |
| `COMPOSE_FILE` | Compose CLI and fixture launchers | Selects ordered config files | Optional if -f supplied | Fixture sets it or operator selects files | Config | Invoking shell | Compose config validation with expected overlays |
| `COMPOSE_PARALLEL_LIMIT` | Compose build invoked by benchmark | Caps concurrent builds for benchmark fixture | Benchmark runner sets it | Script fixed | Config | Compose child command | Observe two-build harness limit |
| `DOCKER_CONTEXT` | Docker CLI and performance harness | Select Docker context | Optional | Operator or current CLI context | Config | Invoking shell | Inspect selected disposable local engine |
| `DOCKER_HOST` | Docker CLI and performance harness | Override endpoint; harness requires local Unix socket | Optional | Operator or Docker default | Config | Invoking shell | Docker context/endpoint check without touching workloads |

The Compose bootstrap also produces file-based credentials without public environment names: database admin, migrator, replication and four runtime passwords under restricted database volumes; Kafka JAAS and probe client properties; Redis ACL file with separate Auth, Product, Cart, probe and backup principals; the Redis probe password; and the Redis backup snapshot password. The PostgreSQL replication password is shared by standby bootstrap and the base-backup client. Preserve the relevant protected volumes with the data. Native setup stores commerce role URLs in `.local-postgres/roles.env`, creates the Auth signing key, and separately provisions Inventory runtime and migration owners for live and test databases. Native PostgreSQL uses peer auth on local sockets and SCRAM on TCP. Native Redis uses a private Unix socket. Native Kafka formats a local cluster ID automatically and does not require provider accounts.

### Authentication and security

| Variable | Consumer | Use | Required when | Provisioning | Sensitivity | Configure in | Verify without printing values |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `AUTH_SIGNING_KEY_FILE` | Auth and performance fixture | Path to signing private key; native default .local-postgres/auth-signing.pem | Readable key required | Native init-auth-key or Compose bootstrap creates key; Compose supplies path | Config path; file is secret | Auth env or /run/private/signing.pem | Login and verify authenticated session |
| `AUTH_RATE_LIMIT_KEY_FILE` | Auth | Path to shared HMAC material for counter keys | Nonempty file required in production | Compose bootstrap; managed non-Compose operator provisions; native fallback derives from signing key | Config path; file is secret | Auth env or /run/private/rate-limit-key | Verify limits aggregate across replicas |
| `PRODUCT_SERVICE_TOKEN` | Product and Checkout | Shared credential for authoritative Product quote calls | Required for authenticated internal quotation | Native init-product-env, copied by init-checkout-env; Compose bootstrap | Secret | Both service-private env files | Checkout quote succeeds; missing token denied |
| `INVENTORY_SERVICE_TOKEN` | Inventory | Protects internal Inventory API paths; Kafka reservation flow uses broker identity | Required for token-gated routes | Native inventory:setup or Compose bootstrap | Secret | Inventory service env | Internal availability succeeds; unauthenticated request denied |

### PostgreSQL and Prisma

| Variable | Consumer | Use | Required when | Provisioning | Sensitivity | Configure in | Verify without printing values |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `FLASH_NATIVE_DB_PORT` | Native setup, migration and baseline guard | Commerce database port, default 55432; Inventory uses fixed 55433 | Optional | Default or operator | Config | Native setup shell | Database ownership check with generated URLs |
| `DATABASE_URL` | Auth, Prisma-backed tests | Auth PostgreSQL runtime login and database | Auth startup and test DB access | Native db:setup or Compose bootstrap | Secret | .env or Auth /run/private/env | Auth readiness and registration |
| `PRODUCT_DATABASE_URL` | Product, seed and tests | Product PostgreSQL runtime login and database | Product startup | Native db:setup or Compose bootstrap | Secret | .env.product or Product /run/private/env | Catalogue and DB ownership tests |
| `CHECKOUT_DATABASE_URL` | Checkout and tests | Checkout PostgreSQL URL for foreground and background pools | Checkout startup | Native db:setup or Compose bootstrap | Secret | .env.checkout or Checkout /run/private/env | Readiness and persisted order |
| `INVENTORY_DATABASE_URL` | Inventory and tests | Inventory database runtime login | Inventory startup | Native inventory:setup or Compose bootstrap | Secret | .env.inventory, .env.inventory.test or Inventory /run/private/env | Inventory readiness and reservation tests |
| `MIGRATION_DATABASE_URL` | Prisma, native baseline and migrate job | Migration-owner URL, per-database path derived by runner | Native Prisma deploy or explicit custom target | Native roles.env or dynamically built by migrator | Secret | .local-postgres/roles.env or restricted migration process | Migration deploy status and ownership test |
| `INVENTORY_MIGRATION_URL` | Inventory Prisma | Inventory-only migration-owner URL | Inventory Prisma migration | Native inventory:setup or migrator child | Secret | .env.inventory.migrate or ephemeral child env | Inventory migration status |
| `MIGRATION_PASSWORD` | Compose migrator; recovery fixture | Password used to construct migration URL | Compose when no explicit owner URL | Bootstrap; fixture supplies its own | Secret | Migrator /run/private/env | Migration job exits successfully |
| `POSTGRES_PASSWORD_FILE` | PostgreSQL image | Path to database administrator password | Base Compose uses it | Bootstrap generates file; Compose sets path | Config path; file is secret | Primary /run/private/postgres | Primary readiness then migration job |
| `PGPASSWORD` | PostgreSQL backup, libpq and fixture | Replication or test login password | Backup command/fixture needs authentication | Read from protected bootstrap file or isolated fixture | Secret | Ephemeral process env | Verified backup or disposable fixture restores |
| `PGPASSFILE` | PostgreSQL standby and libpq | Path to replication password file | Replica script writes it; path override optional | Replica wrapper builds file from generated replication secret | Config path; file is secret | Standby env, default /tmp/replication.pgpass | Streaming state and replica-read drill |
| `PGDATA` | PostgreSQL image, init, replica, recovery fixtures | Database data directory; standby explicitly maps its own path | Required by wrapper/image; preconfigured | Image or Compose/fixture | Config | Postgres runtime env | Inspect independent primary and standby volumes |
| `PGHOST` | libpq, native scripts, migrator fallback | Database host or Unix socket path | Required when default socket/host is unsuitable | Native scripts/backup set it; optional custom override | Config | Tool env | Ownership test against intended instance |
| `PGPORT` | libpq, native scripts and fallback migrator | PostgreSQL service port | Optional outside configured scripts | Script or operator | Config | Tool env | Connect to intended local instance |
| `PGUSER` | libpq and replica drill | Postgres login role selector | Required when OS-default user is unsuitable | Native setup, backup or fixture selects it | Identifier | Tool env | Check current_user without printing connection string |
| `PGDATABASE` | libpq and native fixture scripts | Database selector for tooling commands | Script sets it where necessary | Native scripts or fixture | Config | Tool env | Check current_database |
| `POSTGRES_INITDB_ARGS` | Primary Postgres image | Initial host auth mode configured to SCRAM | Required for supplied first-run setup policy | Compose fixed | Config | Primary container env | Check host auth policy on disposable DB |
| `NATIVE_COMMERCE_ONLY` | Migration orchestrator | Skip Inventory when migrating native commerce DBs | Native helper sets it | Script-provided | Config | Migration process env | Inventory migration uses its separate setup |
| `LEGACY_SOURCE` | Native legacy baseline script | Legacy or already-copied source database selector | Legacy operations only | Native migration helper | Config | Baseline child env | Verify inspected source name before migration |

[Native commerce setup](scripts/init-local-db.sh) · [Native Inventory setup](scripts/init-inventory-db.sh) · [Auth key setup](scripts/init-auth-key.js) · [Native payment token setup](scripts/init-payment-token.js) · [Compose bootstrap](infra/bootstrap.mjs) · [Database role setup](infra/postgres/init.sh)

### Redis

| Variable | Consumer | Use | Required when | Provisioning | Sensitivity | Configure in | Verify without printing values |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `AUTH_REDIS_SOCKET` | Auth | Local rate-limit Unix socket | Optional outside production | Default or operator | Config | Auth env; defaults to .local-redis/cart.sock | Check Auth readiness and rate-limit fixture |
| `CART_REDIS_SOCKET` | Cart | Native Cart socket | Optional with default | Default or operator | Config | Cart shell | Add and read a cart item |
| `CATALOGUE_REDIS_SOCKET` | Product | Native cache socket | Optional with default | Default or operator | Config | Product env | Repeat catalogue request and inspect cache metrics |
| `AUTH_REDIS_URL` | Auth | Redis connection for distributed rate limits | Required under NODE_ENV=production; optional native | Compose bootstrap or managed Redis operator | Secret | Auth /run/private/redis.env or private native env | Two-instance rate-limit regression |
| `REDIS_URL` | Cart and Product | Redis connection using separate ACL identity in each service | Compose supplies it; optional native socket alternative | Compose bootstrap or external Redis operator | Secret | Each service’s /run/private/env or local process env | Cart mutation and Product cache check |
| `REDISCLI_AUTH` | Redis probe, backup and fixtures | Password passed to redis-cli | Authenticated probe or backup | Shell reads generated probe or backup file; test fixture generates its own | Secret | Child command env only | Probe returns PONG; backup verification passes |

### Kafka

| Variable | Consumer | Use | Required when | Provisioning | Sensitivity | Configure in | Verify without printing values |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `KAFKA_BROKERS` | Product, Cart, Checkout, Inventory, topic job, replay and tests | Broker addresses; native worker default loopback 9092 | Optional for defaults; required explicitly for replay | Default, Compose or operator | Config | Worker shell or Compose mapping | Topic job and event integration pass |
| `KAFKA_PREFIX` | Event workers, local provisioner, replay and tests | Topic namespace, default flash.v1 | Optional; keep matching across producers, provisioners and consumers | Default or operator; tests derive namespaces | Config | Worker and tooling env | Publish and consume in intended namespace |
| `KAFKA_USER` | Event workers, provisioner, replay | SASL identity; broker and four services get separate principals | Required with TLS and for authenticated broker | Compose bootstrap; managed/replay operator provisions own identity | Identifier | Worker/topic /run/private/env or operator tool env | Broker accepts scoped identity and ACL tests pass |
| `KAFKA_PASSWORD` | Same Kafka clients | SASL password for selected principal | Required with TLS and authenticated broker | Compose bootstrap or managed Kafka operator | Secret | Private service/topic env or operator secret injection | Kafka readiness and ACL tests |
| `KAFKA_TLS` | KafkaJS clients | Enable TLS with literal true | Secure staging and production | TLS overlay sets it | Config | Kafka client runtime env | Secure broker readiness and TLS verification |
| `KAFKA_CA_FILE` | Compose host interpolation and Kafka clients | Trust bundle host source or mounted CA path in container | Required by TLS overlay; custom native trust as needed | Operator obtains issuing CA chain; overlay maps path | Config path; CA bundle public | Compose env and /run/kafka-ca/ca.pem | Hostname-verified TLS health probe |
| `KAFKA_TLS_DIRECTORY` | Compose broker mounts | Parent of broker identity directories | Required by TLS overlay | Operator provisions | Config path; contents include keys | Compose env outside source tree | All three broker health checks pass |
| `KAFKA_REPLICATION_FACTOR` | Topic/setup client | Topic replica count; defaults to one native | Optional; HA supplies three | Default or HA overlay | Config | Topic provisioner runtime env | Describe topic replica counts |
| `KAFKA_MIN_ISR` | Kafka topic setup and worker readiness | Minimum in-sync replicas; HA sets two | Optional | Default or HA overlay | Config | Topic and worker runtime env | Verify ISR and readiness during authorized drill |
| `KAFKA_EVENT_RETENTION_MS` | Topic provisioning | Commerce retention time; default unlimited | Optional | Operator via Compose | Config | Compose env or topic process | Describe new topic retention |
| `KAFKA_EVENT_RETENTION_BYTES` | Topic provisioning | Commerce retention size per partition; default unlimited | Optional | Operator via Compose | Config | Compose env or topic process | Describe new topic retention |
| `KAFKA_DLQ_RETENTION_MS` | Topic provisioning | Dead-letter retention time; default unlimited | Optional | Operator via Compose | Config | Compose env or topic process | Describe new DLQ settings |
| `KAFKA_DLQ_RETENTION_BYTES` | Topic provisioning | Dead-letter retention size per partition; default unlimited | Optional | Operator via Compose | Config | Compose env or topic process | Describe new DLQ settings |
| `KAFKA_REQUIRE_TLS` | KafkaJS clients | Fail when Kafka TLS not enabled | Enabled by production overlay | Compose or standalone operator | Config | Workers and topic tool env | Secure readiness; non-TLS launch fails in isolation |
| `CLUSTER_ID` | Kafka broker image | Public KRaft storage identity in Compose | Required on first format by image configuration | Fixed Compose setting; native start formats its own ID | Identifier | Broker Compose env | Quorum and existing storage agree |
| `KAFKA_NODE_ID` | Kafka broker image | Distinct KRaft node ID | Required per broker | Compose fixed per broker | Identifier | Broker overlay | Describe quorum |
| `KAFKA_PROCESS_ROLES` | Kafka broker image | Combined broker/controller roles | Required for supplied topology | Compose fixed | Config | Broker env | Describe quorum and broker readiness |
| `KAFKA_LISTENERS` | Kafka broker image | Listener bind addresses and names | Required in supplied stack | Compose base and TLS overlay | Config | Broker env | Validate internal listener and no published Kafka ports |
| `KAFKA_ADVERTISED_LISTENERS` | Kafka broker image | Broker addresses sent to clients | Required in supplied stack | Compose fixed per broker and overlay | Config | Broker env | Broker metadata returns reachable names |
| `KAFKA_LISTENER_SECURITY_PROTOCOL_MAP` | Kafka broker image | Maps listener names to SASL_PLAINTEXT or SASL_SSL | Required in supplied stack | Compose base or TLS overlay | Config | Broker env | TLS probe or private development readiness |
| `KAFKA_INTER_BROKER_LISTENER_NAME` | Kafka broker image | Inter-broker listener selection | Required in supplied stack | Compose base or TLS overlay | Config | Broker env | Replication ISR check |
| `KAFKA_CONTROLLER_LISTENER_NAMES` | Kafka broker image | Controller listener selection | Required for supplied KRaft topology | Compose fixed | Config | Broker env | Describe quorum |
| `KAFKA_CONTROLLER_QUORUM_VOTERS` | Kafka broker image | Static controller ID and endpoint list | Required for supplied KRaft topology | Compose base or HA overlay | Config | Broker env | Quorum voter set |
| `KAFKA_SASL_ENABLED_MECHANISMS` | Kafka broker image | Allowed SASL mechanism, PLAIN | Required with configured SASL | Compose fixed | Config | Broker env | Authenticated probe |
| `KAFKA_SASL_MECHANISM_INTER_BROKER_PROTOCOL` | Kafka broker image | Broker-to-broker SASL method | Required with configured SASL | Compose fixed | Config | Broker env | ISR remains healthy |
| `KAFKA_SASL_MECHANISM_CONTROLLER_PROTOCOL` | Kafka broker image | Controller SASL method | Required with configured SASL | Compose fixed | Config | Broker env | Quorum remains healthy |
| `KAFKA_AUTHORIZER_CLASS_NAME` | Kafka broker image | KRaft ACL authorizer implementation | Required for supplied ACL policy | Compose fixed | Config | Broker env | Unauthorized client refused |
| `KAFKA_SUPER_USERS` | Kafka broker image | Designated broker administrative principal | Required for supplied broker/topic setup | Compose fixed; password generated separately | Identifier | Broker env | Topic provisioning and scoped client ACL checks |
| `KAFKA_OPTS` | Kafka broker JVM | Points JVM at generated JAAS file | Required for supplied SASL | Compose maps path; bootstrap writes sensitive file | Config path; JAAS contents secret | Broker env /run/private/jaas.conf | Broker SASL health probe |
| `KAFKA_OFFSETS_TOPIC_REPLICATION_FACTOR` | Kafka broker image | Consumer offset topic replication | Base/supplied HA policy | Compose base or HA overlay | Config | Broker env | Describe offset topic replication |
| `KAFKA_TRANSACTION_STATE_LOG_REPLICATION_FACTOR` | Kafka broker image | Transaction-state topic replicas | Base/supplied HA policy | Compose base or HA overlay | Config | Broker env | Inspect broker/topic configuration |
| `KAFKA_TRANSACTION_STATE_LOG_MIN_ISR` | Kafka broker image | Transaction-state minimum ISR | Base/supplied HA policy | Compose base or HA overlay | Config | Broker env | Inspect broker/topic configuration |
| `KAFKA_DEFAULT_REPLICATION_FACTOR` | Kafka broker image | Default replica count in HA | HA policy | HA overlay | Config | Broker env | Verify HA broker config |
| `KAFKA_MIN_INSYNC_REPLICAS` | Kafka broker image | Default broker minimum ISR in HA | HA policy | HA overlay | Config | Broker env | Inspect topic ISR policy |
| `KAFKA_UNCLEAN_LEADER_ELECTION_ENABLE` | Kafka broker image | Disables stale-replica elections in HA | HA policy | HA overlay | Config | Broker env | Inspect effective broker policy |
| `KAFKA_AUTO_CREATE_TOPICS_ENABLE` | Kafka broker image | Forces explicit topic provisioning | Supplied stack policy | Compose fixed | Config | Broker env | Provisioning uses expected topics |
| `KAFKA_LOG_DIRS` | Kafka broker image | Store directory for broker logs and metadata | Supplied stack policy | Compose fixed | Config | Broker env | Verify persistent mounts |
| `KAFKA_SSL_KEYSTORE_TYPE` | Kafka broker image | PKCS12 store format | TLS overlay | Compose fixed | Config | Broker env | TLS readiness |
| `KAFKA_SSL_KEYSTORE_FILENAME` | Kafka broker image | Selects server.p12 | TLS overlay | Compose maps name; operator supplies private keystore | Config filename; file secret | Broker env and mounted /etc/kafka/secrets | TLS readiness |
| `KAFKA_SSL_KEYSTORE_CREDENTIALS` | Kafka broker image | Filename containing keystore password | TLS overlay | Compose maps name; operator supplies file | Config filename; file secret | Broker env and per-broker mount | TLS readiness without printing password |
| `KAFKA_SSL_KEY_CREDENTIALS` | Kafka broker image | Filename containing private key password | TLS overlay | Compose maps same filename; operator supplies file | Config filename; file secret | Broker env and per-broker mount | TLS readiness |
| `KAFKA_SSL_TRUSTSTORE_TYPE` | Kafka broker image | PEM trust bundle format | TLS overlay | Compose fixed | Config | Broker env | TLS readiness |
| `KAFKA_SSL_TRUSTSTORE_LOCATION` | Kafka broker image | Mounted trust bundle path | TLS overlay | Compose fixed mapping | Config | Broker env | TLS readiness and issuer check |
| `KAFKA_SSL_ENDPOINT_IDENTIFICATION_ALGORITHM` | Kafka broker image | Enables peer hostname check | TLS overlay | Compose fixed | Config | Broker env | Certificates match expected DNS SANs |
| `KAFKA_SSL_ENABLED_PROTOCOLS` | Kafka broker image | TLS version allowlist | TLS overlay | Compose fixed | Config | Broker env | TLS probe succeeds with approved protocol |

For secure staging, provision an issuing CA trust bundle and a DNS SAN-matched `server.p12` plus private `password` file for each of `kafka`, `kafka-2`, and `kafka-3`. Keep the CA signing key outside container mounts. These TLS files and passwords are not created by the Compose credentials job. A scoped replay operator identity also requires separate provisioning if replay is used. [Staging and PKI runbook](OPERATIONS.md#kafka-for-staging-and-production)

### Product and Cloudinary

| Variable | Consumer | Use | Required when | Provisioning | Sensitivity | Configure in | Verify without printing values |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `CLOUDINARY_CLOUD_NAME` | Product | Cloudinary product environment | Live image upload only | Obtain from Cloudinary dashboard | Public identifier | .env.product or infra/providers/product/credentials.env | Admin upload returns URL for expected environment |
| `CLOUDINARY_API_KEY` | Product | API key identifier used in signed upload | Live image upload only | Obtain from Cloudinary dashboard | Identifier; keep server-configured | Same private Product file | Upload a disposable admin image |
| `CLOUDINARY_API_SECRET` | Product | Signs upload parameters server-side | Live image upload only | Obtain from Cloudinary dashboard | Secret | Same private Product file | Signed upload succeeds; invalid signature rejected |

The default application has no Google, GitHub OAuth, email delivery, cloud storage API, or other provider credential variables. Alertmanager can be configured separately with receiver-specific credentials. Off-host backup storage is mounted by the operator; the repository has no S3/AWS upload client or access-key configuration. Cloudinary production upload and Razorpay live payment support are capability checks, separate from local fixture success.

### Checkout and Razorpay

| Variable | Consumer | Use | Required when | Provisioning | Sensitivity | Configure in | Verify without printing values |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `RAZORPAY_MODE` | Checkout | Require a matching provider key prefix independently of simulation | Set to test for genuine Test Mode in a non-test process | Operator | Config | Private Checkout env file | Verify test key acceptance and simulator absence |
| `RAZORPAY_KEY_ID` | Checkout; passed to Razorpay browser checkout at runtime | Selects Razorpay API account | Real provider payments; test keys admitted only with explicit test mode | Obtain from Razorpay dashboard | Public identifier | .env.checkout or infra/providers/checkout/credentials.env | Initiate an authorized staging order and verify client receives only the key ID |
| `RAZORPAY_KEY_SECRET` | Checkout | Server API authentication and checkout signature validation | Real provider configuration | Obtain alongside Razorpay key ID | Secret | Same private Checkout file | Provider order succeeds and signed response verifies |
| `RAZORPAY_WEBHOOK_SECRET` | Checkout | Verify raw callback signature | Real Razorpay configuration; config checks it even for payment initiation | Choose and enter same secret in Razorpay webhook dashboard and Checkout | Secret | Private Checkout file; webhook endpoint /webhooks/razorpay | Verify signed staging webhook and replay handling |

[Checkout provider template](infra/providers/checkout/credentials.env.example) · [Product provider template](infra/providers/product/credentials.env.example) · [Razorpay validation](backend/checkout/razorpay.js) · [Cloudinary signing](backend/product/images.js)

### HTTPS and proxy

| Variable | Consumer | Use | Required when | Provisioning | Sensitivity | Configure in | Verify without printing values |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `APP_ORIGIN` | Auth; native seeder | Browser origin and seeded image base URL; dev sets Vite origin for Auth | Required to match a separately hosted browser | Launcher, Compose mapping or operator | Config | Auth env; Product seed shell for seed URLs | Sign in from the intended origin and check image URLs |
| `PUBLIC_ORIGIN` | Compose → Auth APP_ORIGIN; fixture clients | Canonical browser scheme/host/port | Required HTTPS overlay; optional base | Operator; local default localhost:8080 | Public | Compose interpolation file | Register/login at exact origin |
| `GATEWAY_IP` | Compose gateway and backend proxy trust | Fixed gateway IP used for proxy trust | Optional with defaults | Operator or fixed Compose default | Config | Compose env | Verify gateway lease and forwarded IP handling |
| `TRUSTED_PROXIES` | Backend Express apps | Exact peer IP list for accepting forwarded headers | Required behind a trusted proxy for correct client identity and HTTPS forwarding | Compose maps GATEWAY_IP; native operator specifies actual peers | Config | Backend runtime env | Proxy regression and Auth rate-limit key by real client IP |
| `PUBLIC_BIND` | Compose production gateway | Published host interface for ports 80/443; defaults to all interfaces | Optional; make exposure intentional | Operator or default | Config | Production Compose env | Inspect published ports from intended network |
| `TLS_DIRECTORY` | Compose production gateway | Host directory with fullchain.pem and privkey.pem | Required for production HTTPS overlay | Operator provisions CA-issued certificate and corresponding private key | Config path; private key is secret | Production Compose env; bind mounted /run/tls | Nginx config check and HTTPS certificate/hostname check |
| `REQUIRE_HTTPS` | Auth | Reject non-HTTPS APP_ORIGIN at startup when set to 1 | Enabled by production overlay | Compose or standalone operator | Config | Auth runtime | Auth refuses HTTP origin in an isolated config test |

Real production checkout requires the [live Razorpay credentials](#checkout-and-razorpay). Use the separate private provider files per environment. Production Auth requires shared Redis and the [shared rate-limit key](#authentication-and-security). Container builds do not provision public HTTPS certificates or Kafka PKI.

### Monitoring

| Variable | Consumer | Use | Required when | Provisioning | Sensitivity | Configure in | Verify without printing values |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` | Backend tracing | OTLP HTTP trace receiver URL; absent disables exporter | Optional monitoring | Monitoring overlay or operator | Config; keep endpoint internal | Backend env; overlay points to Collector | Find a request trace in Tempo |
| `GRAFANA_ADMIN_PASSWORD_FILE` | Compose monitoring and test probes | Host path containing bootstrap Grafana admin password | Required with monitoring overlay | Operator chooses password and creates file; performance harness creates its own fixture | Config path; file is secret | Compose env, outside repository for real deployments | Sign in privately to Grafana |
| `GF_SECURITY_ADMIN_PASSWORD__FILE` | Grafana image | Reads admin bootstrap password from secret mount | Monitoring overlay sets it | Compose maps path | Config path; file is secret | Grafana container env /run/secrets/grafana-admin | Grafana login on fresh volume |
| `GF_AUTH_ANONYMOUS_ENABLED` | Grafana | Anonymous sign-in control; configured false | Monitoring overlay sets it | Compose fixed | Config | Grafana container env | Unauthenticated dashboard access denied |
| `GF_USERS_ALLOW_SIGN_UP` | Grafana | Public signup control; configured false | Monitoring overlay sets it | Compose fixed | Config | Grafana container env | Public signup absent |
| `GRAFANA_PORT` | Compose and monitoring fixtures | Host loopback port, default 3005 | Optional | Default or operator | Config | Compose env | Open Grafana on loopback |
| `PROMETHEUS_PORT` | Compose and monitoring fixtures | Host loopback port, default 9090 | Optional | Default or operator | Config | Compose env | Query Prometheus on loopback |
| `ALERTMANAGER_CONFIG` | Compose monitoring | Host YAML path; default local receiver, no delivery credential | Optional; needed for external receiver overrides | Operator manages YAML and receiver-specific secrets | Config path; file may contain secrets | Compose env and protected YAML outside repo | Validate config and route a controlled test alert |

### Backups

| Variable | Consumer | Use | Required when | Provisioning | Sensitivity | Configure in | Verify without printing values |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `BACKUP_DIRECTORY` | Compose backups; direct PostgreSQL backup; fixture | Durable host backup bind source; direct script default /backups | Required for backup/storage-monitor overlay | Operator mounts storage | Config path; backups are sensitive | Compose env or backup-script env | Run backup dry-run then verified disposable restore |
| `BACKUP_INTERVAL_SECONDS` | PostgreSQL backup and freshness monitor | Schedule/freshness basis, default 3600 | Optional | Default or operator | Config | Backup Compose env or direct script | Check timestamp and freshness alert |
| `REDIS_BACKUP_INTERVAL_SECONDS` | Redis backup and freshness monitor | Redis schedule, default 3600 | Optional | Default or operator | Config | Backup or monitoring Compose interpolation env, or direct Redis backup env | Check Redis verified snapshot cadence |
| `POSTGRES_BACKUP_KEEP` | PostgreSQL backup | Retention count; zero disables purge | Optional | Operator or default | Config | Backup overlay env or script | Dry-run cleanup in disposable backup directory |
| `REDIS_BACKUP_KEEP` | Redis backup | Retention count; zero disables purge | Optional | Operator or default | Config | Backup overlay env or script | Dry-run cleanup in disposable backup directory |
| `BACKUP_WARN_PERCENT` | Backup jobs and monitoring | Capacity warning, default 80 | Optional | Operator or default | Config | Backup/monitoring env | Capacity warning fixture |
| `BACKUP_STOP_PERCENT` | Backup jobs | Capacity stop threshold, default 95 | Optional | Operator or default | Config | Backup overlay env or script | Disk guard fixture |
| `REDIS_BACKUP_DIRECTORY` | Redis backup | Snapshot output path; Compose uses /offhost/redis | Optional direct-script override | Compose or operator | Config | Redis backup container/script env | Check verified snapshot in intended mount |
| `REDIS_BACKUP_PASSWORD_FILE` | Redis backup | Path to backup ACL password file | Production backup authentication | Bootstrap creates file; operator can override path | Config path; file secret | Backup script env, default /run/private/password | Redis snapshot test and integrity check |
| `BACKUP_COMMON_SH` | Backup wrappers | Path to shared validation/retention shell helper | Optional direct-script override | Compose mount or script-relative default | Config | Backup wrapper env | Dry-run backup invocation |
| `MONITOR_BACKUPS` | Storage probe | Enable backup monitoring with 1 | Set by monitoring/backup overlay | Compose fixed | Config | Storage monitor env | Check freshness metrics |
| `REDIS_HOST` | Redis backup | Redis TCP host; default redis | Optional if using TCP default | Default or operator | Config | Redis backup script env | Run verified test snapshot |
| `REDIS_PORT` | Redis backup | Redis TCP port; default 6379 | Optional if using TCP default | Default or operator | Config | Redis backup script env | Run verified test snapshot |
| `REDIS_SOCKET` | Redis backup and recovery fixture | Prefer Redis Unix socket over network host | Optional | Operator or fixture | Config | Redis backup script env | Disposable Redis snapshot and restore |
| `PRIMARY_HOST` | PostgreSQL standby and backup | Replication source host, default postgres | Optional | Default or operator | Config | Standby or PostgreSQL backup env | Streaming and verified backup |
| `PRIMARY_PORT` | PostgreSQL standby and backup | Replication source port, default 5432 | Optional | Default or operator | Config | Standby or PostgreSQL backup env | Streaming and verified backup |
| `PRIVATE_DIR` | PostgreSQL init, backup and replica | Mounted credential directory, default /run/private | Optional override | Compose/default or fixture | Config path; contents secret | PostgreSQL shell wrapper env | Init/backup/replica readiness without file dumps |

### Test environments

| Variable | Consumer | Use | Required when | Provisioning | Sensitivity | Configure in | Verify without printing values |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `ENABLE_TEST_PAYMENTS` | Checkout and tests | Allows bounded simulator only with NODE_ENV=test | Required only for simulation | Test command or fixture overlay | Config | Isolated Checkout process only | Run payment tests; simulator absent in production |
| `PAYMENT_SERVICE_TOKEN` | Checkout simulator and fixtures | Bearer credential for simulated payment endpoint | Required for authenticated simulator | Native init-payment-token or isolated performance runner; base Compose does not generate it | Secret | Private .env.checkout or test-only mapping | Authorized fixture works; missing token denied |
| `MIGRATE_TEST_DATABASES` | Migration orchestrator | Targets _test databases | Test migration pass | Native helper sets it | Config | Migration process env | Check test database names |
| `VERIFY_LEGACY_MIGRATION` | PostgreSQL recovery drill | Enable optional legacy migration case | Optional | Operator in disposable drill | Config | Test shell | Recovery test reports legacy stage |
| `COMPOSE_SMOKE_TEST_PAYMENT` | Compose smoke fixture | Opt into its simulated payment branch | Optional test only; needs simulator and token | Operator for disposable fixture | Config | Smoke suite shell | Verify simulated branch in fixture report |
| `OUTBOX_AUDIT_PROJECT` | Wire acknowledgement suite | Disposable Compose project guard | Wire audit only | Audit runner forwards generated project | Identifier | Worker fixture env | Audit validates project pattern |
| `OUTBOX_AUDIT_SUBNET` | Outbox audit runner | Override fixture CIDR | Optional | Operator or runner default | Config | Audit shell | Check isolated network CIDR |
| `OUTBOX_AUDIT_DYNAMIC_RANGE` | Outbox audit runner | Override dynamic fixture IPAM range | Optional | Operator or runner default | Config | Audit shell | Check non-overlapping IPAM range |
| `OUTBOX_AUDIT_GATEWAY_IP` | Outbox audit runner | Override fixture gateway address | Optional | Operator or runner default | Config | Audit shell | Check gateway IP inside fixture CIDR |
| `FIXTURE_AUTH_KEY` | Auth rate-limit fixture worker | Path to fixture private signing key | Worker fixture only | Test harness generates temporary material | Config path; file secret | Child worker env | Two-process rate-limit test |
| `TEST_NGINX` | Integration harness | Runs tests through Nginx fixture when set to 1 | Optional | Operator | Config | Test shell | Suite reports proxy path |
| `PERF_GATEWAY_PORT` | Performance runner | Fixture loopback Nginx port override | Optional | Operator or runner default | Config | Fixture shell | Check fixture gateway response |
| `PERF_PROMETHEUS_PORT` | Performance runner | Fixture Prometheus port override | Optional | Operator or runner default | Config | Fixture shell | Query fixture metrics |
| `PERF_GRAFANA_PORT` | Performance runner | Fixture Grafana port override | Optional | Operator or runner default | Config | Fixture shell | Check fixture dashboard |
| `PERF_SUBNET` | Performance runner | Isolated CIDR override | Optional | Operator or runner default | Config | Fixture shell | Check fixture network IPAM |
| `PERF_DYNAMIC_RANGE` | Performance runner | Dynamic fixture IP pool | Optional | Operator or runner default | Config | Fixture shell | Check fixture network IPAM |
| `PERF_GATEWAY_IP` | Performance runner | Static fixture Nginx IP | Optional | Operator or runner default | Config | Fixture shell | Check fixture gateway address |
| `PERF_FIXTURE_ID` | Performance runner, Checkout container and diagnostics | Per-run fixture identifier/safety marker | Performance overlay and harness | Runner generates | Identifier | Runner exports to Compose and harness | Harness verifies container matches run |
| `PERF_PAYMENT_TOKEN` | Performance overlay interpolation | Source for Checkout PAYMENT_SERVICE_TOKEN | Performance overlay only | Runner generates | Secret | Runner exports; never copy to production | Authorized fixture payment |
| `PERF_RESULTS` | Performance harness and diagnostics | Private output directory | Performance run required | Runner sets temporary path | Config path; artifacts can be sensitive | Runner sets child env | Verify reports are written outside release candidates |
| `PERF_LOAD_ONLY` | Performance harness | Skip fault drills for benchmark run | Optional | Operator | Config | Fixture shell | Report shows load-only scope |
| `PERF_200_ONLY` | Performance harness | Run only the 200-VU workload | Optional | Operator | Config | Fixture shell | Report shows selected tier |
| `PERF_SOAK` | Performance harness | Enable paced soak | Optional | Operator | Config | Fixture shell | Report shows paced soak schedule |

## Example configurations

These are documentation templates. Angle-bracket placeholders stand for operator settings or generated paths. Run setup to create credentials instead of typing these placeholders into generated service files.

### Local development

Install prerequisites, run `npm ci`, follow the [native development sequence](OPERATIONS.md#native-development), and allow setup to write `.env*`. In a fresh isolated checkout the only values below are optional shell overrides.

```dotenv
# Native shell overrides. Leave unset to use the shipped defaults.
FLASH_NATIVE_DB_PORT=<LOCAL_COMMERCE_POSTGRES_PORT>
GATEWAY_URL=http://127.0.0.1:<NATIVE_GATEWAY_PORT>
KAFKA_BROKERS=127.0.0.1:<LOCAL_KAFKA_PORT>
```

Keep the native gateway port and Vite proxy target aligned. The development supervisor sets Auth's browser origin to its Vite hostname/port. If using direct launchers, align `APP_ORIGIN` with the actual browser origin.

### Test mode

Use the test databases created by the native setup helpers and the public npm test entry points. No external provider keys are required for normal fixtures.

```dotenv
NODE_ENV=test
ENABLE_TEST_PAYMENTS=1
KAFKA_BROKERS=127.0.0.1:<ISOLATED_KAFKA_PORT>
# Checkout consumes its setup-generated PAYMENT_SERVICE_TOKEN when needed.
# Inventory tests load .env.inventory.test instead of the runtime file.
```

The ordinary Compose stack runs Checkout in production mode. Setting `NODE_ENV` or `ENABLE_TEST_PAYMENTS` on the host alone does not activate simulation inside that container. The performance overlay configures simulation expressly in its disposable environment.

### Docker staging

Use a separate Compose project and the base, HA and Kafka TLS overlays in that order. If changing the externally reachable host or port, update the origin accordingly. Use HTTPS termination for any staging service exposed beyond a trusted local boundary.

```dotenv
PUBLIC_ORIGIN=http://localhost:<STAGING_GATEWAY_PORT>
GATEWAY_PORT=<STAGING_GATEWAY_PORT>
KAFKA_CA_FILE=<ABSOLUTE_PATH_TO_STAGING_CA_BUNDLE>
KAFKA_TLS_DIRECTORY=<ABSOLUTE_PATH_TO_STAGING_BROKER_STORES>
```

### Production

Use the base, HA, TLS and production overlays. Add backup and monitoring overlays only after provisioning their mounts and secrets. See the [deployment commands and rotation procedures](OPERATIONS.md#secure-deployment-and-recovery).

```dotenv
PUBLIC_ORIGIN=https://<PUBLIC_SHOP_HOSTNAME>
PUBLIC_BIND=<INTENDED_HOST_INTERFACE>
TLS_DIRECTORY=<ABSOLUTE_PATH_TO_HTTPS_CERTIFICATE_DIRECTORY>
KAFKA_CA_FILE=<ABSOLUTE_PATH_TO_PRODUCTION_KAFKA_CA_BUNDLE>
KAFKA_TLS_DIRECTORY=<ABSOLUTE_PATH_TO_PRODUCTION_BROKER_STORES>
# Optional overlays
# BACKUP_DIRECTORY=<ABSOLUTE_ENCRYPTED_OFFHOST_MOUNT>
# GRAFANA_ADMIN_PASSWORD_FILE=<ABSOLUTE_PRIVATE_GRAFANA_PASSWORD_FILE>
# ALERTMANAGER_CONFIG=<ABSOLUTE_PROTECTED_ALERTMANAGER_YAML>
```

Provider values are separate service files. These examples show names and provenance, without working or simulated credentials.

```dotenv
# infra/providers/checkout/credentials.env
# Use RAZORPAY_MODE=test only with isolated provider test data and test keys.
RAZORPAY_KEY_ID=<RAZORPAY_DASHBOARD_KEY_ID>
RAZORPAY_KEY_SECRET=<RAZORPAY_DASHBOARD_KEY_SECRET>
RAZORPAY_WEBHOOK_SECRET=<MATCHING_RAZORPAY_WEBHOOK_SECRET>
```

```dotenv
# infra/providers/product/credentials.env
CLOUDINARY_CLOUD_NAME=<CLOUDINARY_ENVIRONMENT_NAME>
CLOUDINARY_API_KEY=<CLOUDINARY_DASHBOARD_KEY>
CLOUDINARY_API_SECRET=<CLOUDINARY_DASHBOARD_SECRET>
```

## Audit findings

- **Example coverage.** The provider examples cover all six provider settings. The production example covers required TLS paths, public origin and the optional-overlay inputs `BACKUP_DIRECTORY` and `GRAFANA_ADMIN_PASSWORD_FILE`. The general example does not document several legitimate optional overrides, including `GATEWAY_URL`, `CHECKOUT_URL`, `INVENTORY_URL`, service-specific ports, the Cart socket, `FLASH_NATIVE_DB_PORT`, and the simulator token. Runtime database values, migrator secret, Kafka SASL passwords and file contents are intentionally absent as usable values in examples because setup creates them. [Local example](.env.example) · [Production example](infra/production.env.example)
- **Conditional startup validation.** Database constructors expect usable URLs and Auth reads its signing key at startup. Production Auth requires a network Redis URL and a nonempty rate-limit key file. Secure Kafka mode validates client settings, and Compose required-value interpolation guards missing host TLS/mount settings. Razorpay and Cloudinary fail at their feature entry points when unavailable. Application readiness alone does not prove those providers were configured. [Auth server](backend/server.js) · [Kafka client](backend/events/kafka.js)
- **Development defaults and exposure.** Native Kafka is loopback PLAINTEXT. Base Compose uses SASL/PLAIN without TLS on its private network, while the TLS overlay secures broker/client and controller traffic. Native Redis is a private socket, and the default monitoring pipeline uses an internal unencrypted Collector-to-Tempo hop. Keep these paths private. The production HTTPS overlay binds all interfaces by default unless `PUBLIC_BIND` is set. A wrong proxy peer setting can break HTTPS handling or per-IP throttling. Backup retention and Kafka topic retention defaults leave cleanup disabled or unlimited, so operators enabling these features should choose bounded policies for their environment.
- **Scope and apparent unused settings.** Compose's shared environment gives Auth Kafka broker metadata although Auth does not consume Kafka. The Vite child in the dev supervisor receives several backend URL variables that Vite does not read. They do not become frontend code. The active Product replica, native legacy migration and test variables remain conditional, rather than globally obsolete. The base Compose public origin is used to configure Auth, not to configure live payment provider credentials.
- **Secrets and Git.** No service loads provider secrets from frontend source, and the browser gets only the Razorpay public key ID at runtime. No actual runtime env file, database dump, private certificate or provider credential is part of the reviewed public release candidates. Real provider env files, generated local data and common key formats are excluded by the [Git rules](.gitignore) and [Docker context rules](.dockerignore). Keep arbitrary third-party config files and secrets outside the checkout too. Avoid exposing `docker compose config` output, shell traces or environment dumps when secret-bearing overrides are in use. A static review cannot guarantee what future changes or machine-local files contain.
- **Monitoring and recovery.** Alertmanager's shipped receiver performs no external delivery. Any SMTP credentials, webhook URLs or notification tokens belong in a privately mounted receiver configuration, with names defined by that external integration. The backup jobs use internal credentials and a mounted filesystem. Provision storage encryption, mount authentication or KMS access on the host if the storage system needs them. Restore scripts take paths/arguments and do not request a separate application key set. [Alertmanager config](infra/monitoring/alertmanager.yaml) · [Backup runbook](OPERATIONS.md#backups-and-restore-drills)

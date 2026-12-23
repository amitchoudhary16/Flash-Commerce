# Flash Commerce on an Oracle Always Free ARM64 VPS

This guide targets a disposable public demo on Ubuntu 24.04 ARM64, 2 OCPUs and 12 GB RAM. It runs all five APIs, the React storefront, Nginx, PostgreSQL primary and standby, Redis, and one Kafka broker on the same machine. Use demo data and leave provider credentials unset unless testing those integrations separately.

## Readiness and limits

- Oracle's A1 allowance is subject to availability in the home region and idle-instance reclamation. Stay within the tenancy's free compute and block storage limits. [Always Free limits](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm)
- Cloudflare Quick Tunnels provide a temporary HTTPS hostname without a purchased domain. The hostname changes on restart, there is no uptime guarantee, and each tunnel has a limit of 200 in-flight requests. Existing sessions and webhook registrations use the old hostname after a change. This is a portfolio demo configuration. [Quick Tunnel limits](https://developers.cloudflare.com/tunnel/get-started/quick-tunnels/)
- The base Compose file forwards the origin connection's HTTP scheme and the connector's address. The VPS overlay instead uses a dedicated connector network, accepts an HTTPS edge request only from its fixed IP with a valid Cloudflare visitor address, and replaces the headers Express trusts. All host port publications are removed. Do not combine this overlay with the direct-listener production, Kafka HA/TLS, or monitoring overlays for this profile.
- Registry manifests were checked for Linux ARM64 for Node, both Nginx images, PostgreSQL, Redis, Kafka, and the pinned cloudflared image. The application uses Debian ARM64 builds of Node and native modules. Argon2 includes an ARM64 glibc binary, and the lockfile includes Linux ARM64 Rolldown, Tailwind Oxide, and Lightning CSS packages. A disposable ARM64 Colima project built the application images and started the overlay with zero published host ports. A test client on the connector’s reserved IP reached the gateway and passed registration, login, Secure-cookie, authenticated cart, and CSRF checks. An untrusted tunnel-network peer received HTTP 403. A registered user survived recreation of the PostgreSQL primary container. The pinned cloudflared image ran its version command. A live Quick Tunnel and OCI runtime and capacity tests remain pending.
- The single broker, standby and primary share one VM and one storage failure domain. Kafka traffic stays on the private Docker network. The development broker uses SASL/PLAIN on that network.

## Provision the host

1. Use an Always Free Ampere A1 Ubuntu 24.04 ARM64 VM. Allow inbound SSH only from your administrator IP. Leave inbound TCP 80, 443, 8080, 5432, 6379 and 9092 closed. Cloudflare uses outbound connections, so the origin needs no public HTTP listener. [Cloudflare tunnel networking](https://developers.cloudflare.com/tunnel/concepts/)
2. Install Docker Engine, Buildx and the Compose plugin from Docker's Ubuntu repository. Use Compose 2.24.4 or newer and verify `uname -m` reports `aarch64` and `docker info --format '{{.Architecture}}'` reports ARM64. [Docker on Ubuntu](https://docs.docker.com/engine/install/ubuntu/)
3. Use a clean checkout containing this overlay, with no previous demo data or provider secrets. Verify that `172.30.80.0/24` and `172.30.81.0/28` do not overlap host routes or Docker networks. For a base subnet override, change `COMMERCE_SUBNET` and `GATEWAY_IP` together. For the dedicated tunnel network, update the CIDR, both static addresses, and all connector IP references in the Nginx tunnel configuration.

## Start the stack and register the HTTPS origin

### Stage 1 — start the gateway and obtain the Quick Tunnel hostname

Create a private `.env.vps`. `PUBLIC_ORIGIN` is the only required operator-supplied environment variable. The placeholder satisfies Compose interpolation while Auth is offline.

```dotenv
PUBLIC_ORIGIN=https://bootstrap.invalid
# Optional topic retention on first creation:
# KAFKA_EVENT_RETENTION_MS=604800000
# KAFKA_DLQ_RETENTION_MS=1209600000
```

Use a fixed project name so routine starts keep their named volumes.

```sh
chmod 600 .env.vps
dc() { docker compose --project-name flash-vps --env-file .env.vps -f compose.yaml -f compose.vps-tunnel.yaml "$@"; }
dc --profile public-tunnel config --quiet
COMPOSE_PARALLEL_LIMIT=1 dc build
dc up -d --no-build --wait --wait-timeout 300 gateway
dc up -d cloudflared
dc logs --tail 80 cloudflared
```

Targeting `gateway` starts it and the storefront only. The connector runs as a container on the `tunnel` bridge and uses Docker DNS to reach `http://gateway:8080` at the gateway's fixed address `172.30.81.3` on that bridge. The connector has its own reserved address `172.30.81.2`. Neither service needs a host port. Gateway health checks the storefront and does not depend on Auth, Kafka, or PostgreSQL. The page can load before configuration is complete, but the API will only be usable after stage 2.

### Stage 2 — configure the exact HTTPS origin and start the APIs

Replace the placeholder in `.env.vps` with the exact `https://…trycloudflare.com` URL printed by `cloudflared`. Use the scheme and hostname with no trailing slash. Auth is the only deployed service that consumes `PUBLIC_ORIGIN` through `APP_ORIGIN`. The following command starts it with the correct origin and starts its dependencies. Compose recreates Auth if it was already running with a different origin. The connector is profile-gated and remains running.

```sh
dc up -d --no-build --wait --wait-timeout 300
dc ps -a
curl -fsS https://YOUR-HOST.trycloudflare.com/health/ready
curl -fsS https://YOUR-HOST.trycloudflare.com/api/v1/products
```

Open the exact HTTPS origin in a browser. Register and log in, inspect the session cookies for `Secure`, open a product directly or refresh its URL, and add it to the cart. Verify the authenticated API works and that an invalid CSRF token or a different Origin is rejected. Nginx accepts public requests only from the connector with a valid Cloudflare visitor IP and an HTTPS indication, and replaces the forwarded headers. Local gateway health checks still work. The gateway's separate backend address remains the trusted Express proxy.

To take the demo off the internet, run `dc stop cloudflared`. Restarting the connector produces a different hostname. Update `PUBLIC_ORIGIN`, then run `dc up -d --no-deps --wait auth` to apply it. Reopen the browser at the new origin and sign in again.

## Resource budget

| Service group | Combined runtime cap |
| --- | ---: |
| Auth, Product, Cart, Checkout and Inventory | 2,688 MiB |
| PostgreSQL primary and standby | 2,560 MiB |
| Kafka, including JVM native memory and cache | 2,048 MiB |
| Redis | 768 MiB |
| Nginx gateway and storefront | 256 MiB |
| Cloudflare connector | 192 MiB |
| **Total** | **8,512 MiB** |

These are configured hard limits. An idle snapshot of the local preflight measured about 858 MiB across the 11 running containers, with the public connector stopped. The fresh primary, standby, Redis and Kafka data directories used approximately 118, 87, 1 and 1 MiB. These figures exclude images, build cache, backups and generated credentials. Peak build memory was not sampled. At 12 GiB nominal RAM they leave about 3.7 GiB for the host, Docker, build work and short-lived bootstrap jobs. Kafka's heap is capped at 768 MiB within its container limit. Redis has a container limit but no new eviction policy. A large data set can still hit the limit. The archived 200-user baseline observed up to 2,490 MiB in sampled fixture containers on four CPUs, with substantial CPU contention. That result is context only and does not establish capacity on two OCPUs. Build serially, keep demo traffic light, and watch memory, OOM kills, CPU and disk. Reassess retention and disk capacity as data grows. [Historical measurements](integration/performance/REPORT.md)

```sh
free -h
df -h
docker stats --no-stream
docker system df
```

## Persistence, backups and recovery

The four PostgreSQL databases share the named `primary-data` volume. The standby, Redis, Kafka and generated secrets have their own named volumes. During a planned test on disposable data, record a known order ID, recreate only the primary container without removing volumes, and confirm you can still read that order. Expect a brief outage.

```sh
order_id=$(dc exec -T postgres psql -U postgres -d flash_checkout -Atc 'SELECT id FROM checkout.orders ORDER BY "createdAt" LIMIT 1')
test -n "$order_id"
dc up -d --no-deps --force-recreate --wait postgres
dc exec -T postgres psql -U postgres -d flash_checkout -At -v order_id="$order_id" <<'SQL' | grep -Fx "$order_id"
SELECT id FROM checkout.orders WHERE id = :'order_id'::uuid;
SQL
```

For optional backups, set `BACKUP_DIRECTORY` in `.env.vps` to a protected path on a filesystem with enough capacity. An encrypted mount to storage you already control, or encrypted copies transferred to your own machine, avoids buying additional infrastructure. A snapshot kept only on the VPS cannot recover a lost VM. Add explicit retention counts only after reviewing a dry run.

```sh
dbk() { docker compose --project-name flash-vps --env-file .env.vps -f compose.yaml -f compose.vps-tunnel.yaml -f compose.backups.yaml "$@"; }
dbk run --rm --no-deps backup once
dbk run --rm --no-deps redis-backup once
dbk run --rm --no-deps -e POSTGRES_BACKUP_KEEP=3 backup dry-run
dbk run --rm --no-deps -e REDIS_BACKUP_KEEP=3 redis-backup dry-run
```

Keep a protected copy of the generated credential volumes and track which Kafka offsets and Redis state correspond to each backup. Restore PostgreSQL into a new isolated volume, using the same PostgreSQL major version and architecture. Use the Redis restore script with a fresh destination and verify state before enabling AOF and switching traffic. The runbook contains the complete offline restore commands and cutover checks. [Backups and restore drills](OPERATIONS.md#backups-and-restore-drills)

## Optional provider configuration

No external credentials are needed for the no-keys demo. Cloudinary uploads require `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, and `CLOUDINARY_API_SECRET` in the ignored `infra/providers/product/credentials.env`. Razorpay Test Mode requires the genuine `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, and `RAZORPAY_WEBHOOK_SECRET` in the ignored `infra/providers/checkout/credentials.env`, plus a registered HTTPS webhook for that hostname. The clean committed release permits test keys only under `NODE_ENV=test` with `ENABLE_TEST_PAYMENTS=1`. Keep that mode off the public demo and run provider verification in a separate isolated Checkout deployment. Do not reuse live keys on the demo.

## Final checks

- [ ] Free-eligible A1 shape and storage selected, Docker ARM64 verified.
- [ ] Compose starts healthy. Credentials, migrations and topic jobs exit zero.
- [ ] No host ports published by Compose. Only the connector provides public web access.
- [ ] Exact HTTPS Auth origin, secure cookies and cross-origin rejection confirmed in the browser.
- [ ] Catalogue, login, cart, checkout reservation, cancellation and restart persistence verified.
- [ ] PostgreSQL recreation drill retains a known record. Snapshot restores are tested on isolated storage.
- [ ] Memory, disk, CPU, tunnel hostname and backup capacity checked after restart.

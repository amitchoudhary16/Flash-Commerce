#!/bin/bash
# Disposable cluster and physical standby, with the same role bootstrap and migrations as Compose.
set -euo pipefail
cd "$(dirname "$0")/../.."
umask 077
scratch=$(mktemp -d /tmp/flash-infra.XXXXXX)
export PGDATA="$scratch/primary" PRIVATE_DIR="$scratch" PGHOST="$scratch" PGPORT=15546 PGUSER=postgres
standby="$scratch/standby/data"
restore="$scratch/restored"
cleanup() {
  if [[ -f "$restore/postmaster.pid" ]]; then pg_ctl -D "$restore" -m fast -w stop; fi
  if [[ -f "$standby/postmaster.pid" ]]; then pg_ctl -D "$standby" -m fast -w stop; fi
  if [[ -f "$PGDATA/postmaster.pid" ]]; then pg_ctl -D "$PGDATA" -m fast -w stop; fi
  rm -rf "$scratch"
}
trap cleanup EXIT
for role in auth product inventory checkout migration replication; do openssl rand -hex 32 > "$scratch/$role"; done
initdb -U postgres -D "$PGDATA" --auth-local=trust --auth-host=scram-sha-256 >/dev/null
pg_ctl -D "$PGDATA" -l "$scratch/primary.log" -o "-p $PGPORT -k $scratch -h 127.0.0.1" -w start
sh infra/postgres/init.sh
pg_ctl -D "$PGDATA" reload
export MIGRATION_PASSWORD="$(cat "$scratch/migration")"
if [[ "${VERIFY_LEGACY_MIGRATION:-0}" == 1 ]]; then
  for owner in auth product checkout; do
    MIGRATION_DATABASE_URL="postgresql://fc_migrator:$MIGRATION_PASSWORD@127.0.0.1:$PGPORT/flash_$owner" \
      node_modules/.bin/prisma migrate deploy --config prisma.config.js
  done
  psql -Xq -v ON_ERROR_STOP=1 -d flash_product -c "INSERT INTO product.categories VALUES (gen_random_uuid(),'legacy-fixture','Legacy fixture',true)"
fi
PGHOST=127.0.0.1 MIGRATION_PASSWORD="$(cat "$scratch/migration")" node infra/migrate.mjs
for owner in auth product checkout inventory; do
  for other in auth product checkout inventory; do
    if [[ "$owner" != "$other" ]] && PGHOST=127.0.0.1 PGUSER="fc_$owner" PGPASSWORD="$(cat "$scratch/$owner")" \
      psql -XAt -d "flash_$other" -c 'SELECT 1' >/dev/null 2>&1; then
      echo "Unexpected database access: $owner to $other" >&2
      exit 1
    fi
  done
  expected="$owner"
  [[ "$owner" != inventory ]] || expected=""
  test "$(psql -XAt -d "flash_$owner" -c "SELECT nspname FROM pg_namespace WHERE nspname IN ('auth','product','checkout','inventory')")" = "$expected"
done
if [[ "${VERIFY_LEGACY_MIGRATION:-0}" == 1 ]]; then
  test "$(psql -XAt -d flash_product -c "SELECT name FROM product.categories WHERE slug='legacy-fixture'")" = 'Legacy fixture'
fi
PGDATA="$standby" PRIMARY_HOST=127.0.0.1 PRIMARY_PORT="$PGPORT" PGPASSFILE="$scratch/pass" sh infra/postgres/replica.sh -p 15547 -k "$scratch" -h 127.0.0.1 >"$scratch/standby.log" 2>&1 &
pid=$!
for i in {1..120}; do
  pg_isready -h "$scratch" -p 15547 >/dev/null && break
  if ! kill -0 "$pid"; then cat "$scratch/standby.log"; exit 1; fi
  sleep 0.5
done
test "$(psql -XAt -p 15547 -d postgres -c 'SELECT pg_is_in_recovery()')" = t
export PGHOST=127.0.0.1 PGUSER=fc_product PGDATABASE=flash_product PGPASSWORD="$(cat "$scratch/product")"
psql -Xq -v ON_ERROR_STOP=1 -c "INSERT INTO product.categories(id,name,slug) VALUES(gen_random_uuid(),'replica smoke','replica-smoke')"
for i in {1..100}; do
  found=$(psql -XAt -p 15547 -c "SELECT count(*) FROM product.categories WHERE slug='replica-smoke'")
  [[ "$found" == 1 ]] && break
  sleep 0.2
done
test "$found" = 1
node integration/infra/replica-read.mjs replica
PGHOST="$scratch" psql -U postgres -p 15547 -XAtc 'SELECT pg_wal_replay_pause()' >/dev/null
psql -Xq -v ON_ERROR_STOP=1 -c "UPDATE product.categories SET name='changed' WHERE slug='replica-smoke'"
node integration/infra/replica-read.mjs primary
PGHOST="$scratch" psql -U postgres -p 15547 -XAtc 'SELECT pg_wal_replay_resume()' >/dev/null
if psql -Xq -v ON_ERROR_STOP=1 -p 15547 -c 'DELETE FROM product.categories' 2>/dev/null; then exit 1; fi
if psql -Xq -d flash_checkout -c 'SELECT 1' 2>/dev/null; then exit 1; fi
echo 'Verified four migrations, cross-database denial, physical replication and standby write rejection.'

# Snapshot the real four-database fixture, restore independently, and check data/roles.
PGHOST="$scratch" PGUSER=postgres psql -d flash_checkout -v ON_ERROR_STOP=1 -c "INSERT INTO checkout.orders(id,\"userId\",\"cartVersion\",\"requestDigest\",\"idempotencyKey\",state,total,\"updatedAt\") VALUES('11111111-1111-4111-8111-111111111111',gen_random_uuid(),'backup','backup','backup','COMPLETED',25,now())"
PGHOST="$scratch" PGUSER=postgres psql -d flash_auth -v ON_ERROR_STOP=1 <<'SQL'
INSERT INTO auth.users(id,email,name,"passwordHash",role) VALUES(gen_random_uuid(),'backup@example.test','Restore fixture','not-a-login-hash','CUSTOMER');
SQL
PGHOST="$scratch" PGUSER=postgres psql -d flash_inventory -v ON_ERROR_STOP=1 <<'SQL'
INSERT INTO "Stock"("productId","onHand") VALUES('22222222-2222-4222-8222-222222222222',17);
SQL
postgres_backup() {
  PRIMARY_HOST=127.0.0.1 PRIMARY_PORT=15546 BACKUP_DIRECTORY="$scratch/backups" sh infra/postgres/backup.sh "$@"
}
export POSTGRES_BACKUP_KEEP=0
source integration/infra/backup-retention.sh
postgres_backup
verify_retention "$scratch/backups" postgres_backup
snapshot="$scratch/backups/$(cat "$scratch/backups/.latest-snapshot")"
sh infra/postgres/restore.sh "$snapshot" "$restore"
if sh infra/postgres/restore.sh "$snapshot" "$restore"; then echo 'Unsafe overwrite accepted'; exit 1; fi
pg_ctl -D "$restore" -l "$scratch/restored.log" -o "-p 15548 -k $scratch -h 127.0.0.1" -w start
for db in auth product checkout inventory; do
  schema="$db"
  [[ "$db" != inventory ]] || schema=public
  test "$(PGHOST="$scratch" PGUSER=postgres psql -p 15548 -d "flash_$db" -XAtc "SELECT count(*) > 0 FROM $schema._prisma_migrations")" = t
done
test "$(PGHOST="$scratch" PGUSER=postgres psql -p 15548 -d flash_checkout -XAtc "SELECT total FROM checkout.orders WHERE \"id\"='11111111-1111-4111-8111-111111111111'")" = 25.00
test "$(psql -p 15548 -XAtc "SELECT name FROM product.categories WHERE slug='replica-smoke'")" = changed
if psql -p 15548 -d flash_checkout -XAtc 'SELECT 1' 2>/dev/null; then exit 1; fi
test "$(PGHOST="$scratch" PGUSER=postgres psql -p 15548 -d flash_auth -XAtc "SELECT name FROM auth.users WHERE email='backup@example.test'")" = 'Restore fixture'
test "$(PGHOST="$scratch" PGUSER=postgres psql -p 15548 -d flash_inventory -XAtc 'SELECT "onHand" FROM "Stock"')" = 17
# Tampering must fail verification before a destination is created.
printf corrupt >> "$snapshot/PG_VERSION"
if sh infra/postgres/restore.sh "$snapshot" "$scratch/corrupt-restore"; then exit 1; fi
test ! -e "$scratch/corrupt-restore"
echo 'Verified backup manifest, isolated restore, persisted order/catalogue, all four migrations, credentials, isolation, overwrite and corruption rejection.'
